import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { __test, RelayRoom } from "../src/index.js";
import { utcDay, isMachineId, relayFrameError, RELAY_FRAME_MAX_BYTES, RELAY_SESSION_MAX_BYTES } from "../src/logic.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ADMIN = "admin-token-yang-panjang-sekali-0123456789";

// --- Tiruan API Cloudflare yang tidak ada di Node: Response 101, WebSocketPair,
// WebSocketRequestResponsePair, ctx DO (acceptWebSocket/getWebSockets/storage alarm).
const RealResponse = globalThis.Response;
class FakeResponse extends RealResponse {
  constructor(body, init = {}) {
    if (init.status === 101) {
      super(null, { status: 200, headers: init.headers });
      this._status = 101;
      this.webSocket = init.webSocket;
    } else {
      super(body, init);
    }
  }
  get status() {
    return this._status ?? super.status;
  }
}
globalThis.Response = FakeResponse;
globalThis.WebSocketRequestResponsePair = class {
  constructor(request, response) {
    this.request = request;
    this.response = response;
  }
};

class FakeSocket {
  constructor() {
    this.readyState = 1;
    this.inbox = [];
    this.closedWith = null;
    this.attachment = null;
    this.peer = null;
    this._ctx = null;
    this._room = null;
  }
  send(message) {
    if (this.readyState !== 1) throw new Error("socket closed");
    return this.peer.receive(message);
  }
  receive(message) {
    this.inbox.push(message);
    if (this._room) return this._room.webSocketMessage(this, message);
    return undefined;
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
    if (this.peer && this.peer.readyState !== 3) {
      this.peer.readyState = 3;
      this.peer.closedWith = { code, reason };
    }
    if (this._ctx) this._ctx.sockets = this._ctx.sockets.filter((s) => s !== this);
    if (this._room) this._room.webSocketClose(this, code, reason, true);
    else if (this.peer && this.peer._room) this.peer._room.webSocketClose(this.peer, code, reason, true);
  }
  serializeAttachment(value) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
}
globalThis.WebSocketPair = class {
  constructor() {
    const client = new FakeSocket();
    const server = new FakeSocket();
    client.peer = server;
    server.peer = client;
    this[0] = client;
    this[1] = server;
  }
};

function makeCtx() {
  return {
    sockets: [],
    autoResponse: null,
    _room: null,
    storage: {
      alarm: null,
      async setAlarm(t) { this.alarm = t; },
      async deleteAlarm() { this.alarm = null; },
      async getAlarm() { return this.alarm; },
    },
    acceptWebSocket(ws) {
      ws._ctx = this;
      ws._room = this._room;
      this.sockets.push(ws);
    },
    getWebSockets() {
      return this.sockets.filter((s) => s.readyState === 1);
    },
    setWebSocketAutoResponse(pair) {
      this.autoResponse = pair;
    },
  };
}

class FakeRelayNamespace {
  constructor() {
    this.rooms = new Map();
  }
  idFromName(name) {
    return name;
  }
  get(id) {
    if (!this.rooms.has(id)) {
      const ctx = makeCtx();
      const room = new RelayRoom(ctx, {});
      ctx._room = room;
      this.rooms.set(id, {
        ctx,
        room,
        fetch: (input, init) => room.fetch(typeof input === "string" ? new Request(input, init) : input),
      });
    }
    return this.rooms.get(id);
  }
}

// D1 tiruan di atas node:sqlite (sama seperti worker.test.mjs).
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
  return { DB: fakeD1(), ADMIN_TOKEN: ADMIN, BRAKE_PERCENT: "70", RELAY: new FakeRelayNamespace() };
}

const ctx = { waitUntil: (p) => p };

async function call(env, method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://mirror.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env, ctx,
  );
  return { status: res.status, body: res.status === 101 ? null : await res.json(), res };
}

async function wsConnect(env, { machine = "mi9-se", role, token, upgrade = true } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (upgrade) headers.upgrade = "websocket";
  const res = await worker.fetch(
    new Request(`https://mirror.test/v1/relay/ws?machine=${machine}&role=${role}`, { headers }),
    env, ctx,
  );
  return { status: res.status, body: res.status === 101 ? null : await res.json(), client: res.webSocket || null };
}

async function appToken(env, owner = ME) {
  const r = await call(env, "POST", "/v1/admin/tokens", { token: ADMIN, body: { scope: "app", owner_user: owner, label: "tes" } });
  assert.equal(r.status, 200);
  return r.body.token;
}

