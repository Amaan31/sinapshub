// Sinaps Hub Gelombang L: bagian murni layar live (scrcpy) — tanpa DOM/Tauri supaya bisa diuji di Node.
// Pesan biner dari Rust (sinaps_scrcpy.rs): byte 0 = jenis.
//   1 sesi:  lebar u32 BE, tinggi u32 BE
//   2 codec: string WebCodecs ("avc1.PPCCLL")
//   3 frame: kunci u8, pts u64 BE, data H.264 Annex B (frame kunci sudah membawa SPS/PPS)
//  15 selesai: kode alasan (teks)

export type LiveEvent =
  | { type: "session"; width: number; height: number }
  | { type: "codec"; codec: string }
  | { type: "frame"; key: boolean; pts: number; data: Uint8Array }
  | { type: "end"; reason: string }
  | { type: "unknown" };

/** Tauri Channel mengirim body Raw sebagai ArrayBuffer; versi lain bisa Uint8Array atau number[]. */
export function toBytes(msg: unknown): Uint8Array | null {
  if (msg instanceof Uint8Array) return msg;
  if (msg instanceof ArrayBuffer) return new Uint8Array(msg);
  if (ArrayBuffer.isView(msg)) return new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
  if (Array.isArray(msg) && msg.every((n) => typeof n === "number")) return Uint8Array.from(msg as number[]);
  return null;
}

const dec = new TextDecoder();

export function parseLiveEvent(b: Uint8Array): LiveEvent {
  if (b.length === 0) return { type: "unknown" };
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  switch (b[0]) {
    case 1:
      if (b.length < 9) return { type: "unknown" };
      return { type: "session", width: v.getUint32(1), height: v.getUint32(5) };
    case 2:
      return { type: "codec", codec: dec.decode(b.subarray(1)) };
    case 3: {
      if (b.length < 10) return { type: "unknown" };
      const hi = v.getUint32(2);
      const lo = v.getUint32(6);
      return { type: "frame", key: b[1] === 1, pts: hi * 2 ** 32 + lo, data: b.subarray(10) };
    }
    case 15:
      return { type: "end", reason: dec.decode(b.subarray(1)) };
    default:
      return { type: "unknown" };
  }
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Posisi pointer → pecahan 0..1 dari gambar video yang tampil di dalam elemen dengan
 * `object-fit: contain` (ada bilah kosong di sisi bila rasio berbeda). Di luar gambar → null.
 */
export function containFraction(clientX: number, clientY: number, box: Rect, videoW: number, videoH: number): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0 || videoW <= 0 || videoH <= 0) return null;
  const scale = Math.min(box.width / videoW, box.height / videoH);
  const w = videoW * scale;
  const h = videoH * scale;
  const left = box.left + (box.width - w) / 2;
  const top = box.top + (box.height - h) / 2;
  const fx = (clientX - left) / w;
  const fy = (clientY - top) / h;
  if (fx < 0 || fy < 0 || fx > 1 || fy > 1) return null;
  return { x: fx, y: fy };
}

/** Sama seperti containFraction tapi dijepit ke tepi (dipakai untuk move/up yang keluar gambar). */
export function containFractionClamped(clientX: number, clientY: number, box: Rect, videoW: number, videoH: number): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0 || videoW <= 0 || videoH <= 0) return null;
  const scale = Math.min(box.width / videoW, box.height / videoH);
  const w = videoW * scale;
  const h = videoH * scale;
  const left = box.left + (box.width - w) / 2;
  const top = box.top + (box.height - h) / 2;
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  return { x: clamp((clientX - left) / w), y: clamp((clientY - top) / h) };
}

/**
 * Batas antrean VideoDecoder (frame yang sudah dikirim tapi belum selesai didekode).
 * Lewat batas ini frame delta dibuang dan kita menunggu frame kunci berikutnya
 * (drop-to-latest): menampilkan frame basi berurutan hanya menambah delay kendali.
 * Frame kunci yang datang saat antrean penuh me-reset dekoder supaya antrean basi
 * ikut terbuang, bukan didekode dulu. Server diminta i-frame-interval=2 detik
 * (sinaps_scrcpy.rs) jadi pemulihan sesudah buang paling lama ~2 detik.
 */
export const DECODE_QUEUE_MAX = 3;

export type FrameAction = "decode" | "drop-wait-key" | "reset-decode";

export function frameAction(decodeQueueSize: number, key: boolean, waitingKey: boolean): FrameAction {
  if (waitingKey && !key) return "drop-wait-key";
  if (decodeQueueSize > DECODE_QUEUE_MAX) return key ? "reset-decode" : "drop-wait-key";
  return "decode";
}

/**
 * Watchdog layar live: frame terakhir lebih tua dari ini = gambar diam/putus diam-diam
 * (app ditinggal sebentar lalu proses dibekukan Android, WSS mati tanpa galat, dekoder
 * menunggu frame kunci yang tidak datang). Layar harus menyambung ulang sendiri,
 * bukan menampilkan frame basi selamanya (laporan Amaan 20 Des 2026).
 */
export const LIVE_STALE_MS = 4000;

export function liveStale(lastFrameAt: number, now: number): boolean {
  return lastFrameAt > 0 && now - lastFrameAt > LIVE_STALE_MS;
}

export interface AutoReconnectState {
  visible: boolean;
  alive: boolean;
  connected: boolean;
  liveEnded: boolean;
  lastFrameAt: number;
  now: number;
  reconnecting: boolean;
}

/** Kembali ke app / watchdog: sambung ulang otomatis bila sesi mati atau gambar basi. */
export function shouldAutoReconnect(s: AutoReconnectState): boolean {
  if (!s.visible || !s.alive || s.reconnecting) return false;
  return !s.connected || s.liveEnded || liveStale(s.lastFrameAt, s.now);
}

/** Alasan berhenti yang berarti layar live tidak bisa dipakai → turun ke mode gambar berkala. */
export function shouldFallback(reason: string): boolean {
  const code = reason.split(":")[0].trim();
  return code !== "SCRCPY_VIEW_CLOSED" && code !== "LIVE_STOPPED";
}

/** Pesan id/en untuk kode `SCRCPY_*`; kode lain diteruskan ke penerjemah galat adb. */
export function liveReasonKey(reason: string): string | null {
  const code = reason.split(":")[0].trim();
  switch (code) {
    case "SCRCPY_SERVER_EXITED":
      return "The live screen server on the device stopped.";
    case "SCRCPY_SERVER_TIMEOUT":
      return "The live screen server on the device did not start in time.";
    case "SCRCPY_PUSH_FAILED":
      return "Could not copy the live screen server to the device.";
    case "SCRCPY_VIDEO_DISABLED":
      return "The device could not capture its screen for live view.";
    case "SCRCPY_BAD_CODEC":
    case "SCRCPY_BAD_STREAM":
      return "The device sent a video stream this app cannot read.";
    case "SCRCPY_STREAM_ENDED":
      return "The live screen stream ended.";
    case "SCRCPY_NOT_RUNNING":
      return "The live screen is not running.";
    case "SCRCPY_NO_FRAME":
      return "Wait for the first picture before touching the screen.";
    case "LIVE_DECODER":
      return "This app's web view cannot decode the live video.";
    default:
      return null;
  }
}
