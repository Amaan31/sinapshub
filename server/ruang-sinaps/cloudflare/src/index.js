// Worker cermin Kantor Sinaps Hub (Cloudflare Workers + D1, akun Cloudflare terpisah).
// Supabase = sumber utama. Worker ini: cermin baca keyset, terima cermin dari app, rem pemakaian,
// cron (ping Supabase anti-pause, rekonsiliasi keyset, ringkasan pemakaian harian), ekspor untuk backup Drive,
// relay ADB app<->agen lewat Durable Object RelayRoom (Gelombang O).

import {
  SERVICE, VERSION, TABLES, APP_WRITABLE, OWNER_COLUMN,
  isUuid, parseLimit, parseIdCursor, parseUpdatedCursor, formatUpdatedCursor,
  utcDay, nextResetMs, readLimits, readBrakePercent, computeBrake, allowedInMode, addUsage,
  RateLimiter, sanitizeRow, upsertSql, rowValues, supabaseKeysetPath,
  sha256Hex, timingSafeEqual, newToken, bearer, normalizeTs,
  REPORT_MIN_INTERVAL_MS, REPORTERS_PER_OWNER, sanitizeMachineReport, MACHINE_REPORT_COLUMNS,
  isSha256Hex, isReporterId, newReporterId,
  isMachineId, relayFrameError,
  RELAY_FRAME_MAX_BYTES, RELAY_SESSION_MAX_MS, RELAY_IDLE_MAX_MS, RELAY_APP_ACTIVE_MS, RELAY_SESSION_MAX_BYTES,
  RELAY_RATE_MAX_FRAMES_PER_SEC, RELAY_RATE_MAX_BYTES_PER_SEC,
} from "./logic.js";

const FLUSH_EVERY_MS = 60_000;
const AUTH_CACHE_MS = 5 * 60_000;
const MEMBER_CACHE_MS = 60_000;
const MIRROR_MAX_ROWS = 50;
const BODY_MAX_BYTES = 512 * 1024;
const RECONCILE_PAGE = 100;
const RECONCILE_LAG_MS = 2 * 60_000;

// Status per isolate. Angka pemakaian = PERKIRAAN (isolate lain punya hitungan sendiri sampai flush).
const state = {
  day: utcDay(),
  base: { requests: 0, rowsRead: 0, rowsWritten: 0 }, // dari D1 saat terakhir dimuat
  pending: { requests: 0, rowsRead: 0, rowsWritten: 0 }, // belum ditulis ke D1
  loadedAt: 0,
  flushedAt: 0,
  auth: new Map(),
  members: new Map(),
  reporters: new Map(),
};
const perToken = new RateLimiter(120);
const perIp = new RateLimiter(10);
const perReporter = new RateLimiter(3); // per menit per isolate; batas utama = REPORT_MIN_INTERVAL_MS di D1
const REPORT_BODY_MAX = 4096;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function err(status, code, message, extra = {}) {
  return json({ ok: false, error: code, message, ...extra }, status);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("origin");
  if (!origin) return {};
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}

function rollDay() {
  const today = utcDay();
  if (today !== state.day) {
    state.day = today;
    state.base = { requests: 0, rowsRead: 0, rowsWritten: 0 };
    state.pending = { requests: 0, rowsRead: 0, rowsWritten: 0 };
    state.loadedAt = 0;
  }
}

function track(result) {
  const list = Array.isArray(result) ? result : [result];
  for (const r of list) {
    const m = r && r.meta;
    if (m) addUsage(state.pending, { rowsRead: m.rows_read || 0, rowsWritten: m.rows_written || 0 });
  }
  return result;
}

function usageNow() {
  return addUsage({ ...state.base }, state.pending);
}

async function loadUsage(env) {
  rollDay();
  if (Date.now() - state.loadedAt < FLUSH_EVERY_MS) return;
  const row = track(await env.DB.prepare("SELECT requests, rows_read, rows_written FROM usage_daily WHERE day = ?").bind(state.day).all());
  const r = row.results && row.results[0];
  state.base = r ? { requests: r.requests, rowsRead: r.rows_read, rowsWritten: r.rows_written } : { requests: 0, rowsRead: 0, rowsWritten: 0 };
  state.loadedAt = Date.now();
}

async function flushUsage(env, force = false) {
  if (!force && Date.now() - state.flushedAt < FLUSH_EVERY_MS) return;
  const p = state.pending;
  if (!p.requests && !p.rowsRead && !p.rowsWritten) return;
  state.pending = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  state.flushedAt = Date.now();
  addUsage(p, { rowsWritten: 2 }); // tulis baris ini sendiri (+indeks PK)
  await env.DB.prepare(
    "INSERT INTO usage_daily (day, requests, rows_read, rows_written, updated_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(day) DO UPDATE SET requests = requests + excluded.requests, rows_read = rows_read + excluded.rows_read, " +
      "rows_written = rows_written + excluded.rows_written, updated_at = excluded.updated_at",
  ).bind(state.day, p.requests, p.rowsRead, p.rowsWritten, new Date().toISOString()).run();
  addUsage(state.base, p);
}

function brake(env) {
  return computeBrake(usageNow(), readLimits(env), readBrakePercent(env));
}

function brakeResponse(b) {
  const msg = b.mode === "stop"
    ? "Pemakaian gratis hari ini hampir habis; server cermin berhenti sampai reset 00:00 UTC (07:00 WIB)."
    : `Rem ${b.brakePercent}% aktif (mode hemat): tulis ke cermin ditunda sampai reset 00:00 UTC (07:00 WIB). Data tetap aman di Supabase.`;
  return err(429, "brake", msg, { mode: b.mode, percent: b.percent, metric: b.metric, resetsAt: new Date(nextResetMs()).toISOString() });
}

async function authDevice(request, env) {
  const tok = bearer(request);
  if (!tok) return null;
  if (env.ADMIN_TOKEN && timingSafeEqual(tok, env.ADMIN_TOKEN)) return { owner: null, scope: "admin", key: "admin" };
  const hash = await sha256Hex(tok);
  const hit = state.auth.get(hash);
  if (hit && Date.now() - hit.at < AUTH_CACHE_MS) return hit.value;
  const res = track(await env.DB.prepare("SELECT owner_user, scope FROM devices WHERE token_hash = ? AND revoked_at IS NULL").bind(hash).all());
  const row = res.results && res.results[0];
  const value = row ? { owner: row.owner_user, scope: row.scope, key: hash.slice(0, 16) } : null;
  state.auth.set(hash, { at: Date.now(), value });
  if (state.auth.size > 2000) state.auth.clear();
  return value;
}