async function agentToken(env, app, machineId = "mi9-se") {
  const r = await call(env, "POST", "/v1/relay/agents", { token: app, body: { machineId, label: "agen tes" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}

function frame(streamId, type, payload = []) {
  const buf = new ArrayBuffer(5 + payload.length);
  const v = new DataView(buf);
  v.setUint32(0, streamId, false); // big-endian
  v.setUint8(4, type);
  new Uint8Array(buf).set(payload, 5);
  return buf;
}
const bytes = (msg) => [...new Uint8Array(msg)];

async function pairUp(env, app, agentTok, machine = "mi9-se") {
  const a = await wsConnect(env, { machine, role: "agent", token: agentTok });
  assert.equal(a.status, 101, JSON.stringify(a.body));
  const p = await wsConnect(env, { machine, role: "app", token: app });
  assert.equal(p.status, 101, JSON.stringify(p.body));
  return { agent: a.client, app: p.client };
}

test("relay: machineId & header frame divalidasi logika murni", () => {
  assert.equal(isMachineId("mi9-se"), true);
  assert.equal(isMachineId("a"), true);
  assert.equal(isMachineId("-mi9"), false);
  assert.equal(isMachineId("Mi9"), false);
  assert.equal(isMachineId(""), false);
  assert.equal(isMachineId("x".repeat(33)), false);
  assert.equal(relayFrameError(5, 1), null);
  assert.equal(relayFrameError(RELAY_FRAME_MAX_BYTES, 2), null);
  assert.equal(relayFrameError(RELAY_FRAME_MAX_BYTES + 1, 2), "frame_too_large");
  assert.equal(relayFrameError(4, 2), "bad_frame");
  assert.equal(relayFrameError(5, 9), "bad_frame");
});

test("relay: buat token agen (hash saja disimpan), status, admin untuk pemasangan awal", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  const rows = env.DB.raw.prepare("SELECT * FROM relay_agents").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].machine_id, "mi9-se");
  assert.equal(rows[0].owner_user, ME);
  assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(rows).includes(tok), false);
  const st = await call(env, "GET", "/v1/relay/status?machine=mi9-se", { token: app });
  assert.deepEqual({ agentOnline: st.body.agentOnline, appOnline: st.body.appOnline }, { agentOnline: false, appOnline: false });
  assert.equal((await call(env, "GET", "/v1/relay/status?machine=Mesin_Saya", { token: app })).status, 400);
  assert.equal((await call(env, "POST", "/v1/relay/agents", { token: app, body: { machineId: "-x" } })).status, 400);
  // Admin boleh membuatkan untuk pemilik tertentu; tanpa owner_user ditolak.
  const adm = await call(env, "POST", "/v1/relay/agents", { token: ADMIN, body: { owner_user: OTHER, machineId: "vm-lain", label: "awal" } });
  assert.equal(adm.status, 200, JSON.stringify(adm.body));
  assert.equal(adm.body.owner, OTHER);
  assert.equal((await call(env, "POST", "/v1/relay/agents", { token: ADMIN, body: { machineId: "vm-lain" } })).status, 400);
  // Token backup tidak boleh mengelola relay.
  const bak = await call(env, "POST", "/v1/admin/tokens", { token: ADMIN, body: { scope: "backup", label: "drive" } });
  assert.equal((await call(env, "POST", "/v1/relay/agents", { token: bak.body.token, body: { machineId: "mi9-se" } })).status, 403);
});

test("relay: auth WS gagal, peran/mesin salah, tanpa upgrade", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  assert.equal((await wsConnect(env, { role: "agent" })).status, 401);
  assert.equal((await wsConnect(env, { role: "agent", token: "token-asal-asalan-panjang" })).status, 401);
  assert.equal((await wsConnect(env, { role: "app", token: "token-asal-asalan-panjang" })).status, 401);
  assert.equal((await wsConnect(env, { role: "admin", token: app })).status, 400);
  assert.equal((await wsConnect(env, { machine: "Mesin", role: "agent", token: tok })).status, 400);
  assert.equal((await wsConnect(env, { role: "agent", token: tok, upgrade: false })).status, 426);
  // Token tertukar peran tidak bisa dipakai.
  assert.equal((await wsConnect(env, { role: "agent", token: app })).status, 401);
  assert.equal((await wsConnect(env, { role: "app", token: tok })).status, 401);
  // Token agen mesin lain ditolak jelas.
  const mismatch = await wsConnect(env, { machine: "mesin-lain", role: "agent", token: tok });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.error, "machine_mismatch");
});

