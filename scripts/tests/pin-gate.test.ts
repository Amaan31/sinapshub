// Uji gerbang PIN Kendalikan: brankas terbuka tidak minta PIN lagi, prompt masked numerik,
// galat dibedakan (PIN salah vs catatan backend beda vs kunci ADB beda PIN).
// node --experimental-transform-types --test scripts/tests/pin-gate.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adbUnlockAction, adbUnlockErrorKind } from "../../src/sinaps/pinGateLogic.ts";

const pinGate = readFileSync(new URL("../../src/sinaps/pinGate.ts", import.meta.url), "utf8");
const hub = readFileSync(new URL("../../src/sinaps/hub.ts", import.meta.url), "utf8");
const store = readFileSync(new URL("../../src/sinaps/store.ts", import.meta.url), "utf8");

test("brankas sudah terbuka: kunci ADB dibuka pakai PIN sesi, tanpa prompt lagi", () => {
  assert.equal(adbUnlockAction({ locked: true, vaultUnlocked: true, hasPin: true }), "session");
});

test("kunci ADB sudah terbuka: tidak ada prompt apa pun", () => {
  assert.equal(adbUnlockAction({ locked: false, vaultUnlocked: false, hasPin: true }), "already");
  assert.equal(adbUnlockAction({ locked: false, vaultUnlocked: true, hasPin: true }), "already");
});

test("brankas terkunci: prompt PIN; belum ada PIN: arahkan buat PIN dulu", () => {
  assert.equal(adbUnlockAction({ locked: true, vaultUnlocked: false, hasPin: true }), "prompt");
  assert.equal(adbUnlockAction({ locked: true, vaultUnlocked: false, hasPin: false }), "no-pin");
});

test("galat dibedakan: PIN salah, backend belum terdaftar, kunci beda PIN, terkunci sementara", () => {
  assert.equal(adbUnlockErrorKind("MCPM_PIN_WRONG"), "wrong");
  assert.equal(adbUnlockErrorKind("MCPM_PIN_NOT_SET"), "not-set");
  assert.equal(adbUnlockErrorKind("ADB_KEY_PIN_MISMATCH"), "key-mismatch");
  assert.equal(adbUnlockErrorKind("MCPM_PIN_LOCKED"), "locked-out");
  assert.equal(adbUnlockErrorKind("ADB_KEY_INVALID"), "key-damaged");
  assert.equal(adbUnlockErrorKind("ADB_KEY_LOCKED"), "key-damaged");
  assert.equal(adbUnlockErrorKind("sesuatu yang lain"), "other");
});

test("prompt PIN bukan window.prompt plaintext: dialog masked keyboard angka", () => {
  assert.ok(!pinGate.includes("window.prompt("), "pinGate tidak boleh memanggil window.prompt");
  assert.match(pinGate, /type="password"/);
  assert.match(pinGate, /inputmode="numeric"/);
  assert.match(pinGate, /autocomplete="current-password"/);
  // askPin hub memakai dialog yang sama, bukan window.prompt untuk PIN.
  assert.match(hub, /promptPin\(/);
  assert.ok(!/window\.prompt\(`\$\{reason\}/.test(hub), "askPin tidak boleh window.prompt");
});

test("PIN sesi hanya tersedia saat brankas terbuka dan divergensi backend diperbaiki", () => {
  assert.match(store, /export function vaultSessionPin/);
  assert.match(pinGate, /vaultSessionPin\(\)/);
  assert.match(pinGate, /sinaps_mcpm_pin_repair/);
});
