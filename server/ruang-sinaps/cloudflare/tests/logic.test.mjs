import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  computeBrake, allowedInMode, parseLimit, parseIdCursor, parseUpdatedCursor, readBrakePercent,
  sanitizeRow, upsertSql, rowValues, supabaseKeysetPath, normalizeTs, RateLimiter, TABLES, DEFAULT_LIMITS,
  MAX_LIMIT, BRAKE_LIMIT, nextResetMs,
} from "../src/logic.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

function db() {
  const d = new DatabaseSync(":memory:");
  d.exec(schema);
  return d;
}

test("rem: normal < 70%, hemat ≥ 70%, berhenti ≥ 90%", () => {
  const L = DEFAULT_LIMITS;
  assert.equal(computeBrake({ requests: 69_000 }, L, 70).mode, "normal");
  assert.equal(computeBrake({ requests: 70_000 }, L, 70).mode, "save");
  assert.equal(computeBrake({ rowsRead: 3_600_000 }, L, 70).mode, "save");
  const b = computeBrake({ rowsWritten: 90_000 }, L, 70);
  assert.equal(b.mode, "stop");
  assert.equal(b.metric, "rowsWritten");
  assert.equal(b.percent, 90);
});

test("rem: metrik terburuk yang menentukan", () => {
  const b = computeBrake({ requests: 10, rowsRead: 4_000_000, rowsWritten: 10 }, DEFAULT_LIMITS, 70);
  assert.equal(b.metric, "rowsRead");
  assert.equal(b.percent, 80);
});

test("rem: BRAKE_PERCENT dibatasi 10–95, bawaan 70", () => {
  assert.equal(readBrakePercent({}), 70);
  assert.equal(readBrakePercent({ BRAKE_PERCENT: "5" }), 10);
  assert.equal(readBrakePercent({ BRAKE_PERCENT: "99" }), 95);
  assert.equal(computeBrake({ requests: 95_000 }, DEFAULT_LIMITS, 85).stopAt, 99);
});

test("mode hemat: tulis ditolak, baca & daftar boleh; berhenti: hanya health/status", () => {
  assert.equal(allowedInMode("save", "write"), false);
  assert.equal(allowedInMode("save", "read"), true);
  assert.equal(allowedInMode("save", "register"), true);
  assert.equal(allowedInMode("stop", "read"), false);
  assert.equal(allowedInMode("stop", "status"), true);
  assert.equal(allowedInMode("normal", "write"), true);
});

test("limit dibatasi; saat rem lebih kecil", () => {
  assert.equal(parseLimit("1000", false), MAX_LIMIT);
  assert.equal(parseLimit("1000", true), BRAKE_LIMIT);
  assert.equal(parseLimit("0", false), 1);
  assert.equal(parseLimit("abc", false), 50);
  assert.equal(parseLimit(null, true), BRAKE_LIMIT);
});

test("kursor keyset ditolak kalau rusak", () => {
  assert.deepEqual(parseIdCursor(""), { value: null });
  assert.deepEqual(parseIdCursor("42"), { value: 42 });
  assert.ok(parseIdCursor("1 OR 1=1").error);
  assert.ok(parseIdCursor("-1").error);
  assert.ok(parseUpdatedCursor("2026-12-11T05:00:00Z").error);
  assert.deepEqual(parseUpdatedCursor("2026-12-11T05:00:00.000000Z|7").value, { at: "2026-12-11T05:00:00.000000Z", id: 7 });
  const u = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  assert.equal(parseUpdatedCursor(`2026-12-11T05:00:00Z|${u}`).value.id, u);
});

test("waktu dinormalkan supaya urutan teks = urutan waktu", () => {
  const a = normalizeTs("2026-12-11T05:00:00+00:00");
  const b = normalizeTs("2026-12-11T05:00:00.1+00:00");
  const c = normalizeTs("2026-12-11T12:00:00.25+07:00");
  assert.equal(a, "2026-12-11T05:00:00.000000Z");
  assert.ok(a < b && b < c);
  assert.equal(normalizeTs("bukan waktu"), undefined);
});

