import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionCardHtml, sessionDot, sessionKey, sessionStateText, vmStateText } from "../../src/sinaps/sessionStatus.ts";

const tr = (k: string) => k;
const fmt = (ms: number | null | undefined) => (ms ? `T${ms}` : "-");

test("kunci sama dengan Rust account_ref", () => {
  assert.equal(sessionKey("muse", "u:1"), "muse:u:1");
});

test("teks status dan VM", () => {
  assert.equal(sessionStateText(null, tr), "Not checked yet");
  assert.equal(sessionStateText({ state: "loggedOut", checkedAtMs: 1 }, tr), "Signed out");
  assert.equal(sessionStateText({ state: "error", checkedAtMs: 1, detail: "HTTP 502" }, tr), "Check failed: HTTP 502");
  assert.equal(sessionStateText({ state: "error", checkedAtMs: 1, detail: "SESSION_CHECK_TIMEOUT" }, tr), "Check failed: the page did not answer in time");
  assert.equal(vmStateText({ state: "ok", checkedAtMs: 1, vmState: "RUNNING", woke: true }, tr), "Awake (woken by this check)");
  assert.equal(vmStateText({ state: "ok", checkedAtMs: 1, vmState: "STOPPED", detail: "VM_NOT_RUNNING_YET" }, tr), "Asleep (not awake yet, try again)");
  assert.equal(vmStateText({ state: "loggedOut", checkedAtMs: 1 }, tr), "-");
  assert.equal(sessionDot({ state: "notOpen", checkedAtMs: 1 }), "off");
  assert.equal(sessionDot({ state: "denied", checkedAtMs: 1 }), "bad");
});

test("kartu hanya untuk Muse, tombol + sakelar keepalive", () => {
  assert.equal(sessionCardHtml("hark", "hark:x", undefined, false, fmt, tr), "");
  const h = sessionCardHtml("muse", "muse:a\"b", { keepalive: false, lastKeepaliveS: 5, last: { state: "ok", checkedAtMs: 7000, vmState: "RUNNING" } }, false, fmt, tr);
  assert.match(h, /data-act="session-check" data-key="muse:a&quot;b"/);
  assert.match(h, /data-act="session-wake"/);
  assert.match(h, /data-session-keepalive="muse:a&quot;b" \/>/); // tidak checked
  assert.match(h, /T7000/);
  assert.match(h, /T5000/);
  const busy = sessionCardHtml("muse", "muse:x", undefined, true, fmt, tr);
  assert.match(busy, /disabled/);
  assert.match(busy, /data-session-keepalive="muse:x" checked/); // bawaan nyala
});
