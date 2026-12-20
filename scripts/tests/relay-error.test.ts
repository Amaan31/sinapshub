// Uji pemetaan galat relay Gelombang O (tanpa jaringan). Jalankan:
// node --experimental-transform-types --test scripts/tests/relay-error.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isRelayAddress, relayAddress, relayErrorKind, relaySetupProblem, validRelayId } from "../../src/sinaps/relay.ts";

test("id mesin relay sah/tidak sah (sama dengan validasi Rust)", () => {
  assert.equal(validRelayId("my-server"), true);
  assert.equal(validRelayId("mi-9se"), true);
  assert.equal(validRelayId("mi-9.se_1"), false);
  assert.equal(validRelayId(""), false);
  assert.equal(validRelayId("a b"), false);
  assert.equal(validRelayId("a/b"), false);
  assert.equal(validRelayId("a:b"), false);
  assert.equal(validRelayId("x".repeat(33)), false);
});

test("alamat relay:<id>", () => {
  assert.equal(relayAddress("my-server"), "relay:mi9se");
  assert.equal(isRelayAddress("relay:mi9se"), true);
  assert.equal(isRelayAddress("relay:"), false);
  assert.equal(isRelayAddress("100.64.0.5:5555"), false);
});

test("kode galat relay dari Rust terpetakan, termasuk yang terbungkus ADB_IO", () => {
  assert.equal(relayErrorKind("RELAY_AGENT_OFFLINE"), "offline");
  assert.equal(relayErrorKind("RELAY_UNAUTHORIZED"), "unauthorized");
  assert.equal(relayErrorKind("RELAY_BUSY"), "busy");
  assert.equal(relayErrorKind("RELAY_QUOTA"), "quota");
  assert.equal(relayErrorKind("RELAY_NOT_CONFIGURED: token"), "not-configured");
  assert.equal(relayErrorKind("RELAY_TLS_UNSUPPORTED"), "tls-unsupported");
  assert.equal(relayErrorKind("RELAY_CLOSED: HTTP 500"), "closed");
  assert.equal(relayErrorKind("ADB_IO: RELAY_CLOSED"), "closed");
  assert.equal(relayErrorKind(new Error("RELAY_AGENT_OFFLINE")), "offline");
  assert.equal(relayErrorKind("ADB_CONNECT_FAILED: refused"), null);
  assert.equal(relayErrorKind("ADB_TIMEOUT"), null);
});

test("kelengkapan pengaturan relay sebelum menyambung", () => {
  assert.equal(relaySetupProblem(null, true, "tok"), "no-worker");
  assert.equal(relaySetupProblem("https://x.workers.dev", false, null), "vault-locked");
  assert.equal(relaySetupProblem("https://x.workers.dev", true, null), "no-token");
  assert.equal(relaySetupProblem("https://x.workers.dev", true, "tok"), null);
});
