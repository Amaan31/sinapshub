import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { __test } from "../src/index.js";
import { utcDay } from "../src/logic.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ROOM = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ADMIN = "admin-token-yang-panjang-sekali-0123456789";

// D1 tiruan di atas node:sqlite (API prepare/bind/all/run/batch seperti D1).
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const wrap = (sql, params = []) => ({
    sql,
    params,
    bind: (...p) => wrap(sql, p),
    all: async () => ({ results: db.prepare(sql).all(...params), meta: { rows_read: 1, rows_written: 0 } }),
    run: async () => {
      const r = db.prepare(sql).run(...params);
      return { meta: { changes: Number(r.changes), rows_read: 0, rows_written: Number(r.changes) } };
    },
  });
  return {
    raw: db,
    prepare: (sql) => wrap(sql),
    batch: async (stmts) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function freshEnv() {
  const s = __test.state;
  s.day = utcDay();
  s.base = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  s.pending = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  s.loadedAt = 0;
  s.flushedAt = 0;
  s.auth.clear();
  s.members.clear();
  return { DB: fakeD1(), ADMIN_TOKEN: ADMIN, BRAKE_PERCENT: "70" };
}

const ctx = { waitUntil: (p) => p };

async function call(env, method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://mirror.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, body: await res.json() };
}

async function appToken(env, owner) {
  const r = await call(env, "POST", "/v1/admin/tokens", { token: ADMIN, body: { scope: "app", owner_user: owner, label: "tes" } });
  assert.equal(r.status, 200);
  return r.body.token;
}

function seedRoom(env) {
  const now = "2026-12-11T05:00:00.000000Z";
  env.DB.raw.prepare("INSERT INTO rooms (id, slug, name, kind, created_by, created_at, updated_at) VALUES (?, 'umum', 'Umum', 'division', ?, ?, ?)").run(ROOM, ME, now, now);
  env.DB.raw.prepare("INSERT INTO room_members (id, room_id, member_key, owner_user, display_name, kind, role, updated_at) VALUES (1, ?, 'user:me', ?, 'Saya', 'human', 'owner', ?)").run(ROOM, ME, now);
}

const msg = (id, owner = ME) => ({
  id, room_id: ROOM, author_key: "user:me", author_user: owner, body: `pesan ${id}`, mentions: [],
  created_at: "2026-12-11T05:00:00Z", updated_at: `2026-12-11T05:00:0${id % 10}Z`,
});

test("health publik, rute lain butuh token", async () => {
  const env = freshEnv();
  assert.equal((await call(env, "GET", "/health")).status, 200);
  assert.equal((await call(env, "GET", "/v1/status")).status, 401);
  assert.equal((await call(env, "GET", "/v1/status", { token: "token-asal-asalan-panjang" })).status, 401);
});

test("token di URL ditolak", async () => {
  const env = freshEnv();
  const r = await call(env, "GET", `/v1/status?token=${ADMIN}`);
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "token_in_url");
});

test("token app hanya bisa baca ruang yang ia ikuti, keyset jalan", async () => {
  const env = freshEnv();
  seedRoom(env);
  const mine = await appToken(env, ME);
  const theirs = await appToken(env, OTHER);
  const w = await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "messages", rows: [msg(1), msg(2), msg(3)] } });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal(w.body.written, 3);
  assert.equal((await call(env, "GET", `/v1/rooms/${ROOM}/messages`, { token: theirs })).status, 403);
  const p1 = await call(env, "GET", `/v1/rooms/${ROOM}/messages?after=0&limit=2`, { token: mine });
  assert.deepEqual(p1.body.rows.map((r) => r.id), [1, 2]);
  assert.equal(p1.body.next, 2);
  const p2 = await call(env, "GET", `/v1/rooms/${ROOM}/messages?after=2&limit=2`, { token: mine });
  assert.deepEqual(p2.body.rows.map((r) => r.id), [3]);
  assert.equal(p2.body.next, null);
  assert.equal((await call(env, "GET", `/v1/rooms/${ROOM}/messages?after=1%20OR%201`, { token: mine })).status, 400);
});

test("tidak bisa menulis atas nama orang lain atau ke ruang yang tidak diikuti", async () => {
  const env = freshEnv();
  seedRoom(env);
  const mine = await appToken(env, ME);
  const theirs = await appToken(env, OTHER);
  assert.equal((await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "messages", rows: [msg(4, OTHER)] } })).status, 403);
  assert.equal((await call(env, "POST", "/v1/mirror", { token: theirs, body: { table: "messages", rows: [msg(4, OTHER)] } })).status, 403);
  assert.equal((await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "rooms", rows: [] } })).status, 400);
});

test("kirim ulang tidak membuat dobel", async () => {
  const env = freshEnv();
  seedRoom(env);
  const mine = await appToken(env, ME);
  await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "messages", rows: [msg(5)] } });
  await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "messages", rows: [msg(5)] } });
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
});

