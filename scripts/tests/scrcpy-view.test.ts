import { test } from "node:test";
import assert from "node:assert/strict";
import { containFraction, containFractionClamped, liveReasonKey, parseLiveEvent, shouldFallback, toBytes } from "../../src/sinaps/scrcpyView.ts";

test("toBytes menerima ArrayBuffer, Uint8Array, view lain, dan number[]", () => {
  const ab = new Uint8Array([1, 2, 3]).buffer;
  assert.deepEqual([...toBytes(ab)!], [1, 2, 3]);
  assert.deepEqual([...toBytes(new Uint8Array([4]))!], [4]);
  const dv = new DataView(new Uint8Array([9, 8, 7]).buffer, 1, 2);
  assert.deepEqual([...toBytes(dv)!], [8, 7]);
  assert.deepEqual([...toBytes([5, 6])!], [5, 6]);
  assert.equal(toBytes("x"), null);
  assert.equal(toBytes({ a: 1 }), null);
});

test("event sesi/codec/frame/selesai sama dengan sinaps_scrcpy.rs", () => {
  assert.deepEqual(parseLiveEvent(new Uint8Array([1, 0, 0, 0x02, 0x40, 0, 0, 0x04, 0xe0])), { type: "session", width: 576, height: 1248 });
  const codec = new Uint8Array([2, ...new TextEncoder().encode("avc1.640028")]);
  assert.deepEqual(parseLiveEvent(codec), { type: "codec", codec: "avc1.640028" });
  // pts 1000 (0x3e8), frame kunci, data 3 byte
  const f = parseLiveEvent(new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0x03, 0xe8, 0xaa, 0xbb, 0xcc]));
  assert.equal(f.type, "frame");
  if (f.type === "frame") {
    assert.equal(f.key, true);
    assert.equal(f.pts, 1000);
    assert.deepEqual([...f.data], [0xaa, 0xbb, 0xcc]);
  }
  // pts di atas 2^32
  const big = parseLiveEvent(new Uint8Array([3, 0, 0, 0, 0, 1, 0, 0, 0, 5]));
  assert.equal(big.type === "frame" && big.pts, 2 ** 32 + 5);
  assert.deepEqual(parseLiveEvent(new Uint8Array([15, ...new TextEncoder().encode("SCRCPY_STREAM_ENDED")])), { type: "end", reason: "SCRCPY_STREAM_ENDED" });
  assert.deepEqual(parseLiveEvent(new Uint8Array([1, 0])), { type: "unknown" });
  assert.deepEqual(parseLiveEvent(new Uint8Array([])), { type: "unknown" });
  assert.deepEqual(parseLiveEvent(new Uint8Array([99])), { type: "unknown" });
});

test("koordinat object-fit: contain dengan bilah kosong", () => {
  // kotak 1000x1000, video potret 500x1000 → gambar 500 lebar, mulai x=250
  const box = { left: 0, top: 0, width: 1000, height: 1000 };
  assert.deepEqual(containFraction(500, 500, box, 500, 1000), { x: 0.5, y: 0.5 });
  assert.deepEqual(containFraction(250, 0, box, 500, 1000), { x: 0, y: 0 });
  assert.equal(containFraction(100, 500, box, 500, 1000), null);
  assert.deepEqual(containFractionClamped(100, 1200, box, 500, 1000), { x: 0, y: 1 });
  // video lanskap di kotak potret, dengan offset kotak
  const box2 = { left: 10, top: 20, width: 400, height: 800 };
  const r = containFraction(410, 420, box2, 1248, 576)!;
  assert.ok(Math.abs(r.x - 1) < 1e-9);
  assert.ok(Math.abs(r.y - 0.5) < 1e-9);
  assert.equal(containFraction(210, 300, box2, 1248, 576), null);
  assert.equal(containFraction(0, 0, { left: 0, top: 0, width: 0, height: 10 }, 1, 1), null);
  assert.equal(containFraction(0, 0, box, 0, 10), null);
});

test("alasan berhenti: tutup layar sendiri tidak memicu mode gambar", () => {
  assert.equal(shouldFallback("SCRCPY_VIEW_CLOSED"), false);
  assert.equal(shouldFallback("LIVE_STOPPED"), false);
  assert.equal(shouldFallback("SCRCPY_SERVER_EXITED: boom"), true);
  assert.equal(shouldFallback("ADB_IO: reset"), true);
  assert.equal(liveReasonKey("SCRCPY_SERVER_EXITED: x"), "The live screen server on the device stopped.");
  assert.equal(liveReasonKey("ADB_IO: x"), null);
});

test("frameAction: antrean dekoder penuh membuang frame basi, frame kunci me-reset", async () => {
  const { frameAction, DECODE_QUEUE_MAX } = await import("../../src/sinaps/scrcpyView.ts");
  assert.equal(frameAction(0, false, false), "decode");
  assert.equal(frameAction(DECODE_QUEUE_MAX, false, false), "decode");
  assert.equal(frameAction(DECODE_QUEUE_MAX + 1, false, false), "drop-wait-key");
  assert.equal(frameAction(DECODE_QUEUE_MAX + 1, true, false), "reset-decode");
  assert.equal(frameAction(0, false, true), "drop-wait-key");
  assert.equal(frameAction(0, true, true), "decode");
});

test("watchdog live: frame berhenti >4 dtk = basi, sambung ulang otomatis", async () => {
  const { liveStale, shouldAutoReconnect, LIVE_STALE_MS } = await import("../../src/sinaps/scrcpyView.ts");
  assert.equal(LIVE_STALE_MS, 4000);
  assert.equal(liveStale(1000, 1000 + LIVE_STALE_MS), false);
  assert.equal(liveStale(1000, 1000 + LIVE_STALE_MS + 1), true);
  assert.equal(liveStale(0, 999999), false); // belum ada frame pertama: bukan basi, masih mulai
  const base = { visible: true, alive: true, connected: true, liveEnded: false, lastFrameAt: 1000, now: 2000, reconnecting: false };
  assert.equal(shouldAutoReconnect(base), false);
  assert.equal(shouldAutoReconnect({ ...base, now: 1000 + LIVE_STALE_MS + 1 }), true);
  assert.equal(shouldAutoReconnect({ ...base, connected: false }), true);
  assert.equal(shouldAutoReconnect({ ...base, liveEnded: true }), true);
  assert.equal(shouldAutoReconnect({ ...base, visible: false, connected: false }), false);
  assert.equal(shouldAutoReconnect({ ...base, alive: false, connected: false }), false);
  assert.equal(shouldAutoReconnect({ ...base, reconnecting: true, connected: false }), false);
});