test("relay: app saat agen offline ditolak 503 sebelum upgrade; pairing meneruskan frame apa adanya", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  const early = await wsConnect(env, { role: "app", token: app });
  assert.equal(early.status, 503);
  assert.equal(early.body.error, "agent_offline");
  const { agent, app: appWs } = await pairUp(env, app, tok);
  const st = await call(env, "GET", "/v1/relay/status?machine=mi9-se", { token: app });
  assert.deepEqual({ agentOnline: st.body.agentOnline, appOnline: st.body.appOnline }, { agentOnline: true, appOnline: true });
  const f1 = frame(7, 1, [1, 2, 3]);
  await appWs.send(f1);
  assert.deepEqual(bytes(agent.inbox[0]), bytes(f1));
  const f2 = frame(7, 2, [9, 8, 7, 6]);
  await agent.send(f2);
  assert.deepEqual(bytes(appWs.inbox[0]), bytes(f2));
  // Pemilik lain tidak melihat agen ini online (DO per pemilik+mesin).
  const other = await appToken(env, OTHER);
  const st2 = await call(env, "GET", "/v1/relay/status?machine=mi9-se", { token: other });
  assert.equal(st2.body.agentOnline, false);
  assert.equal((await wsConnect(env, { role: "app", token: other })).status, 503);
});

test("relay: agen duplikat ditolak 409; app baru pemilik sama mengambil alih sesi lama", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  const { agent, app: appWs } = await pairUp(env, app, tok);
  const dupAgent = await wsConnect(env, { role: "agent", token: tok });
  assert.equal(dupAgent.status, 409);
  assert.equal(dupAgent.body.error, "role_taken");
  // Gelombang W: WSS app dipertahankan Rust untuk dipakai ulang, jadi appOnline
  // sering berarti sesi sendiri. Sambungan app baru (DO per pemilik+mesin, jadi
  // pasti pemilik sama) mengambil alih: yang lama ditutup 4011, bukan 409.
  const dupApp = await wsConnect(env, { role: "app", token: app });
  assert.equal(dupApp.status, 101, JSON.stringify(dupApp.body));
  assert.equal(appWs.closedWith.code, 4011);
  await dupApp.client.send(frame(1, 2, [42]));
  assert.equal(agent.inbox.length, 1);
  // Status: sesi app yang tidak aktif >10 detik tidak dilaporkan appOnline
  // (preflight app lama tidak boleh menganggapnya busy), tapi appConnected jujur.
  const room = [...env.RELAY.rooms.values()][0].room;
  for (const m of room.meta.values()) if (m.role === "app") m.lastActivityAt = Date.now() - 60_000;
  const st = await call(env, "GET", "/v1/relay/status?machine=mi9-se", { token: app });
  assert.equal(st.body.agentOnline, true);
  assert.equal(st.body.appOnline, false);
  assert.equal(st.body.appConnected, true);
});

test("relay: frame maks 256 KiB; lebih besar / tipe asing / teks menutup kedua sisi", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  let pair = await pairUp(env, app, tok);
  const maxFrame = frame(3, 2, new Array(RELAY_FRAME_MAX_BYTES - 5).fill(7));
  await pair.app.send(maxFrame);
  assert.equal(pair.agent.inbox[0].byteLength, RELAY_FRAME_MAX_BYTES);
  await pair.app.send(frame(3, 2, new Array(RELAY_FRAME_MAX_BYTES - 4).fill(7)));
  assert.equal(pair.app.closedWith.code, 4003);
  assert.equal(pair.agent.closedWith.code, 4003);
  assert.equal(pair.agent.inbox.length, 1); // frame pelanggar tidak diteruskan

  pair = await pairUp(env, app, tok);
  await pair.agent.send(frame(3, 9, [1]));
  assert.equal(pair.app.closedWith.code, 4010);
  assert.equal(pair.agent.closedWith.code, 4010);

  pair = await pairUp(env, app, tok);
  await pair.app.send("halo");
  assert.equal(pair.app.closedWith.code, 4010);
  assert.equal(pair.agent.closedWith.code, 4010);
});

test("relay: app tutup normal agen tetap menunggu; agen tutup app ditutup 4009", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  const first = await pairUp(env, app, tok);
  first.app.close(1000, "selesai");
  const st = await call(env, "GET", "/v1/relay/status?machine=mi9-se", { token: app });
  assert.deepEqual({ agentOnline: st.body.agentOnline, appOnline: st.body.appOnline }, { agentOnline: true, appOnline: false });
  const again = await wsConnect(env, { role: "app", token: app });
  assert.equal(again.status, 101);
  first.agent.close(1000, "agen berhenti");
  assert.equal(again.client.closedWith.code, 4009);
  assert.equal((await wsConnect(env, { role: "app", token: app })).status, 503);
});

test("relay: cabut & ganti token memutus agen tersambung; token lama mati", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const other = await appToken(env, OTHER);
  const tok = await agentToken(env, app);
  const pair = await pairUp(env, app, tok);
  // Orang lain tidak bisa mencabut agen saya.
  const rv0 = await call(env, "POST", "/v1/relay/agents/revoke", { token: other, body: { machineId: "mi9-se" } });
  assert.equal(rv0.body.revoked, 0);
  const rv = await call(env, "POST", "/v1/relay/agents/revoke", { token: app, body: { machineId: "mi9-se" } });
  assert.equal(rv.body.revoked, 1);
  assert.equal(pair.agent.closedWith.code, 4001);
  assert.equal(pair.app.closedWith.code, 4009);
  assert.equal((await wsConnect(env, { role: "agent", token: tok })).status, 401);

  // Token baru menggantikan yang lama (satu token aktif per mesin).
  const tok2 = await agentToken(env, app);
  const pair2 = await pairUp(env, app, tok2);
  const tok3 = await agentToken(env, app);
  assert.equal(pair2.agent.closedWith.code, 4001);
  assert.equal((await wsConnect(env, { role: "agent", token: tok2 })).status, 401);
  assert.equal((await wsConnect(env, { role: "agent", token: tok3 })).status, 101);
});