async function isMember(env, owner, roomId) {
  const k = `${owner}|${roomId}`;
  const hit = state.members.get(k);
  if (hit && Date.now() - hit.at < MEMBER_CACHE_MS) return hit.value;
  const res = track(await env.DB.prepare("SELECT 1 AS ok FROM room_members WHERE owner_user = ? AND room_id = ? LIMIT 1").bind(owner, roomId).all());
  const value = Boolean(res.results && res.results.length);
  state.members.set(k, { at: Date.now(), value });
  if (state.members.size > 5000) state.members.clear();
  return value;
}

async function readBody(request) {
  const len = Number(request.headers.get("content-length") || "0");
  if (len > BODY_MAX_BYTES) return { error: "too_large" };
  const text = await request.text();
  if (text.length > BODY_MAX_BYTES) return { error: "too_large" };
  if (!text) return { value: {} };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: "bad_json" };
  }
}

// ---------------------------------------------------------------- handlers

async function handleStatus(env, who) {
  const b = brake(env);
  const last = track(await env.DB.prepare("SELECT key, value, updated_at FROM sync_state WHERE key IN ('last_cron', 'last_daily', 'last_ping')").all());
  const info = {};
  for (const r of last.results || []) info[r.key] = { value: r.value, at: r.updated_at };
  return json({
    ok: true,
    service: SERVICE,
    version: VERSION,
    mode: b.mode,
    percent: b.percent,
    metric: b.metric,
    brakePercent: b.brakePercent,
    stopAt: b.stopAt,
    usage: usageNow(),
    limits: readLimits(env),
    estimate: true,
    note: "Angka adalah perkiraan dari Worker ini saja; jatah request Workers dihitung per akun.",
    resetsAt: new Date(nextResetMs()).toISOString(),
    supabaseConfigured: Boolean(env.SUPABASE_URL && env.SUPABASE_SECRET_KEY),
    scope: who.scope,
    cron: info,
  });
}

async function handleRegister(request, env) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!perIp.hit(`reg:${ip}`)) return err(429, "rate_limited", "Terlalu sering. Coba lagi semenit lagi.");
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) return err(503, "not_configured", "SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY belum diatur di Worker.");
  const jwt = bearer(request);
  if (!jwt) return err(401, "unauthorized", "Kirim token login Supabase sebagai Bearer.");
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const label = String((body.value && body.value.label) || "perangkat").slice(0, 60);
  const res = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) return err(401, "unauthorized", "Login Supabase tidak sah atau kedaluwarsa.");
  const user = await res.json().catch(() => null);
  if (!user || !isUuid(user.id)) return err(401, "unauthorized", "Login Supabase tidak sah.");
  const token = newToken();
  track(await env.DB.prepare("INSERT INTO devices (token_hash, owner_user, label, scope, created_at) VALUES (?, ?, ?, 'app', ?)")
    .bind(await sha256Hex(token), user.id, label, new Date().toISOString()).run());
  return json({ ok: true, token, owner: user.id, note: "Simpan token ini di brankas app. Server hanya menyimpan hash-nya." });
}

async function handleAdminToken(request, env) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const v = body.value || {};
  const scope = v.scope === "backup" ? "backup" : "app";
  const owner = scope === "backup" ? "backup" : v.owner_user;
  if (scope === "app" && !isUuid(owner)) return err(400, "bad_owner", "owner_user harus UUID pengguna Supabase.");
  const token = newToken();
  track(await env.DB.prepare("INSERT INTO devices (token_hash, owner_user, label, scope, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), owner, String(v.label || scope).slice(0, 60), scope, new Date().toISOString()).run());
  return json({ ok: true, token, scope });
}

async function handleRevoke(request, env, who) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const tok = body.value && body.value.token;
  const hash = typeof tok === "string" && tok.length >= 16 ? await sha256Hex(tok) : null;
  if (!hash) return err(400, "bad_token", "Token tidak valid.");
  const sql = who.scope === "admin"
    ? env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").bind(new Date().toISOString(), hash)
    : env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE token_hash = ? AND owner_user = ? AND revoked_at IS NULL").bind(new Date().toISOString(), hash, who.owner);
  const r = track(await sql.run());
  state.auth.delete(hash);
  return json({ ok: true, revoked: (r.meta && r.meta.changes) || 0 });
}

async function handleRooms(env, who) {
  const res = track(await env.DB.prepare(
    "SELECT r.id, r.slug, r.name, r.kind, r.updated_at, r.archived_at, r.icon, r.topic_order, r.closed_at, r.pinned_message_id FROM room_members m JOIN rooms r ON r.id = m.room_id " +
      "WHERE m.owner_user = ? GROUP BY r.id LIMIT 200",
  ).bind(who.owner).all());
  return json({ ok: true, rooms: res.results || [] });
}

async function handleMessages(env, url, roomId, b) {
  const limit = parseLimit(url.searchParams.get("limit"), b.mode !== "normal");
  const after = parseIdCursor(url.searchParams.get("after"));
  const before = parseIdCursor(url.searchParams.get("before"));
  if (after.error || before.error) return err(400, "invalid_cursor", "after/before harus id angka.");
  const cols = TABLES.messages.join(", ");
  let stmt;
  if (before.value !== null) {
    stmt = env.DB.prepare(`SELECT ${cols} FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`).bind(roomId, before.value, limit);
  } else {
    stmt = env.DB.prepare(`SELECT ${cols} FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?`).bind(roomId, after.value || 0, limit);
  }
  const rows = track(await stmt.all()).results || [];
  const last = rows.length ? rows[rows.length - 1].id : null;
  return json({ ok: true, rows, next: rows.length === limit ? last : null, mode: b.mode });
}

