// Logika murni Worker cermin Kantor (tanpa binding Cloudflare) supaya bisa diuji dengan `node --test`.

export const SERVICE = "sinaps-kantor-mirror";
export const VERSION = "1.4.0";

// Batas Workers Free / D1 Free (developers.cloudflare.com, dicek 11 Des 2026). Bisa ditimpa lewat [vars].
export const DEFAULT_LIMITS = Object.freeze({
  requests: 100_000, // Workers Free: 100.000 request/hari per AKUN (semua Worker)
  rowsRead: 5_000_000, // D1 Free: 5 juta baris dibaca/hari (baris yang DIPINDAI, bukan yang dikembalikan)
  rowsWritten: 100_000, // D1 Free: 100.000 baris ditulis/hari (indeks ikut menambah tulis)
});

export const MAX_LIMIT = 100;
export const BRAKE_LIMIT = 30;
export const DEFAULT_LIMIT = 50;

// Tabel yang dicerminkan + kolom yang boleh masuk. Urutan kolom = urutan di D1.
export const TABLES = Object.freeze({
  rooms: [
    "id", "slug", "name", "kind", "created_by", "created_at", "updated_at", "archived_at",
    "icon", "topic_order", "closed_at", "pinned_message_id",
  ],
  room_members: [
    "id", "room_id", "member_key", "owner_user", "display_name", "kind", "platform", "role",
    "joined_at", "last_seen_at", "last_read_id", "updated_at",
  ],
  messages: [
    "id", "room_id", "author_key", "author_user", "body", "reply_to", "mentions", "client_id",
    "created_at", "edited_at", "deleted_at", "updated_at",
  ],
  reactions: ["id", "message_id", "member_key", "emoji", "room_id", "owner_user", "created_at", "removed_at", "updated_at"],
  tasks: [
    "id", "room_id", "code", "title", "detail", "status", "assignee_key", "created_by_key", "owner_user",
    "reply", "error", "client_id", "due_at", "sent_at", "done_at", "deleted_at", "created_at", "updated_at",
  ],
  content_items: ["id", "room_id", "task_id", "title", "body", "tags", "stage", "note", "owner_user", "created_at", "updated_at"],
  approvals: [
    "id", "room_id", "task_id", "kind", "title", "payload", "status", "requested_by_key", "owner_user",
    "decided_by", "decided_at", "note", "created_at", "updated_at",
  ],
  reviews: [
    "id", "room_id", "task_id", "content_id", "title", "media_url", "status", "note", "owner_user",
    "reviewer", "created_at", "updated_at",
  ],
  library_items: [
    "id", "room_id", "title", "kind", "body", "url", "tags", "version", "client_id", "owner_user",
    "created_at", "updated_at", "deleted_at",
  ],
  summaries: ["id", "room_id", "up_to_message", "text", "written_by_key", "version", "owner_user", "updated_at"],
  decisions: [
    "id", "room_id", "message_id", "text", "created_by_key", "owner_user", "sent_to_ingatan_at",
    "client_id", "created_at", "updated_at", "deleted_at",
  ],
});

// Tabel yang boleh dikirim langsung dari app ke cermin (sisanya hanya lewat rekonsiliasi dari Supabase).
export const APP_WRITABLE = new Set(["messages", "reactions", "tasks", "approvals", "reviews", "summaries", "decisions", "content_items", "library_items"]);

