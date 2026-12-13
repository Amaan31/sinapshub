// Uji pemetaan galat manusiawi Gelombang N (tanpa jaringan). Jalankan:
// node --experimental-transform-types --test scripts/tests/human-error.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNetworkErrorText, machineHintKind } from "../../src/sinaps/humanError.ts";
import { mergeCreatedRoom, type ServerRoom } from "../../src/sinaps/ruangServer.ts";

test("galat jaringan mentah dikenali", () => {
  assert.equal(isNetworkErrorText("Request failed: error sending request"), true);
  assert.equal(isNetworkErrorText("error sending request for url"), true);
  assert.equal(isNetworkErrorText("connection refused (os error 111)"), true);
  assert.equal(isNetworkErrorText("operation timed out"), true);
  assert.equal(isNetworkErrorText("failed to lookup address information"), true);
});

test("galat server/auth/RLS tidak ditelan sebagai jaringan", () => {
  assert.equal(isNetworkErrorText("new row violates row-level security policy"), false);
  assert.equal(isNetworkErrorText("HTTP 401: JWT expired"), false);
  assert.equal(isNetworkErrorText("permission denied for table rooms"), false);
  assert.equal(isNetworkErrorText("duplicate key value violates unique constraint"), false);
});

test("saran alamat mesin: tailnet tanpa port adalah kasus utama", () => {
  assert.equal(machineHintKind("100.88.202.60"), "tailnet-no-port");
  assert.equal(machineHintKind("http://100.88.202.60"), "tailnet-no-port");
  assert.equal(machineHintKind("http://100.88.202.60:8000"), "tailnet");
  assert.equal(machineHintKind("mi9se.tailnet.ts.net"), "tailnet-no-port");
  assert.equal(machineHintKind("https://mi9se.tailnet.ts.net:8443"), "tailnet");
  assert.equal(machineHintKind("192.168.1.10"), "no-port");
  assert.equal(machineHintKind("http://192.168.1.10:8080"), "general");
  assert.equal(machineHintKind("100.200.1.1"), "no-port"); // di luar 100.64.0.0/10
});

test("ruang baru digabung tanpa dobel dan tetap ada sesudah refresh kosong", () => {
  const room: ServerRoom = { id: "r-9", slug: "tesszz", name: "tesszz", kind: "division" };
  assert.deepEqual(mergeCreatedRoom([], room), [room]);
  assert.deepEqual(mergeCreatedRoom([room], room), [room]);
  const other: ServerRoom = { id: "r-1", slug: "a", name: "A", kind: "division" };
  assert.deepEqual(mergeCreatedRoom([other], room).map((r) => r.id), ["r-9", "r-1"]);
});