test("relay: alarm idle 10 menit & sesi 2 jam menutup kedua sisi; batas byte sesi", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  const roomOf = () => env.RELAY.rooms.get(`${ME}|mi9-se`).room;
  const appMeta = () => [...roomOf().meta.values()].find((m) => m.role === "app");

  let pair = await pairUp(env, app, tok);
  assert.ok(env.RELAY.rooms.get(`${ME}|mi9-se`).ctx.storage.alarm > Date.now());
  appMeta().lastActivityAt = Date.now() - 11 * 60_000;
  await roomOf().alarm();
  assert.equal(pair.app.closedWith.code, 4005);
  assert.equal(pair.agent.closedWith.code, 4005);

  pair = await pairUp(env, app, tok);
  appMeta().connectedAt = Date.now() - 2 * 60 * 60_000 - 1000;
  appMeta().lastActivityAt = Date.now();
  await roomOf().alarm();
  assert.equal(pair.app.closedWith.code, 4004);
  assert.equal(pair.agent.closedWith.code, 4004);

  pair = await pairUp(env, app, tok);
  appMeta().bytes = RELAY_SESSION_MAX_BYTES - 10;
  await pair.agent.send(frame(1, 2, new Array(20).fill(1)));
  assert.equal(pair.app.closedWith.code, 4006);
  assert.equal(pair.agent.closedWith.code, 4006);
  assert.equal(pair.app.inbox.length, 0);
});

test("relay: attachment hibernasi & auto-response ping/pong terpasang", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  await pairUp(env, app, tok);
  const entry = env.RELAY.rooms.get(`${ME}|mi9-se`);
  assert.deepEqual(
    { request: entry.ctx.autoResponse.request, response: entry.ctx.autoResponse.response },
    { request: "ping", response: "pong" },
  );
  const attachments = entry.ctx.sockets.map((s) => s.attachment);
  assert.deepEqual(attachments.map((a) => a.role).sort(), ["agent", "app"]);
  for (const a of attachments) {
    assert.equal(a.owner, ME);
    assert.equal(a.machine, "mi9-se");
    assert.ok(a.connectedAt > 0);
  }
  // Bangun dari hibernasi: instance DO baru membaca attachment soket yang sama.
  const woken = new RelayRoom(entry.ctx, {});
  assert.ok(woken.byRole("agent"));
  assert.ok(woken.byRole("app"));
});

test("relay: rem berhenti menolak relay baru 429", async () => {
  const env = freshEnv();
  const app = await appToken(env);
  const tok = await agentToken(env, app);
  env.DB.raw.prepare("INSERT INTO usage_daily (day, requests, rows_read, rows_written, updated_at) VALUES (?, 0, 0, 95000, 'x') ON CONFLICT(day) DO UPDATE SET rows_written = 95000")
    .run(utcDay());
  __test.state.loadedAt = 0;
  __test.state.base = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  __test.state.pending = { requests: 0, rowsRead: 0, rowsWritten: 0 };
  const a = await wsConnect(env, { role: "agent", token: tok });
  assert.equal(a.status, 429);
  assert.equal(a.body.error, "brake");
  assert.equal(a.body.mode, "stop");
  assert.equal((await wsConnect(env, { role: "app", token: app })).status, 429);
  assert.equal((await call(env, "POST", "/v1/relay/agents", { token: app, body: { machineId: "mi9-se" } })).status, 429);
});

test("relay: schema, wrangler, dan paste memuat relay", () => {
  const d = new DatabaseSync(":memory:");
  d.exec(schema);
  const cols = d.prepare("PRAGMA table_info(relay_agents)").all().map((c) => c.name);
  assert.deepEqual(cols, ["token_hash", "owner_user", "machine_id", "label", "created_at", "revoked_at"]);
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /\[\[durable_objects\.bindings\]\]\s*\nname = "RELAY"\s*\nclass_name = "RelayRoom"/);
  assert.match(toml, /new_sqlite_classes = \["RelayRoom"\]/);
  const paste = readFileSync(new URL("../paste/worker.js", import.meta.url), "utf8");
  assert.match(paste, /class RelayRoom/);
  assert.match(paste, /\/v1\/relay\/ws/);
});