// Kolom pemilik baris: harus sama dengan pemilik token perangkat saat app menulis ke cermin.
export const OWNER_COLUMN = Object.freeze({
  messages: "author_user",
  reactions: "owner_user",
  tasks: "owner_user",
  content_items: "owner_user",
  approvals: "owner_user",
  reviews: "owner_user",
  library_items: "owner_user",
  summaries: "owner_user",
  decisions: "owner_user",
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

const TS_COLUMNS = new Set([
  "created_at", "updated_at", "archived_at", "joined_at", "last_seen_at", "edited_at", "deleted_at",
  "removed_at", "due_at", "decided_at", "sent_to_ingatan_at", "sent_at", "done_at", "closed_at",
]);

/**
 * Samakan format waktu jadi "YYYY-MM-DDTHH:MM:SS.ffffffZ" (UTC, 6 digit) supaya urutan teks = urutan waktu
 * di D1 (Postgres memotong nol di belakang pecahan detik dan bisa memakai offset).
 */
export function normalizeTs(v) {
  if (v === null || v === undefined) return null;
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/);
  if (!m) return undefined;
  let off = m[4] === "Z" ? "+00:00" : m[4];
  if (/^[+-]\d{2}$/.test(off)) off += ":00";
  if (/^[+-]\d{4}$/.test(off)) off = `${off.slice(0, 3)}:${off.slice(3)}`;
  const base = Date.parse(`${m[1]}T${m[2]}${off}`);
  if (!Number.isFinite(base)) return undefined;
  const frac = (m[3] || "").padEnd(6, "0");
  return `${new Date(base).toISOString().slice(0, 19)}.${frac}Z`;
}

export function isUuid(v) {
  return typeof v === "string" && UUID_RE.test(v);
}

export function parseLimit(raw, braking) {
  const cap = braking ? BRAKE_LIMIT : MAX_LIMIT;
  const n = Number(raw);
  if (raw === null || raw === undefined || raw === "" || !Number.isFinite(n)) return Math.min(DEFAULT_LIMIT, cap);
  return Math.min(cap, Math.max(1, Math.floor(n)));
}

/** Kursor id (?after=<id> atau ?before=<id>): bilangan bulat ≥ 0, null kalau kosong, error kalau rusak. */
export function parseIdCursor(raw) {
  if (raw === null || raw === undefined || raw === "") return { value: null };
  if (!/^\d{1,18}$/.test(String(raw))) return { error: "invalid_cursor" };
  return { value: Number(raw) };
}

/** Kursor (updated_at, id) untuk tabel yang bisa berubah. Format: "<iso>|<id>". */
export function parseUpdatedCursor(raw) {
  if (raw === null || raw === undefined || raw === "") return { value: null };
  const s = String(raw);
  const i = s.lastIndexOf("|");
  if (i < 0) return { error: "invalid_cursor" };
  const at = s.slice(0, i);
  const id = s.slice(i + 1);
  if (!ISO_RE.test(at)) return { error: "invalid_cursor" };
  if (/^\d{1,18}$/.test(id)) return { value: { at, id: Number(id) } };
  if (isUuid(id)) return { value: { at, id: id.toLowerCase() } };
  return { error: "invalid_cursor" };
}

export function formatUpdatedCursor(row) {
  return `${row.updated_at}|${row.id}`;
}

export function utcDay(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextResetMs(ms = Date.now()) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export function readLimits(env = {}) {
  const pick = (key, fallback) => {
    const n = Number(env[key]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    requests: pick("LIMIT_REQUESTS_PER_DAY", DEFAULT_LIMITS.requests),
    rowsRead: pick("LIMIT_ROWS_READ_PER_DAY", DEFAULT_LIMITS.rowsRead),
    rowsWritten: pick("LIMIT_ROWS_WRITTEN_PER_DAY", DEFAULT_LIMITS.rowsWritten),
  };
}

export function readBrakePercent(env = {}) {
  const n = Number(env.BRAKE_PERCENT);
  if (!Number.isFinite(n)) return 70;
  return Math.min(95, Math.max(10, Math.floor(n)));
}

/**
 * Mode rem dari pemakaian hari ini.
 *  normal  : < brake%            → semua jalan
 *  hemat   : ≥ brake%            → tulis dari app ditolak, rekonsiliasi ditunda, baca dibatasi BRAKE_LIMIT
 *  berhenti: ≥ 90% (atau ≥ brake+20 kalau brake > 70) → hanya /health dan /v1/status
 */
export function computeBrake(usage, limits, brakePercent) {
  const ratios = {
    requests: (usage.requests || 0) / limits.requests,
    rowsRead: (usage.rowsRead || 0) / limits.rowsRead,
    rowsWritten: (usage.rowsWritten || 0) / limits.rowsWritten,
  };
  let metric = "requests";
  for (const k of Object.keys(ratios)) if (ratios[k] > ratios[metric]) metric = k;
  const percent = Math.round(ratios[metric] * 1000) / 10;
  const stopAt = Math.max(90, Math.min(99, brakePercent + 20));
  let mode = "normal";
  if (percent >= stopAt) mode = "stop";
  else if (percent >= brakePercent) mode = "save";
  return { mode, percent, metric, brakePercent, stopAt };
}

/** Bolehkah aksi ini jalan pada mode rem sekarang. */
export function allowedInMode(mode, action) {
  if (action === "health" || action === "status") return true;
  if (mode === "stop") return false;
  if (mode === "save") return action === "read" || action === "register";
  return true;
}

export function addUsage(target, delta) {
  target.requests = (target.requests || 0) + (delta.requests || 0);
  target.rowsRead = (target.rowsRead || 0) + (delta.rowsRead || 0);
  target.rowsWritten = (target.rowsWritten || 0) + (delta.rowsWritten || 0);
  return target;
}

/** Pembatas laju sederhana per token (per isolate; perkiraan, bukan jaminan global). */
export class RateLimiter {
  constructor(perMinute = 120, now = () => Date.now()) {
    this.perMinute = perMinute;
    this.now = now;
    this.buckets = new Map();
  }

  hit(key) {
    const t = this.now();
    const minute = Math.floor(t / 60_000);
    const b = this.buckets.get(key);
    if (!b || b.minute !== minute) {
      this.buckets.set(key, { minute, count: 1 });
      if (this.buckets.size > 5000) this.buckets.clear();
      return true;
    }
    b.count += 1;
    return b.count <= this.perMinute;
  }
}

function asText(v, max) {
  if (v === null || v === undefined) return null;
  const s = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > max ? null : s;
}

/**
 * Bersihkan satu baris untuk dimasukkan ke D1: hanya kolom yang dikenal, id wajib bilangan bulat
 * (rooms: uuid), teks dibatasi 64 KB, larik/objek disimpan sebagai JSON teks.
 */
export function sanitizeRow(table, row) {
  const cols = TABLES[table];
  if (!cols || !row || typeof row !== "object" || Array.isArray(row)) return null;
  if (table === "rooms") {
    if (!isUuid(row.id)) return null;
  } else if (!Number.isSafeInteger(Number(row.id)) || Number(row.id) <= 0) {
    return null;
  }
// Pustaka boleh tanpa ruang (pribadi pemilik); tabel lain wajib punya ruang.
  const roomOptional = table === "library_items" && (row.room_id === null || row.room_id === undefined);
  if (table !== "rooms" && !roomOptional && !isUuid(row.room_id)) return null;
  if (!normalizeTs(row.updated_at)) return null;
  const out = {};
  for (const c of cols) {
    const v = row[c];
    if (v === undefined || v === null) {
      out[c] = null;
      continue;
    }
    if (TS_COLUMNS.has(c)) {
      const ts = normalizeTs(v);
      if (!ts) return null;
      out[c] = ts;
      continue;
    }
    if (typeof v === "number" || typeof v === "boolean") {
      out[c] = typeof v === "boolean" ? (v ? 1 : 0) : v;
      continue;
    }
    const t = asText(v, 65_536);
    if (t === null) return null;
    out[c] = t;
  }
  if (table !== "rooms") out.id = Number(row.id);
  return out;
}

/** SQL UPSERT D1 untuk satu tabel; hanya menimpa kalau versi masuk tidak lebih tua (updated_at). */
export function upsertSql(table) {
  const cols = TABLES[table];
  if (!cols) throw new Error("unknown table");
  const placeholders = cols.map(() => "?").join(", ");
  const updates = cols.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates} WHERE excluded.updated_at >= ${table}.updated_at`;
}

export function rowValues(table, clean) {
  return TABLES[table].map((c) => clean[c]);
}

/** Query PostgREST keyset (updated_at, id) untuk rekonsiliasi dari Supabase. */
export function supabaseKeysetPath(table, cursor, limit) {
  const cols = TABLES[table];
  if (!cols) throw new Error("unknown table");
  const params = new URLSearchParams();
  params.set("select", cols.join(","));
  if (cursor) {
    params.set("or", `(updated_at.gt.${cursor.at},and(updated_at.eq.${cursor.at},id.gt.${cursor.id}))`);
  }
  params.set("order", "updated_at.asc,id.asc");
  params.set("limit", String(Math.min(500, Math.max(1, limit))));
  return `/rest/v1/${table}?${params.toString()}`;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function newToken() {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function bearer(request) {
  const h = (request.headers.get("authorization") || "").trim();
  if (!h.toLowerCase().startsWith("bearer ")) return null;
  const tok = h.slice(7).trim();
  return tok.length >= 16 && tok.length <= 512 ? tok : null;
}

// ---------------------------------------------------------------- pelapor kapasitas mesin

export const REPORT_MIN_INTERVAL_MS = 60_000; // laporan lebih rapat dari ini ditolak (too_soon)
export const REPORTERS_PER_OWNER = 20;
const KB_MAX = 2 ** 50; // ~1 EiB dalam kB: batas wajar, menolak angka ngawur
const REPORT_INT_FIELDS = ["mem_total_kb", "mem_used_kb", "mem_avail_kb", "disk_total_kb", "disk_used_kb", "disk_avail_kb"];

function numIn(v, min, max, integer) {
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return undefined;
  return integer ? Math.round(v) : Math.round(v * 100) / 100;
}

// Ambil HANYA angka kapasitas dari body laporan; field lain diabaikan (tidak pernah disimpan).
// Kembalikan null kalau ada angka yang tidak masuk akal.
export function sanitizeMachineReport(body, nowMs = Date.now()) {
  if (!body || typeof body !== "object") return null;
  const at = normalizeTs(body.reported_at);
  if (!at) return null;
  const atMs = Date.parse(at);
  // Jam VM boleh meleset, tapi tidak lebih dari 1 hari ke depan.
  if (!Number.isFinite(atMs) || atMs > nowMs + 86_400_000) return null;
  const out = { reported_at: at };
  const cpu = numIn(body.cpu_count, 1, 4096, true);
  const quota = numIn(body.cpu_quota, 0.01, 4096, false);
  const loads = ["load1", "load5", "load15"].map((f) => numIn(body[f], 0, 100_000, false));
  if (cpu === undefined || quota === undefined || loads.includes(undefined)) return null;
  out.cpu_count = cpu;
  out.cpu_quota = quota;
  [out.load1, out.load5, out.load15] = loads;
  for (const f of REPORT_INT_FIELDS) {
    const v = numIn(body[f], 0, KB_MAX, true);
    if (v === undefined) return null;
    out[f] = v;
  }
  if (out.mem_total_kb !== null && out.mem_avail_kb !== null && out.mem_avail_kb > out.mem_total_kb) return null;
  if (out.disk_total_kb !== null && out.disk_avail_kb !== null && out.disk_avail_kb > out.disk_total_kb) return null;
  if (out.mem_total_kb === null && out.disk_total_kb === null && out.cpu_count === null) return null;
  return out;
}

export const MACHINE_REPORT_COLUMNS = Object.freeze([
  "cpu_count", "cpu_quota", "load1", "load5", "load15", ...REPORT_INT_FIELDS,
]);

export function isSha256Hex(v) {
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
}

export function isReporterId(v) {
  return typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
}

export function newReporterId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- relay ADB (Gelombang O)
//
// Frame biner WebSocket antara app <-> agen (Durable Object hanya meneruskan apa adanya,
// tidak menafsirkan isi ADB): [u32 BE streamId][u8 type][payload].
// type: 1=open, 2=data, 3=close, 4=error (payload teks pendek).
// Keepalive teks "ping" -> "pong" ditangani auto-response DO, bukan frame ini.

export const RELAY_FRAME_MAX_BYTES = 256 * 1024; // total frame termasuk header 5 byte
export const RELAY_SESSION_MAX_MS = 2 * 60 * 60_000; // sesi app maks 2 jam
export const RELAY_IDLE_MAX_MS = 10 * 60_000; // tanpa frame dua arah 10 menit = idle
export const RELAY_APP_ACTIVE_MS = 10_000; // appOnline di status hanya bila frame terakhir <=10 dtk lalu
export const RELAY_SESSION_MAX_BYTES = 512 * 1024 * 1024; // total dua arah per sesi app
export const RELAY_RATE_MAX_FRAMES_PER_SEC = 5_000;
export const RELAY_RATE_MAX_BYTES_PER_SEC = 64 * 1024 * 1024;
export const RELAY_FRAME_TYPES = new Set([1, 2, 3, 4]);

const MACHINE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isMachineId(v) {
  return typeof v === "string" && MACHINE_ID_RE.test(v);
}

/**
 * Periksa header frame relay. Kembalikan kode galat ("frame_too_large" | "bad_frame") atau null.
 * Isi payload tidak diperiksa sama sekali.
 */
export function relayFrameError(byteLength, typeByte) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 5) return "bad_frame";
  if (byteLength > RELAY_FRAME_MAX_BYTES) return "frame_too_large";
  if (!RELAY_FRAME_TYPES.has(typeByte)) return "bad_frame";
  return null;
}