test("sanitizeRow menolak id palsu dan membuang kolom asing", () => {
  const room = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  assert.equal(sanitizeRow("messages", { id: "abc", room_id: room, updated_at: "2026-12-11T05:00:00Z" }), null);
  assert.equal(sanitizeRow("messages", { id: 1, room_id: "x", updated_at: "2026-12-11T05:00:00Z" }), null);
  assert.equal(sanitizeRow("nope", { id: 1 }), null);
  const r = sanitizeRow("messages", {
    id: 5, room_id: room, author_key: "a", author_user: room, body: "hai", mentions: ["@b"],
    created_at: "2026-12-11T05:00:00Z", updated_at: "2026-12-11T05:00:00Z", evil: "x",
  });
  assert.equal(r.mentions, '["@b"]');
  assert.equal("evil" in r, false);
});

test("supabaseKeysetPath memakai keyset (updated_at,id), tanpa offset", () => {
  const p = supabaseKeysetPath("messages", { at: "2026-12-11T05:00:00.000000Z", id: 9 }, 100);
  assert.match(p, /^\/rest\/v1\/messages\?/);
  assert.ok(!/offset/i.test(p));
  const q = new URLSearchParams(p.split("?")[1]);
  assert.equal(q.get("order"), "updated_at.asc,id.asc");
  assert.equal(q.get("or"), "(updated_at.gt.2026-12-11T05:00:00.000000Z,and(updated_at.eq.2026-12-11T05:00:00.000000Z,id.gt.9))");
  assert.equal(q.get("limit"), "100");
});

test("upsert D1 idempoten dan tidak menimpa dengan versi lebih tua", () => {
  const d = db();
  const room = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  const base = { id: 1, room_id: room, author_key: "a", author_user: room, body: "v2", created_at: "2026-12-11T05:00:00Z" };
  const sql = upsertSql("messages");
  const put = (row) => d.prepare(sql).run(...rowValues("messages", sanitizeRow("messages", row)));
  put({ ...base, updated_at: "2026-12-11T05:00:02Z" });
  put({ ...base, updated_at: "2026-12-11T05:00:02Z" });
  put({ ...base, body: "v1-lama", updated_at: "2026-12-11T05:00:01Z" });
  const rows = d.prepare("SELECT id, body FROM messages").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, "v2");
});

test("semua tabel cermin punya kolom sesuai TABLES", () => {
  const d = db();
  for (const [t, cols] of Object.entries(TABLES)) {
    const have = d.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    assert.deepEqual(have, cols, t);
  }
});

function plan(d, sql, params) {
  return d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail).join(" | ");
}