async function handleRoomTable(env, url, roomId, table, b) {
  const limit = parseLimit(url.searchParams.get("limit"), b.mode !== "normal");
  const since = parseUpdatedCursor(url.searchParams.get("since"));
  if (since.error) return err(400, "invalid_cursor", "since harus '<updated_at>|<id>'.");
  const cols = TABLES[table].join(", ");
  const stmt = since.value
    ? env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE room_id = ? AND (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?`).bind(roomId, since.value.at, since.value.id, limit)
    : env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE room_id = ? ORDER BY updated_at, id LIMIT ?`).bind(roomId, limit);
  const rows = track(await stmt.all()).results || [];
  return json({ ok: true, rows, next: rows.length === limit ? formatUpdatedCursor(rows[rows.length - 1]) : null, mode: b.mode });
}

// Pustaka pribadi (room_id NULL) milik pemilik token, keyset (updated_at, id).
async function handlePersonalLibrary(env, url, who, b) {
  const limit = parseLimit(url.searchParams.get("limit"), b.mode !== "normal");
  const since = parseUpdatedCursor(url.searchParams.get("since"));
  if (since.error) return err(400, "invalid_cursor", "since harus '<updated_at>|<id>'.");
  const cols = TABLES.library_items.join(", ");
  const stmt = since.value
    ? env.DB.prepare(`SELECT ${cols} FROM library_items WHERE owner_user = ? AND room_id IS NULL AND (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?`).bind(who.owner, since.value.at, since.value.id, limit)
    : env.DB.prepare(`SELECT ${cols} FROM library_items WHERE owner_user = ? AND room_id IS NULL ORDER BY updated_at, id LIMIT ?`).bind(who.owner, limit);
  const rows = track(await stmt.all()).results || [];
  return json({ ok: true, rows, next: rows.length === limit ? formatUpdatedCursor(rows[rows.length - 1]) : null, mode: b.mode });
}

async function handleMirror(request, env, who) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const { table, rows } = body.value || {};
  if (!APP_WRITABLE.has(table)) return err(400, "bad_table", "Tabel ini tidak bisa ditulis dari app.");
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MIRROR_MAX_ROWS) return err(400, "bad_rows", `rows harus 1–${MIRROR_MAX_ROWS} baris.`);
  const ownerCol = OWNER_COLUMN[table];
  const clean = [];
  const rooms = new Set();
  for (const r of rows) {
    const c = sanitizeRow(table, r);
    if (!c) return err(400, "bad_row", "Ada baris yang tidak valid (id dari Supabase, room_id, updated_at wajib).");
    if (c[ownerCol] !== who.owner) return err(403, "not_owner", "Baris harus milik pengguna token ini.");
    clean.push(c);
    if (c.room_id) rooms.add(c.room_id);
  }
  for (const roomId of rooms) {
    if (!(await isMember(env, who.owner, roomId))) return err(403, "not_member", "Bukan anggota ruang ini.");
  }
  const sql = upsertSql(table);
  const results = track(await env.DB.batch(clean.map((c) => env.DB.prepare(sql).bind(...rowValues(table, c)))));
  const written = results.reduce((n, r) => n + ((r.meta && r.meta.changes) || 0), 0);
  return json({ ok: true, received: clean.length, written });
}