test("rem 70%: tulis ditolak 429 dengan status jelas, baca tetap jalan; 90%: berhenti", async () => {
  const env = freshEnv();
  seedRoom(env);
  const mine = await appToken(env, ME);
  env.DB.raw.prepare("INSERT INTO usage_daily (day, requests, rows_read, rows_written, updated_at) VALUES (?, 0, 0, 72000, 'x') ON CONFLICT(day) DO UPDATE SET rows_written = 72000")
    .run(utcDay());
  __test.state.loadedAt = 0;
  __test.state.base = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  __test.state.pending = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  const w = await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "messages", rows: [msg(6)] } });
  assert.equal(w.status, 429);
  assert.equal(w.body.error, "brake");
  assert.equal(w.body.mode, "save");
  assert.ok(w.body.resetsAt);
  assert.equal((await call(env, "GET", `/v1/rooms/${ROOM}/messages`, { token: mine })).status, 200);
  const st = await call(env, "GET", "/v1/status", { token: mine });
  assert.equal(st.body.mode, "save");
  assert.equal(st.body.estimate, true);

  env.DB.raw.prepare("UPDATE usage_daily SET rows_written = 95000").run();
  __test.state.loadedAt = 0;
  __test.state.pending = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  assert.equal((await call(env, "GET", `/v1/rooms/${ROOM}/messages`, { token: mine })).status, 429);
  assert.equal((await call(env, "GET", "/v1/status", { token: mine })).status, 200);
});

test("token dicabut tidak bisa dipakai lagi", async () => {
  const env = freshEnv();
  const mine = await appToken(env, ME);
  assert.equal((await call(env, "GET", "/v1/status", { token: mine })).status, 200);
  const r = await call(env, "POST", "/v1/devices/revoke", { token: mine, body: { token: mine } });
  assert.equal(r.body.revoked, 1);
  assert.equal((await call(env, "GET", "/v1/status", { token: mine })).status, 401);
});

test("ekspor backup butuh token backup dan memakai keyset", async () => {
  const env = freshEnv();
  seedRoom(env);
  const mine = await appToken(env, ME);
  await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "messages", rows: [msg(1), msg(2)] } });
  assert.equal((await call(env, "GET", "/v1/export?table=messages", { token: mine })).status, 403);
  const b = await call(env, "POST", "/v1/admin/tokens", { token: ADMIN, body: { scope: "backup", label: "drive" } });
  const e1 = await call(env, "GET", "/v1/export?table=messages&limit=1", { token: b.body.token });
  assert.equal(e1.body.rows.length, 1);
  const e2 = await call(env, "GET", `/v1/export?table=messages&limit=1&since=${encodeURIComponent(e1.body.next)}`, { token: b.body.token });
  assert.equal(e2.body.rows[0].id, 2);
});

test("cron: tanpa konfigurasi Supabase tidak pura-pura sukses", async () => {
  const env = freshEnv();
  const out = await __test.runCron({ scheduledTime: Date.UTC(2026, 11, 11, 0, 17) }, env);
  assert.equal(out.ping.ok, false);
  assert.equal(out.ping.reason, "not_configured");
  assert.equal(out.reconcile.ok, false);
  const row = env.DB.raw.prepare("SELECT value FROM sync_state WHERE key = 'last_cron'").get();
  assert.ok(row);
});

test("cron: rekonsiliasi menarik keyset dari Supabase dan menyimpan watermark", async () => {
  const env = { ...freshEnv(), SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_tes", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_tes" };
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    seen.push(String(url));
    if (String(url).includes("/rpc/kantor_ping")) return new Response("{\"ok\":true}", { status: 200 });
    if (String(url).includes("/rest/v1/messages?")) {
      return new Response(JSON.stringify([{ ...msg(7), updated_at: "2026-12-11T05:00:07.5+00:00" }]), { status: 200 });
    }
    return new Response("[]", { status: 200 });
  };
  try {
    const out = await __test.runCron({ scheduledTime: Date.UTC(2026, 11, 11, 6, 17) }, env);
    assert.equal(out.ping.ok, true);
    assert.equal(out.reconcile.report.messages, 1);
    assert.ok(seen.every((u) => !/offset/i.test(u)));
    const wm = env.DB.raw.prepare("SELECT value FROM sync_state WHERE key = 'wm:messages'").get();
    assert.equal(wm.value, "2026-12-11T05:00:07.500000Z|7");
    const out2 = await __test.runCron({ scheduledTime: Date.UTC(2026, 11, 11, 7, 17) }, env);
    assert.equal(out2.ping, undefined);
    assert.ok(seen.some((u) => u.includes("id.gt.7")));
    assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Pustaka pribadi (room_id NULL) hanya bisa ditulis/dibaca pemiliknya", async () => {
  const env = freshEnv();
  const mine = await appToken(env, ME);
  const theirs = await appToken(env, OTHER);
  const item = { id: 1, room_id: null, title: "Catatan", body: "isi", tags: ["a"], client_id: "lib-1", owner_user: ME,
    created_at: "2026-12-11T05:00:00Z", updated_at: "2026-12-11T05:00:00Z" };
  const w = await call(env, "POST", "/v1/mirror", { token: mine, body: { table: "library_items", rows: [item] } });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal((await call(env, "POST", "/v1/mirror", { token: theirs, body: { table: "library_items", rows: [item] } })).status, 403);
  const r1 = await call(env, "GET", "/v1/library", { token: mine });
  assert.deepEqual(r1.body.rows.map((r) => r.client_id), ["lib-1"]);
  const r2 = await call(env, "GET", "/v1/library", { token: theirs });
  assert.equal(r2.body.rows.length, 0);
});