test("query Worker memakai indeks (tidak ada SCAN tabel penuh)", () => {
  const d = db();
  const room = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  const cols = TABLES.messages.join(", ");
  const checks = [
    [`SELECT ${cols} FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?`, [room, 0, 50]],
    [`SELECT ${cols} FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, [room, 99, 50]],
    ["SELECT 1 AS ok FROM room_members WHERE owner_user = ? AND room_id = ? LIMIT 1", [room, room]],
    ["SELECT owner_user, scope FROM devices WHERE token_hash = ? AND revoked_at IS NULL", ["h"]],
    ["SELECT requests, rows_read, rows_written FROM usage_daily WHERE day = ?", ["2026-12-11"]],
    ["SELECT key, value FROM sync_state WHERE key >= 'wm:' AND key < 'wm;'", []],
    ["SELECT r.id, r.slug FROM room_members m JOIN rooms r ON r.id = m.room_id WHERE m.owner_user = ? GROUP BY r.id LIMIT 200", [room]],
  ];
  for (const t of ["tasks", "approvals", "reviews", "reactions", "content_items", "library_items", "summaries", "decisions", "room_members"]) {
    const c = TABLES[t].join(", ");
    checks.push([`SELECT ${c} FROM ${t} WHERE room_id = ? AND (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?`, [room, "2026", 0, 50]]);
    checks.push([`SELECT ${c} FROM ${t} WHERE room_id = ? ORDER BY updated_at, id LIMIT ?`, [room, 50]]);
  }
  const lib = TABLES.library_items.join(", ");
  checks.push([`SELECT ${lib} FROM library_items WHERE owner_user = ? AND room_id IS NULL AND (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?`, [room, "2026", 0, 50]]);
  checks.push([`SELECT ${lib} FROM library_items WHERE owner_user = ? AND room_id IS NULL ORDER BY updated_at, id LIMIT ?`, [room, 50]]);
  for (const t of Object.keys(TABLES)) {
    const c = TABLES[t].join(", ");
    checks.push([`SELECT ${c} FROM ${t} WHERE (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?`, ["2026", 0, 200]]);
  }
  for (const [sql, params] of checks) {
    const p = plan(d, sql, params);
    assert.ok(!/SCAN (TABLE )?\w+(?! USING)/.test(p.replace(/SCAN \w+ USING (COVERING )?INDEX/g, "")), `${sql}\n  → ${p}`);
    assert.ok(!/USE TEMP B-TREE FOR ORDER BY/.test(p), `butuh sort sementara: ${sql}\n  → ${p}`);
  }
});

test("RateLimiter per menit", () => {
  let t = 0;
  const rl = new RateLimiter(2, () => t);
  assert.equal(rl.hit("a"), true);
  assert.equal(rl.hit("a"), true);
  assert.equal(rl.hit("a"), false);
  t = 60_000;
  assert.equal(rl.hit("a"), true);
});

test("reset pemakaian 00:00 UTC", () => {
  assert.equal(new Date(nextResetMs(Date.UTC(2026, 11, 11, 23, 59))).toISOString(), "2026-12-12T00:00:00.000Z");
});

test("pelapor: query daftar laporan & auth memakai indeks (tanpa SCAN penuh)", async () => {
  const { MACHINE_REPORT_COLUMNS } = await import("../src/logic.js");
  const d = db();
  const plan = (sql, ...p) => d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p).map((r) => r.detail).join(" | ");
  const cols = MACHINE_REPORT_COLUMNS.map((c) => `m.${c}`).join(", ");
  const list = plan(`SELECT r.id, r.label, ${cols} FROM machine_reporters r LEFT JOIN machine_reports m ON m.reporter_id = r.id WHERE r.owner_user = ? AND r.revoked_at IS NULL ORDER BY r.id LIMIT 50`, "u");
  assert.doesNotMatch(list, /SCAN r\b|SCAN machine_reporters|TEMP B-TREE/, list);
  const auth = plan("SELECT id, owner_user FROM machine_reporters WHERE token_hash = ? AND revoked_at IS NULL", "h");
  assert.doesNotMatch(auth, /SCAN/, auth);
});

test("pelapor: sanitizeMachineReport hanya menyimpan angka kapasitas", async () => {
  const { sanitizeMachineReport } = await import("../src/logic.js");
  const now = Date.parse("2026-12-11T06:00:00Z");
  const ok = sanitizeMachineReport({ reported_at: "2026-12-11T05:59:00Z", cpu_count: 4, cpu_quota: null, load1: 1.234, mem_total_kb: 100, mem_avail_kb: 50, mem_used_kb: 50, disk_total_kb: null, hostname: "x" }, now);
  assert.equal(ok.load1, 1.23);
  assert.equal(ok.cpu_quota, null);
  assert.equal("hostname" in ok, false);
  assert.equal(sanitizeMachineReport({ reported_at: "kemarin", cpu_count: 4 }, now), null);
  assert.equal(sanitizeMachineReport({ reported_at: "2026-12-11T05:59:00Z", cpu_count: -1 }, now), null);
  assert.equal(sanitizeMachineReport({ reported_at: "2026-12-11T05:59:00Z", cpu_count: "4" }, now), null);
  assert.equal(sanitizeMachineReport({ reported_at: "2026-12-11T05:59:00Z" }, now), null);
});

test("Gelombang I: sanitizeRow rooms membawa kolom topik", async () => {
  const { sanitizeRow } = await import("../src/logic.js");
  const row = sanitizeRow("rooms", {
    id: "11111111-2222-4333-8444-555555555555", slug: "info", name: "Info", kind: "division", created_by: "11111111-2222-4333-8444-666666666666",
    created_at: "2026-12-11T05:00:00Z", updated_at: "2026-12-11T05:00:00Z", icon: "i", topic_order: 2, closed_at: "2026-12-11T05:00:00Z", pinned_message_id: 9,
  });
  assert.ok(row);
  assert.equal(row.icon, "i");
  assert.equal(row.topic_order, 2);
  assert.equal(row.pinned_message_id, 9);
  assert.ok(row.closed_at);
  assert.equal(sanitizeRow("rooms", { id: "11111111-2222-4333-8444-555555555555", updated_at: "2026-12-11T05:00:00Z", closed_at: "bukan-tanggal" }), null);
});