async function handleExport(env, url) {
  const table = url.searchParams.get("table");
  if (!TABLES[table]) return err(400, "bad_table", "Tabel tidak dikenal.");
  const since = parseUpdatedCursor(url.searchParams.get("since"));
  if (since.error) return err(400, "invalid_cursor", "since harus '<updated_at>|<id>'.");
  const n = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(n) ? Math.min(200, Math.max(1, Math.floor(n))) : 200;
  const cols = TABLES[table].join(", ");
  const stmt = since.value
    ? env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?`).bind(since.value.at, since.value.id, limit)
    : env.DB.prepare(`SELECT ${cols} FROM ${table} ORDER BY updated_at, id LIMIT ?`).bind(limit);
  const rows = track(await stmt.all()).results || [];
  return json({ ok: true, table, rows, next: rows.length === limit ? formatUpdatedCursor(rows[rows.length - 1]) : null });
}

// ---------------------------------------------------------------- pelapor kapasitas mesin

async function authReporter(request, env) {
  const tok = bearer(request);
  if (!tok) return null;
  const hash = await sha256Hex(tok);
  const hit = state.reporters.get(hash);
  if (hit && Date.now() - hit.at < AUTH_CACHE_MS) return hit.value;
  const res = track(await env.DB.prepare("SELECT id, owner_user FROM machine_reporters WHERE token_hash = ? AND revoked_at IS NULL").bind(hash).all());
  const row = res.results && res.results[0];
  const value = row ? { id: row.id, owner: row.owner_user } : null;
  state.reporters.set(hash, { at: Date.now(), value });
  if (state.reporters.size > 2000) state.reporters.clear();
  return value;
}

async function handleMachineReport(request, env, b) {
  const len = Number(request.headers.get("content-length") || "0");
  if (len > REPORT_BODY_MAX) return err(413, "too_large", "Laporan terlalu besar.");
  const rep = await authReporter(request, env);
  if (!rep) return err(401, "unauthorized", "Token pelapor tidak ada atau sudah dicabut.");
  if (!perReporter.hit(rep.id)) return err(429, "too_soon", "Laporan terlalu rapat. Kirim paling sering tiap 1 menit.", { retryAfterSec: 60 });
  if (!allowedInMode(b.mode, "write")) return brakeResponse(b);
  const text = await request.text();
  if (text.length > REPORT_BODY_MAX) return err(413, "too_large", "Laporan terlalu besar.");
  let raw;
  try {
    raw = JSON.parse(text || "{}");
  } catch {
    return err(400, "bad_json", "Body tidak valid.");
  }
  const now = Date.now();
  const clean = sanitizeMachineReport(raw, now);
  if (!clean) return err(400, "bad_report", "Angka laporan tidak valid.");
  const receivedAt = normalizeTs(new Date(now).toISOString());
  const minPrev = normalizeTs(new Date(now - REPORT_MIN_INTERVAL_MS + 2_000).toISOString());
  const cols = ["reporter_id", "owner_user", "reported_at", "received_at", ...MACHINE_REPORT_COLUMNS];
  const sets = cols.slice(2).map((c) => `${c} = excluded.${c}`).join(", ");
  const sql = `INSERT INTO machine_reports (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ` +
    `ON CONFLICT(reporter_id) DO UPDATE SET ${sets} WHERE machine_reports.received_at <= ?`;
  const values = [rep.id, rep.owner, clean.reported_at, receivedAt, ...MACHINE_REPORT_COLUMNS.map((c) => clean[c]), minPrev];
  const r = track(await env.DB.prepare(sql).bind(...values).run());
  if (!((r.meta && r.meta.changes) || 0)) return err(429, "too_soon", "Laporan terlalu rapat. Kirim paling sering tiap 1 menit.", { retryAfterSec: 60 });
  return json({ ok: true, receivedAt });
}

async function handleCreateReporter(request, env, who) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const v = body.value || {};
  if (!isSha256Hex(v.token_hash)) return err(400, "bad_token_hash", "token_hash harus SHA-256 hex (64 huruf kecil). Token aslinya tetap di app.");
  const count = track(await env.DB.prepare("SELECT COUNT(*) AS n FROM machine_reporters WHERE owner_user = ? AND revoked_at IS NULL").bind(who.owner).all());
  const n = (count.results && count.results[0] && count.results[0].n) || 0;
  if (n >= REPORTERS_PER_OWNER) return err(409, "too_many", `Maksimal ${REPORTERS_PER_OWNER} pelapor aktif. Cabut yang tidak dipakai.`);
  const id = newReporterId();
  try {
    track(await env.DB.prepare("INSERT INTO machine_reporters (id, token_hash, owner_user, label, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, v.token_hash, who.owner, String(v.label || "mesin").slice(0, 60), new Date().toISOString()).run());
  } catch {
    return err(409, "duplicate", "Token ini sudah terdaftar.");
  }
  return json({ ok: true, id });
}

async function handleRevokeReporter(request, env, who) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const id = body.value && body.value.id;
  if (!isReporterId(id)) return err(400, "bad_id", "id pelapor tidak valid.");
  const r = track(await env.DB.prepare("UPDATE machine_reporters SET revoked_at = ? WHERE id = ? AND owner_user = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), id, who.owner).run());
  state.reporters.clear();
  return json({ ok: true, revoked: (r.meta && r.meta.changes) || 0 });
}

async function handleListReports(env, who) {
  const cols = ["reported_at", "received_at", ...MACHINE_REPORT_COLUMNS].map((c) => `m.${c}`).join(", ");
  const res = track(await env.DB.prepare(
    `SELECT r.id, r.label, r.created_at, ${cols} FROM machine_reporters r LEFT JOIN machine_reports m ON m.reporter_id = r.id ` +
      "WHERE r.owner_user = ? AND r.revoked_at IS NULL ORDER BY r.id LIMIT 50",
  ).bind(who.owner).all());
  return json({ ok: true, now: new Date().toISOString(), reports: res.results || [] });
}

// ---------------------------------------------------------------- relay ADB (Gelombang O)
//
// App <-> Worker <-> Durable Object RelayRoom <-> agen di mesin tujuan.
// Frame biner [u32 BE streamId][u8 type][payload] diteruskan apa adanya; DO tidak
// menafsirkan isi ADB. Token hanya di header Authorization, tidak pernah di URL.
// Satu DO per pemilik+mesin, satu app + satu agen aktif: agen duplikat ditolak 409,
// app baru pemilik sama mengambil alih sesi app lama (ditutup 4011), app saat agen
// offline ditolak 503 agent_offline SEBELUM upgrade (cek atomik di dalam DO,
// jadi tidak ada race antara cek status dan sambung).

const RELAY_CLOSE = {
  revoked: 4001,
  frameTooLarge: 4003,
  sessionTimeout: 4004,
  idleTimeout: 4005,
  byteLimit: 4006,
  rateLimited: 4007,
  agentDisconnected: 4009,
  badFrame: 4010,
  replaced: 4011,
};

// Tanpa cache: sambungan agen jarang dan berumur panjang, jadi lookup D1 per connect
// murah dan pencabutan token langsung berlaku di semua isolate.
async function authRelayAgent(request, env) {
  const tok = bearer(request);
  if (!tok) return null;
  const hash = await sha256Hex(tok);
  const res = track(await env.DB.prepare("SELECT owner_user, machine_id FROM relay_agents WHERE token_hash = ? AND revoked_at IS NULL").bind(hash).all());
  const row = res.results && res.results[0];
  return row ? { owner: row.owner_user, machine: row.machine_id, key: hash.slice(0, 16) } : null;
}

function relayStub(env, owner, machine) {
  if (!env.RELAY) return null;
  return env.RELAY.get(env.RELAY.idFromName(`${owner}|${machine}`));
}

// Putus agen yang sedang tersambung (tokennya baru dicabut/diganti). Gagal = tidak fatal:
// token sudah mati di D1, agen tidak bisa sambung lagi; soket lama paling lama hidup
// sampai sesi app berikutnya berakhir.
async function relayKickAgent(env, owner, machine) {
  const stub = relayStub(env, owner, machine);
  if (!stub) return;
  try {
    await stub.fetch("https://relay.internal/kick-agent", { method: "POST" });
  } catch { /* abaikan */ }
}

async function handleCreateRelayAgent(request, env, who) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const v = body.value || {};
  if (!isMachineId(v.machineId)) return err(400, "bad_machine", "machineId harus cocok ^[a-z0-9][a-z0-9-]{0,31}$.");
  const owner = who.scope === "admin" ? v.owner_user : who.owner;
  if (!isUuid(owner)) return err(400, "bad_owner", "owner_user harus UUID pengguna Supabase.");
  const label = String(v.label || v.machineId).slice(0, 60);
  const now = new Date().toISOString();
  const token = newToken();
  // Satu token aktif per pemilik+mesin: membuat token baru mencabut yang lama (atomik).
  track(await env.DB.batch([
    env.DB.prepare("UPDATE relay_agents SET revoked_at = ? WHERE owner_user = ? AND machine_id = ? AND revoked_at IS NULL").bind(now, owner, v.machineId),
    env.DB.prepare("INSERT INTO relay_agents (token_hash, owner_user, machine_id, label, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256Hex(token), owner, v.machineId, label, now),
  ]));
  await relayKickAgent(env, owner, v.machineId);
  return json({
    ok: true, token, machineId: v.machineId, owner,
    note: "Simpan token ini di agen. Server hanya menyimpan hash-nya; token lama mesin ini sudah dicabut.",
  });
}

async function handleRevokeRelayAgent(request, env, who) {
  const body = await readBody(request);
  if (body.error) return err(400, body.error, "Body tidak valid.");
  const machineId = body.value && body.value.machineId;
  if (!isMachineId(machineId)) return err(400, "bad_machine", "machineId harus cocok ^[a-z0-9][a-z0-9-]{0,31}$.");
  const r = track(await env.DB.prepare("UPDATE relay_agents SET revoked_at = ? WHERE owner_user = ? AND machine_id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), who.owner, machineId).run());
  await relayKickAgent(env, who.owner, machineId);
  return json({ ok: true, revoked: (r.meta && r.meta.changes) || 0 });
}

async function handleRelayStatus(env, url, who) {
  const machine = url.searchParams.get("machine");
  if (!isMachineId(machine)) return err(400, "bad_machine", "machine harus cocok ^[a-z0-9][a-z0-9-]{0,31}$.");
  const stub = relayStub(env, who.owner, machine);
  if (!stub) return err(503, "not_configured", "Binding Durable Object RELAY belum dipasang di Worker.");
  const res = await stub.fetch("https://relay.internal/status");
  const data = await res.json().catch(() => null);
  return json({
    ok: true, machine,
    agentOnline: Boolean(data && data.agentOnline),
    // appOnline = sesi app yang benar-benar aktif (frame <=10 dtk lalu), bukan sekadar
    // soket WSS yang dipertahankan app untuk dipakai ulang. appConnected = soket ada.
    appOnline: Boolean(data && data.appOnline),
    appConnected: Boolean(data && data.appConnected),
    appConnectedAt: (data && data.appConnectedAt) || null,
    appLastActivityAt: (data && data.appLastActivityAt) || null,
  });
}

async function handleRelayWs(request, env, url, b) {
  const machine = url.searchParams.get("machine");
  const role = url.searchParams.get("role");
  if (!isMachineId(machine)) return err(400, "bad_machine", "machine harus cocok ^[a-z0-9][a-z0-9-]{0,31}$.");
  if (role !== "app" && role !== "agent") return err(400, "bad_role", "role harus app atau agent.");
  if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
    return err(426, "upgrade_required", "Endpoint ini khusus WebSocket.");
  }
  let owner;
  if (role === "app") {
    const who = await authDevice(request, env);
    if (!who) return err(401, "unauthorized", "Token perangkat tidak ada atau sudah dicabut.");
    if (who.scope !== "app") return err(403, "forbidden", "Token ini bukan token app.");
    if (!perToken.hit(who.key)) return err(429, "rate_limited", "Terlalu banyak permintaan. Tunggu sebentar.");
    owner = who.owner;
  } else {
    const agent = await authRelayAgent(request, env);
    if (!agent) return err(401, "unauthorized", "Token agen tidak ada atau sudah dicabut.");
    if (agent.machine !== machine) return err(403, "machine_mismatch", "Token agen ini untuk mesin lain.");
    if (!perToken.hit(`relay:${agent.key}`)) return err(429, "rate_limited", "Terlalu banyak permintaan. Tunggu sebentar.");
    owner = agent.owner;
  }
  // Rem berhenti: relay baru ditolak. Sesi yang sudah jalan tidak diputus rem.
  if (b.mode === "stop") return brakeResponse(b);
  const stub = relayStub(env, owner, machine);
  if (!stub) return err(503, "not_configured", "Binding Durable Object RELAY belum dipasang di Worker.");
  const headers = new Headers(request.headers);
  headers.delete("authorization"); // token tidak diteruskan ke DO
  headers.set("x-relay-role", role);
  headers.set("x-relay-owner", owner);
  headers.set("x-relay-machine", machine);
  return stub.fetch(new Request("https://relay.internal/ws", { method: "GET", headers }));
}

// Satu ruang per pemilik+mesin. Agen boleh menunggu lama: soket diterima dengan
// hibernation API (ctx.acceptWebSocket + attachment), "ping" teks dijawab "pong"
// otomatis tanpa membangunkan DO. Batas sesi app (2 jam, idle 10 menit, 512 MiB,
// frame 256 KiB, laju wajar) dilanggar = kedua sisi ditutup dengan kode 40xx jelas;
// agen diharapkan sambung ulang sendiri. App tutup normal = agen tetap menunggu.
export class RelayRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.meta = new Map(); // soket -> {role, owner, machine, connectedAt, lastActivityAt, bytes, ...}
    this.alarmAt = 0;
    if (typeof WebSocketRequestResponsePair !== "undefined" && ctx.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
    for (const ws of this.sockets()) this.meta.set(ws, this.readAttachment(ws));
  }

  sockets() {
    try {
      return this.ctx.getWebSockets() || [];
    } catch {
      return [];
    }
  }

  readAttachment(ws) {
    let a = null;
    try {
      a = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
    } catch { /* attachment rusak: perlakukan sebagai soket tak dikenal */ }
    return { bytes: 0, ...(a || {}), windowStart: 0, windowFrames: 0, windowBytes: 0, persistedAt: 0, persistedBytes: (a && a.bytes) || 0 };
  }

  metaOf(ws) {
    let m = this.meta.get(ws);
    if (!m) {
      m = this.readAttachment(ws);
      this.meta.set(ws, m);
    }
    return m;
  }

  // Attachment harus selamat dari hibernasi (penghitung byte & idle), tapi menulisnya
  // tiap frame boros: simpan paling sering 1x/detik atau tiap tambahan 1 MiB.
  persist(ws, force = false) {
    const m = this.metaOf(ws);
    const now = Date.now();
    if (!force && now - m.persistedAt < 1000 && (m.bytes || 0) - m.persistedBytes < 1024 * 1024) return;
    m.persistedAt = now;
    m.persistedBytes = m.bytes || 0;
    try {
      ws.serializeAttachment({
        role: m.role, owner: m.owner, machine: m.machine,
        connectedAt: m.connectedAt, lastActivityAt: m.lastActivityAt, bytes: m.bytes || 0,
      });
    } catch { /* soket sudah tutup */ }
  }

  byRole(role) {
    for (const ws of this.sockets()) {
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      if (this.metaOf(ws).role === role) return ws;
    }
    return null;
  }

  closeSocket(ws, code, reason) {
    if (!ws) return;
    this.meta.delete(ws);
    try {
      ws.close(code, reason);
    } catch { /* sudah tutup */ }
  }

  closeBoth(code, reason) {
    this.closeSocket(this.byRole("app"), code, reason);
    this.closeSocket(this.byRole("agent"), code, reason);
    return this.clearAlarm();
  }

  async clearAlarm() {
    this.alarmAt = 0;
    try {
      await this.ctx.storage.deleteAlarm();
    } catch { /* abaikan */ }
  }

  async scheduleAlarm() {
    const app = this.byRole("app");
    if (!app) {
      await this.clearAlarm();
      return;
    }
    const m = this.metaOf(app);
    const deadline = Math.min(
      m.connectedAt + RELAY_SESSION_MAX_MS,
      (m.lastActivityAt || m.connectedAt) + RELAY_IDLE_MAX_MS,
    );
    // Alarm yang kepagian tidak masalah (handler alarm memeriksa ulang lalu menjadwal
    // lagi), jadi jangan tulis storage tiap frame: hanya kalau geser >= 30 detik.
    if (this.alarmAt && Math.abs(deadline - this.alarmAt) < 30_000) return;
    this.alarmAt = deadline;
    try {
      await this.ctx.storage.setAlarm(deadline);
    } catch { /* abaikan */ }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/status") {
      const agent = this.byRole("agent");
      const app = this.byRole("app");
      const appMeta = app ? this.metaOf(app) : null;
      const appLastActivityAt = appMeta ? appMeta.lastActivityAt || appMeta.connectedAt || null : null;
      return json({
        ok: true,
        agentOnline: Boolean(agent),
        // Soket app dipertahankan Rust untuk dipakai ulang antar percobaan, jadi
        // keberadaan soket bukan tanda sesi lain mengendalikan. appOnline hanya
        // bila ada frame dua arah dalam RELAY_APP_ACTIVE_MS terakhir.
        appOnline: Boolean(app && appLastActivityAt && Date.now() - appLastActivityAt <= RELAY_APP_ACTIVE_MS),
        appConnected: Boolean(app),
        agentConnectedAt: agent ? this.metaOf(agent).connectedAt || null : null,
        appConnectedAt: appMeta ? appMeta.connectedAt || null : null,
        appLastActivityAt,
      });
    }
    if (url.pathname === "/kick-agent" && request.method === "POST") {
      const agent = this.byRole("agent");
      const app = this.byRole("app");
      this.closeSocket(agent, RELAY_CLOSE.revoked, "agent_revoked");
      if (app) {
        this.closeSocket(app, RELAY_CLOSE.agentDisconnected, "agent_disconnected");
        await this.clearAlarm();
      }
      return json({ ok: true, kicked: Boolean(agent) });
    }
    if (url.pathname !== "/ws") return err(404, "not_found", "Rute relay tidak ada.");
    const role = request.headers.get("x-relay-role");
    const owner = request.headers.get("x-relay-owner");
    const machine = request.headers.get("x-relay-machine");
    if ((role !== "app" && role !== "agent") || !owner || !isMachineId(machine)) {
      return err(400, "bad_relay", "Header relay internal tidak valid.");
    }
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return err(426, "upgrade_required", "Endpoint ini khusus WebSocket.");
    }
    if (role === "agent" && this.byRole("agent")) {
      return err(409, "role_taken", "Agen lain masih tersambung untuk mesin ini.");
    }
    if (role === "app" && !this.byRole("agent")) {
      return err(503, "agent_offline", "Agen di mesin ini sedang offline.");
    }
    if (role === "app") {
      // Ambil alih sesi app lama: DO ini per pemilik+mesin, jadi sambungan app
      // baru pasti pemilik yang sama. Soket lama sering sesi sendiri yang
      // dipertahankan Rust (RELAY_BUSY Gelombang W) atau sesi basi perangkat
      // lain milik pemilik sama; menutupnya di sini membuat percobaan ulang
      // tidak terkunci sampai idle 10 menit.
      const old = this.byRole("app");
      if (old) this.closeSocket(old, RELAY_CLOSE.replaced, "replaced_by_new_session");
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const now = Date.now();
    this.ctx.acceptWebSocket(server);
    this.meta.set(server, {
      role, owner, machine, connectedAt: now, lastActivityAt: now, bytes: 0,
      windowStart: 0, windowFrames: 0, windowBytes: 0, persistedAt: 0, persistedBytes: 0,
    });
    this.persist(server, true);
    if (role === "app") await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const m = this.metaOf(ws);
    if (!m.role) {
      this.closeSocket(ws, RELAY_CLOSE.badFrame, "bad_frame");
      return;
    }
    // Teks "ping" sudah dijawab auto-response; teks lain bukan protokol relay.
    if (typeof message === "string") {
      await this.closeBoth(RELAY_CLOSE.badFrame, "bad_frame");
      return;
    }
    const view = message instanceof ArrayBuffer
      ? new Uint8Array(message)
      : ArrayBuffer.isView(message)
        ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
        : null;
    if (!view) {
      await this.closeBoth(RELAY_CLOSE.badFrame, "bad_frame");
      return;
    }
    const frameErr = relayFrameError(view.byteLength, view.byteLength >= 5 ? view[4] : undefined);
    if (frameErr === "frame_too_large") {
      await this.closeBoth(RELAY_CLOSE.frameTooLarge, "frame_too_large");
      return;
    }
    if (frameErr) {
      await this.closeBoth(RELAY_CLOSE.badFrame, "bad_frame");
      return;
    }
    const now = Date.now();
    if (now - m.windowStart >= 1000) {
      m.windowStart = now;
      m.windowFrames = 0;
      m.windowBytes = 0;
    }
    m.windowFrames += 1;
    m.windowBytes += view.byteLength;
    if (m.windowFrames > RELAY_RATE_MAX_FRAMES_PER_SEC || m.windowBytes > RELAY_RATE_MAX_BYTES_PER_SEC) {
      await this.closeBoth(RELAY_CLOSE.rateLimited, "rate_limited");
      return;
    }
    const app = this.byRole("app");
    const agent = this.byRole("agent");
    if (!app || !agent) {
      // Agen mengirim saat app tidak ada: buang (sisa sesi lama). App mengirim saat
      // agen hilang: tutup app dengan kode jelas supaya app bisa mencoba lagi.
      if (m.role === "app") {
        this.closeSocket(ws, RELAY_CLOSE.agentDisconnected, "agent_disconnected");
        await this.clearAlarm();
      }
      return;
    }
    const appMeta = this.metaOf(app);
    if ((appMeta.bytes || 0) + view.byteLength > RELAY_SESSION_MAX_BYTES) {
      await this.closeBoth(RELAY_CLOSE.byteLimit, "byte_limit");
      return;
    }
    const peer = m.role === "app" ? agent : app;
    try {
      peer.send(message); // apa adanya, tanpa diubah
    } catch {
      await this.closeBoth(RELAY_CLOSE.agentDisconnected, "peer_send_failed");
      return;
    }
    appMeta.bytes = (appMeta.bytes || 0) + view.byteLength;
    appMeta.lastActivityAt = now;
    m.lastActivityAt = now;
    this.persist(app);
    if (ws !== app) this.persist(ws);
    await this.scheduleAlarm();
  }

  async webSocketClose(ws) {
    const m = this.metaOf(ws);
    this.meta.delete(ws);
    if (m.role === "agent") {
      const app = this.byRole("app");
      if (app) this.closeSocket(app, RELAY_CLOSE.agentDisconnected, "agent_disconnected");
      await this.clearAlarm();
    } else if (m.role === "app") {
      // Sesi pengganti (takeover) mungkin sudah masuk: jangan hapus alarmnya.
      if (!this.byRole("app")) await this.clearAlarm();
      // Agen tetap menunggu sesi app berikutnya.
    }
  }

  async webSocketError(ws) {
    const m = this.metaOf(ws);
    this.meta.delete(ws);
    try {
      ws.close(1011, "error");
    } catch { /* sudah tutup */ }
    if (m.role === "agent") {
      const app = this.byRole("app");
      if (app) this.closeSocket(app, RELAY_CLOSE.agentDisconnected, "agent_disconnected");
      await this.clearAlarm();
    } else if (m.role === "app" && !this.byRole("app")) {
      await this.clearAlarm();
    }
  }

  async alarm() {
    this.alarmAt = 0;
    const app = this.byRole("app");
    if (!app) return;
    const m = this.metaOf(app);
    const now = Date.now();
    if (now >= m.connectedAt + RELAY_SESSION_MAX_MS) {
      await this.closeBoth(RELAY_CLOSE.sessionTimeout, "session_timeout");
      return;
    }
    if (now >= (m.lastActivityAt || m.connectedAt) + RELAY_IDLE_MAX_MS) {
      await this.closeBoth(RELAY_CLOSE.idleTimeout, "idle_timeout");
      return;
    }
    await this.scheduleAlarm(); // alarm kepagian: jadwalkan ulang ke tenggat sebenarnya
  }
}

// ---------------------------------------------------------------- cron

async function setState(env, key, value) {
  track(await env.DB.prepare("INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, typeof value === "string" ? value : JSON.stringify(value), new Date().toISOString()).run());
}

export async function pingSupabase(env) {
  if (!env.SUPABASE_URL || !(env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_SECRET_KEY)) return { ok: false, reason: "not_configured" };
  const key = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_SECRET_KEY;
  try {
    const res = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/rpc/kantor_ping`, {
      method: "POST",
      headers: { apikey: key, "content-type": "application/json" },
      body: "{}",
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e).slice(0, 120) };
  }
}

