import { test } from "node:test";
import assert from "node:assert/strict";
import { cookieGuardHtml, guardDue, nextGuardDueS, sessionCardHtml } from "../../src/sinaps/sessionStatus.ts";

const tr = (k: string) => k;
const fmt = (ms: number | null | undefined) => (ms ? `T${ms}` : "-");
const H = 3600, D = 24 * H;

test("jadwal tanpa metadata: interval aman 6 jam sesudah perpanjangan terakhir", () => {
  assert.equal(nextGuardDueS({ keepalive: true }, 1000), 1000);
  assert.equal(nextGuardDueS({ keepalive: true, lastKeepaliveS: 1000 }, 1000), 1000 + 6 * H);
  assert.equal(guardDue({ keepalive: true, lastKeepaliveS: 1000 }, 1000 + 6 * H), true);
  assert.equal(guardDue({ keepalive: false, lastKeepaliveS: 0 }, 99999999), false);
});

test("jadwal metadata: cookie pendek 48j sebelum sisa 36j, utama 30h sisa <15h, perpanjangan 90h sisa <30h", () => {
  const now = 1_000_000;
  // cookie pendek kedaluwarsa 40 jam lagi -> perpanjang saat sisa 36 jam = 4 jam lagi
  assert.equal(nextGuardDueS({ keepalive: true, lastKeepaliveS: now, shortExpiresS: now + 40 * H }, now), now + 4 * H);
  // sudah sisa 30 jam -> sekarang
  assert.equal(nextGuardDueS({ keepalive: true, lastKeepaliveS: now, shortExpiresS: now + 30 * H }, now), now);
  // utama 20 hari lagi -> saat sisa 15 hari = 5 hari lagi (bila tidak ada cookie pendek)
  assert.equal(nextGuardDueS({ keepalive: true, lastKeepaliveS: now, mainExpiresS: now + 20 * D }, now), now + 5 * D);
  // perpanjangan 40 hari lagi -> saat sisa 30 hari = 10 hari lagi
  assert.equal(nextGuardDueS({ keepalive: true, lastKeepaliveS: now, extensionExpiresS: now + 40 * D }, now), now + 10 * D);
});

test("kartu menampilkan berikutnya, gagal+sebab, batas Android jujur; tanpa nilai cookie", () => {
  const h = sessionCardHtml("muse", "muse:x", {
    keepalive: true, lastKeepaliveS: 5, nextDueS: 9,
    last: { state: "loggedOut", checkedAtMs: 7000, detail: "HTTP 401" },
  }, false, fmt, tr);
  assert.match(h, /Next renewal/);
  assert.match(h, /T9000/);
  assert.match(h, /Last failure/);
  assert.match(h, /Signed out/);
  assert.match(h, /only while the account is open|background/);
  assert.doesNotMatch(h, /cookie=/i);
});

test("sakelar global penjaga cookie", () => {
  const on = cookieGuardHtml(true, tr);
  assert.match(on, /data-cookie-guard-global/);
  assert.match(on, /checked/);
  assert.match(on, /Cookie guard/);
  const off = cookieGuardHtml(false, tr);
  assert.doesNotMatch(off, /checked/);
});
