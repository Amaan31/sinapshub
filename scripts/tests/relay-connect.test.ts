// Uji Gelombang W: Kendalikan relay tidak boleh menggantung tanpa timeout/status tahap.
// Jalankan: node --experimental-transform-types --test scripts/tests/relay-connect.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseRelayPreflight,
  relayErrorDetail,
  validRelayId,
  withHardTimeout,
} from "../../src/sinaps/relay.ts";

test("id mesin sama persis dengan validasi Worker ^[a-z0-9][a-z0-9-]{0,31}$", () => {
  assert.equal(validRelayId("mi9se"), true);
  assert.equal(validRelayId("mi-9se"), true);
  assert.equal(validRelayId("Mi9se"), false);
  assert.equal(validRelayId("mi_9se"), false);
  assert.equal(validRelayId("mi.9se"), false);
  assert.equal(validRelayId("-mi9se"), false);
  assert.equal(validRelayId("x".repeat(32)), true);
  assert.equal(validRelayId("x".repeat(33)), false);
});

test("preflight status relay: token diterima + agen online", () => {
  const r = parseRelayPreflight(200, JSON.stringify({ ok: true, machine: "mi9se", agentOnline: true, appOnline: false }));
  assert.equal(r.state, "online");
  assert.equal(r.httpStatus, 200);
});

test("preflight: agen offline / sesi app sendiri / token ditolak / galat Worker apa adanya", () => {
  assert.equal(parseRelayPreflight(200, JSON.stringify({ ok: true, agentOnline: false, appOnline: false })).state, "agent-offline");
  // appOnline bukan busy: WSS dipertahankan Rust untuk dipakai ulang (sering sesi
  // sendiri) dan Worker mengambil alih sesi app lama pemilik yang sama.
  assert.equal(parseRelayPreflight(200, JSON.stringify({ ok: true, agentOnline: true, appOnline: true })).state, "online");
  const unauth = parseRelayPreflight(401, JSON.stringify({ ok: false, error: "unauthorized", message: "Token perangkat tidak ada atau sudah dicabut." }));
  assert.equal(unauth.state, "unauthorized");
  assert.equal(unauth.errorCode, "unauthorized");
  const other = parseRelayPreflight(503, JSON.stringify({ ok: false, error: "not_configured", message: "Binding RELAY belum dipasang." }));
  assert.equal(other.state, "error");
  assert.equal(other.errorCode, "not_configured");
  assert.equal(parseRelayPreflight(502, "bukan json").state, "error");
});

test("detail galat relay dipertahankan untuk ditampilkan (kode + HTTP + sebab Worker)", () => {
  assert.equal(relayErrorDetail("RELAY_UNAUTHORIZED: HTTP 401 unauthorized"), "RELAY_UNAUTHORIZED: HTTP 401 unauthorized");
  assert.equal(relayErrorDetail("ADB_IO: RELAY_CLOSED: agent_disconnected"), "RELAY_CLOSED: agent_disconnected");
  assert.equal(relayErrorDetail("ADB_TIMEOUT"), null);
});

test("timeout keras benar-benar mengakhiri promise yang menggantung", async () => {
  const never = new Promise<string>(() => undefined);
  await assert.rejects(withHardTimeout(never, 30, () => new Error("RELAY_CONNECT_TIMEOUT")), /RELAY_CONNECT_TIMEOUT/);
  assert.equal(await withHardTimeout(Promise.resolve("ok"), 1000, () => new Error("x")), "ok");
});