export async function reconcile(env, { maxTables = Object.keys(TABLES).length } = {}) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) return { ok: false, reason: "not_configured" };
  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  const marks = {};
  const wm = track(await env.DB.prepare("SELECT key, value FROM sync_state WHERE key >= 'wm:' AND key < 'wm;'").all());
  for (const r of wm.results || []) marks[r.key.slice(3)] = r.value;
  const cutoff = new Date(Date.now() - RECONCILE_LAG_MS).toISOString();
  const report = {};
  let done = 0;
  for (const table of Object.keys(TABLES)) {
    if (done >= maxTables) break;
    if (brake(env).mode !== "normal") {
      report[table] = "skipped_brake";
      continue;
    }
    done += 1;
    const cur = parseUpdatedCursor(marks[table]).value;
    let path = supabaseKeysetPath(table, cur, RECONCILE_PAGE);
    path += `&updated_at=lt.${encodeURIComponent(cutoff)}`;
    const res = await fetch(base + path, {
      headers: { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` },
    });
    if (!res.ok) {
      report[table] = `http_${res.status}`;
      continue;
    }
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) {
      report[table] = "bad_json";
      continue;
    }
    if (!rows.length) {
      report[table] = 0;
      continue;
    }
    const sql = upsertSql(table);
    const stmts = [];
    let lastGood = null;
    for (const r of rows) {
      const c = sanitizeRow(table, r);
      if (!c) continue;
      stmts.push(env.DB.prepare(sql).bind(...rowValues(table, c)));
      lastGood = r;
    }
    const last = rows[rows.length - 1];
    stmts.push(env.DB.prepare("INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(`wm:${table}`, formatUpdatedCursor({ updated_at: normalizeTs(last.updated_at) || last.updated_at, id: last.id }), new Date().toISOString()));
    track(await env.DB.batch(stmts));
    report[table] = lastGood ? stmts.length - 1 : 0;
  }
  return { ok: true, report };
}

async function runCron(event, env) {
  rollDay();
  await loadUsage(env);
  const hour = new Date(event.scheduledTime || Date.now()).getUTCHours();
  const out = { at: new Date().toISOString() };
  if (hour % 6 === 0) {
    out.ping = await pingSupabase(env);
    await setState(env, "last_ping", out.ping);
  }
  const b = brake(env);
  out.mode = b.mode;
  if (b.mode === "normal") out.reconcile = await reconcile(env);
  else out.reconcile = { ok: false, reason: `brake_${b.mode}` };
  if (hour === 23) {
    await setState(env, "last_daily", { day: state.day, usage: usageNow(), percent: b.percent, metric: b.metric, mode: b.mode });
  }
  await setState(env, "last_cron", out);
  await flushUsage(env, true);
  return out;
}

// ---------------------------------------------------------------- router

const ROOM_TABLES = new Set(["room_members", "reactions", "tasks", "content_items", "approvals", "reviews", "library_items", "summaries", "decisions"]);

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (path === "/health" || path === "/") return json({ ok: true, service: SERVICE, version: VERSION });

  if (url.searchParams.has("token")) return err(400, "token_in_url", "Token tidak boleh di URL; pakai header Authorization.");

  await loadUsage(env);
  const b = brake(env);

  if (path === "/v1/devices" && request.method === "POST") {
    if (!allowedInMode(b.mode, "register")) return brakeResponse(b);
    return handleRegister(request, env);
  }

  // Token pelapor bukan token perangkat: hanya boleh menulis laporan mesinnya sendiri.
  if (path === "/v1/machines/report" && request.method === "POST") return handleMachineReport(request, env, b);

  // Relay: auth tergantung peran (app = token perangkat, agen = token relay_agents).
  if (path === "/v1/relay/ws" && request.method === "GET") return handleRelayWs(request, env, url, b);

  const who = await authDevice(request, env);
  if (!who) return err(401, "unauthorized", "Token perangkat tidak ada atau sudah dicabut.");
  if (!perToken.hit(who.key)) return err(429, "rate_limited", "Terlalu banyak permintaan. Tunggu sebentar.");

  if (path === "/v1/status" && request.method === "GET") return handleStatus(env, who);

  if (path === "/v1/devices/revoke" && request.method === "POST") return handleRevoke(request, env, who);

  // Kelola relay: token app; khusus membuat token agen, ADMIN_TOKEN juga boleh
  // (pemasangan awal, wajib menyebut owner_user).
  if (path === "/v1/relay/agents" && request.method === "POST") {
    if (who.scope !== "app" && who.scope !== "admin") return err(403, "forbidden", "Butuh token app atau ADMIN_TOKEN.");
    if (!allowedInMode(b.mode, "write")) return brakeResponse(b);
    return handleCreateRelayAgent(request, env, who);
  }
  if (path === "/v1/relay/agents/revoke" && request.method === "POST") {
    if (who.scope !== "app") return err(403, "forbidden", "Token ini bukan token app.");
    return handleRevokeRelayAgent(request, env, who);
  }
  if (path === "/v1/relay/status" && request.method === "GET") {
    if (who.scope !== "app") return err(403, "forbidden", "Token ini bukan token app.");
    if (!allowedInMode(b.mode, "read")) return brakeResponse(b);
    return handleRelayStatus(env, url, who);
  }

  if (path.startsWith("/v1/admin/")) {
    if (who.scope !== "admin") return err(403, "forbidden", "Khusus ADMIN_TOKEN.");
    if (path === "/v1/admin/tokens" && request.method === "POST") return handleAdminToken(request, env);
    if (path === "/v1/admin/reconcile" && request.method === "POST") {
      if (!allowedInMode(b.mode, "write")) return brakeResponse(b);
      return json(await reconcile(env, { maxTables: 4 }));
    }
    if (path === "/v1/admin/ping" && request.method === "POST") return json(await pingSupabase(env));
    return err(404, "not_found", "Rute tidak ada.");
  }

  if (path === "/v1/export" && request.method === "GET") {
    if (who.scope !== "backup" && who.scope !== "admin") return err(403, "forbidden", "Butuh token backup.");
    if (!allowedInMode(b.mode, "read")) return brakeResponse(b);
    return handleExport(env, url);
  }

  if (who.scope !== "app") return err(403, "forbidden", "Token ini bukan token app.");

  if (path === "/v1/rooms" && request.method === "GET") {
    if (!allowedInMode(b.mode, "read")) return brakeResponse(b);
    return handleRooms(env, who);
  }

  if (path === "/v1/library" && request.method === "GET") {
    if (!allowedInMode(b.mode, "read")) return brakeResponse(b);
    return handlePersonalLibrary(env, url, who, b);
  }

  if (path === "/v1/machines/reporters" && request.method === "POST") {
    if (!allowedInMode(b.mode, "write")) return brakeResponse(b);
    return handleCreateReporter(request, env, who);
  }
  if (path === "/v1/machines/reporters/revoke" && request.method === "POST") return handleRevokeReporter(request, env, who);
  if (path === "/v1/machines/reports" && request.method === "GET") {
    if (!allowedInMode(b.mode, "read")) return brakeResponse(b);
    return handleListReports(env, who);
  }

  if (path === "/v1/mirror" && request.method === "POST") {
    if (!allowedInMode(b.mode, "write")) return brakeResponse(b);
    return handleMirror(request, env, who);
  }

  const m = path.match(/^\/v1\/rooms\/([0-9a-fA-F-]{36})\/([a-z_]+)$/);
  if (m && request.method === "GET") {
    const [, roomId, table] = m;
    if (!isUuid(roomId)) return err(400, "bad_room", "room id harus UUID.");
    if (!allowedInMode(b.mode, "read")) return brakeResponse(b);
    if (!(await isMember(env, who.owner, roomId))) return err(403, "not_member", "Bukan anggota ruang ini.");
    if (table === "messages") return handleMessages(env, url, roomId, b);
    if (ROOM_TABLES.has(table)) return handleRoomTable(env, url, roomId, table, b);
  }
  return err(404, "not_found", "Rute tidak ada.");
}

export default {
  async fetch(request, env, ctx) {
    rollDay();
    state.pending.requests += 1;
    let res;
    try {
      res = await route(request, env, ctx);
    } catch (e) {
      res = err(500, "internal", "Terjadi kesalahan di server cermin.");
    }
    if (env.DB) ctx.waitUntil(flushUsage(env).catch(() => {}));
    if (res.status === 101) return res; // upgrade WebSocket relay: jangan dibungkus ulang
    const cors = corsHeaders(request, env);
    if (Object.keys(cors).length) {
      const h = new Headers(res.headers);
      for (const [k, v] of Object.entries(cors)) h.set(k, v);
      res = new Response(res.body, { status: res.status, headers: h });
    }
    return res;
  },

  async scheduled(event, env, ctx) {
    state.pending.requests += 1;
    ctx.waitUntil(runCron(event, env).catch(() => {}));
  },
};

export const __test = { state, route, runCron, flushUsage, loadUsage };
