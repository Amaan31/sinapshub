// Sinaps Hub: layar "Kendalikan" untuk perangkat Android lewat adb TCP/TLS (perintah Rust sinaps_adb_*).
// Gelombang L: layar live = scrcpy-server resmi (sinaps_adb_scrcpy_*), video H.264 didekode WebCodecs ke
// <canvas>; sentuh (turun/geser/angkat), tombol, dan teks Unicode dikirim sebagai pesan kontrol scrcpy.
// Bila WebView tidak punya VideoDecoder atau server live gagal, turun ke mode lama: screencap PNG
// berulang + `input` (koordinat pecahan 0..1, Rust menskalakan ke piksel perangkat).
// Selama layar terbuka, layar memegang kunci sementara mesin (sinaps_leases_*, kind "control") supaya
// agen tidak memakai perangkat yang sama; dilepas saat layar ditutup.
// Overlay ini elemen sendiri di <body> supaya frame baru tidak memicu render ulang seluruh hub.
import { Channel, invoke } from "@tauri-apps/api/core";
import { escapeHtml, t, tHtml } from "../i18n";
import { adbVaultErrorText, ensureAdbUnlocked } from "./pinGate";
import { containFraction, containFractionClamped, frameAction, liveReasonKey, parseLiveEvent, shouldAutoReconnect, shouldFallback, toBytes } from "./scrcpyView";
import {
  parseRelayPreflight,
  relayErrorDetail,
  relayErrorKind,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_PREFLIGHT_TIMEOUT_MS,
  withHardTimeout,
  type RelayTarget,
} from "./relay";

interface ConnectInfo {
  address: string;
  banner: string;
  width: number | null;
  height: number | null;
  /** true bila sambungan memakai TLS (port Wireless debugging yang sudah dipasangkan). */
  tls?: boolean;
  /** true bila sambungan lewat relay Cloudflare (alamat relay:<id>). */
  relay?: boolean;
}

interface PairResult {
  guid: string;
  fingerprint: string;
}

interface Frame {
  pngBase64: string;
  width: number;
  height: number;
}

type InputAction =
  | { kind: "tap"; x: number; y: number }
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: "back" | "home" | "recents" | "enter" | "delete" };

const FRAME_GAP_MS = 400;
const HEARTBEAT_MS = 30_000;

type AcquireResult =
  | { status: "granted"; leaseId?: string; lease_id?: string }
  | { status: "busy"; holderLabel?: string; holder_label?: string; task?: string };

interface Live {
  id: number | null;
  decoder: VideoDecoder | null;
  codec: string;
  ctx: CanvasRenderingContext2D | null;
  width: number;
  height: number;
  waitingKey: boolean;
  ended: boolean;
  touching: boolean;
  /** Waktu frame terakhir diterima (watchdog gambar diam). */
  lastFrameAt: number;
  pendingMove: { x: number; y: number } | null;
  chain: Promise<unknown>;
}

let session: {
  address: string;
  /** Gelombang O: konfigurasi relay (alamat relay:<id>); null = adb langsung lewat Tailscale/LAN. */
  relay: RelayTarget | null;
  name: string;
  el: HTMLElement;
  alive: boolean;
  connected: boolean;
  wake: (() => void) | null;
  down: { x: number; y: number; at: number } | null;
  machineRef: string | null;
  holderId: string;
  leaseId: string | null;
  heartbeat: number | null;
  live: Live | null;
  snapshots: boolean;
  connecting: boolean;
  lastReconnectAt: number;
  watchdog: number | null;
} | null = null;

/** Pesan jujur en/id untuk kode galat dari Rust (`ADB_...`). */
export function adbErrorText(e: unknown, address = ""): string {
  const raw = e instanceof Error ? e.message : String(e);
  const code = raw.split(":")[0].trim();
  const detail = raw.slice(code.length + 1).trim();
  // Gelombang O: galat relay (kode bisa terbungkus "ADB_IO: RELAY_...").
  // Gelombang W: detail kode/HTTP/sebab Worker ditampilkan apa adanya, tidak dibuang.
  const relayDetail = relayErrorDetail(raw);
  const withDetail = (text: string): string => (relayDetail ? `${text} (${relayDetail})` : text);
  switch (relayErrorKind(raw)) {
    case "offline":
      return withDetail(t("The relay agent is offline. The Mi 9 SE or its container may be off, or the relay agent is not running yet. Start it there, then press Reconnect."));
    case "unauthorized":
      return withDetail(t("The relay rejected the device token. Check that the Cloudflare device token saved in the vault matches the Worker (Office > Server & safeguards)."));
    case "busy":
      return withDetail(t("Another control session is already using this relay. Close it first, then press Reconnect."));
    case "quota":
      return withDetail(t("The relay rate limit or quota was hit. Wait a while, then try again."));
    case "not-configured":
      return withDetail(t("Relay is not set up yet: the Cloudflare Worker URL or the device token is missing (Office > Server & safeguards)."));
    case "tls-unsupported":
      return withDetail(t("The device asked for TLS (Wireless debugging port), which relay does not support. Relay connects to plain adb over TCP, so enable adb tcpip (usually port 5555) on the device."));
    case "closed":
      return withDetail(t("The relay connection closed. Press Reconnect."));
    case null:
      break;
  }
  if (code === "RELAY_CONNECT_TIMEOUT") {
    return t("Connecting through the relay timed out after {0} seconds and was stopped. Press Reconnect. ({1})", Math.round(RELAY_CONNECT_TIMEOUT_MS / 1000), raw);
  }
  if (code === "RELAY_PREFLIGHT_TIMEOUT" || code === "RELAY_PREFLIGHT_FAILED") {
    return t("The relay check before connecting failed, so the control screen was not opened. ({0})", raw);
  }
  switch (code) {
    case "ADB_BAD_ADDRESS":
      return t("The ADB address is not valid. Use IP:port or name:port, for example 100.x.y.z:5555.");
    case "ADB_CONNECT_TIMEOUT":
    case "ADB_CONNECT_FAILED":
      return t(
        "Cannot reach {0}. Check that Tailscale is on, the device is awake, adb over TCP is enabled, and the device accepts connections from this device's address.",
        address
      );
    case "ADB_TLS_REQUIRED":
    case "ADB_TLS_UNAUTHORIZED":
    case "ADB_TLS_HANDSHAKE_FAILED":
      return t(
        "This is a Wireless debugging port and the device did not accept this app's key over TLS. The app is probably not paired with this device yet: use \"Pair with code\" below, then press Reconnect."
      );
    case "ADB_TLS_TIMEOUT":
      return t("The secure (TLS) handshake with the device took too long. Check the network, then try again.");
    case "ADB_TLS_CONFIG":
    case "ADB_TLS_EXPORT":
    case "ADB_CERT":
    case "ADB_PAIR_CRYPTO":
      return t("Internal error while preparing the secure connection: {0}", raw);
    case "ADB_PAIR_NEED_PORT":
      return t("Enter the pairing address with its port, exactly as shown under \"Pair device with pairing code\" (for example 192.168.1.5:37123). The pairing port is different from the connect port and changes every time.");
    case "ADB_PAIR_BAD_CODE":
      return t("The pairing code must be the 6 digits shown on the device.");
    case "ADB_PAIR_WRONG_CODE":
      return t("Pairing failed: the code does not match. Check the 6 digits on the device (a new code appears every time the dialog is opened) and try again.");
    case "ADB_PAIR_CLOSED":
      return t("The device closed the pairing connection. The pairing dialog may have been closed or expired; open \"Pair device with pairing code\" again and use the new address and code.");
    case "ADB_PAIR_TIMEOUT":
      return t("The device did not answer the pairing in time. Keep the pairing dialog open on the device and try again.");
    case "ADB_PAIR_PROTOCOL":
    case "ADB_PAIR_BAD_MSG":
    case "ADB_PAIR_IO":
      return t("Pairing failed because the device answered in an unexpected way ({0}). Make sure the address is the pairing address, not the connect address.", raw);
    case "ADB_AUTH_TIMEOUT":
      return t("The device did not allow this app in time. Tap Allow on \"Allow USB debugging?\" on the device, then press Reconnect.");
    case "ADB_AUTH_REJECTED":
      return t("The device rejected this app's ADB key.");
    case "ADB_NOT_CONNECTED":
      return t("Not connected. Press Reconnect.");
    case "ADB_SERVICE_REFUSED":
      return t("The device refused the command.");
    case "ADB_SCREENCAP_FAILED":
      return t("The device did not return a screenshot (the screen may be off or protected).");
    case "ADB_TEXT_ASCII_ONLY":
      return t("Only plain letters, numbers and symbols (ASCII) can be typed while showing snapshots. The live screen can type any text.");
    case "ADB_TEXT_INVALID":
      return t("Text must be 1 to 500 characters.");
    case "ADB_OUTPUT_TOO_LARGE":
      return t("The device sent too much data.");
    case "ADB_KEY_LOCKED":
      return t("The ADB key cannot be decrypted (the app's secret key file is missing or changed). Reset the ADB key in Devices.");
    case "ADB_KEY_PIN_REQUIRED":
      return t("The ADB key is locked in the PIN vault. Unlock it with your PIN first.");
    case "ADB_KEY_PIN_MISMATCH":
    case "ADB_KEY_MIGRATE":
    case "ADB_KEY_REWRAP":
      return adbVaultErrorText(raw);
    case "ADB_KEY_INVALID":
      return t("The saved ADB key is damaged. Reset the ADB key in Devices.");
    case "ADB_TIMEOUT":
    case "ADB_IO":
    case "ADB_BAD_PACKET":
      // Detail kode apa adanya ikut ditampilkan: pesan umum saja menyembunyikan sebab
      // (mis. ADB_BAD_PACKET: checksum, 18 Des 2026) dan membuat debug buta.
      return `${t("The connection to the device was lost. Press Reconnect.")} (${raw})`;
    case "ADB_INPUT_FAILED":
      return t("The device could not run the input command: {0}", detail);
    case "ADB_SIZE_UNKNOWN":
      return t("Screen size is not known yet; wait for the first picture.");
    default:
      return t("ADB error: {0}", raw);
  }
}

function q<T extends HTMLElement>(sel: string): T | null {
  return session?.el.querySelector<T>(sel) ?? null;
}

function setStatus(text: string, bad = false): void {
  const s = q<HTMLElement>(".sx-adb-status");
  if (!s) return;
  s.textContent = text;
  s.classList.toggle("sx-bad", bad);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    if (session) {
      session.wake = () => {
        window.clearTimeout(timer);
        resolve();
      };
    }
  });
}

async function frameLoop(s: NonNullable<typeof session>, note = ""): Promise<void> {
  if (s.snapshots) return;
  s.snapshots = true;
  const canvas = q<HTMLCanvasElement>(".sx-adb-canvas");
  if (canvas) canvas.hidden = true;
  while (s.alive && s.connected) {
    try {
      const f = await invoke<Frame>("sinaps_adb_screencap", { address: s.address });
      if (!s.alive) return;
      const img = q<HTMLImageElement>(".sx-adb-img");
      if (img) {
        img.src = `data:image/png;base64,${f.pngBase64}`;
        img.hidden = false;
      }
      setStatus(note ? `${t("Connected · snapshots · {0}", `${f.width}×${f.height}`)} — ${note}` : t("Connected · {0}", `${f.width}×${f.height}`));
    } catch (e) {
      if (!s.alive) return;
      s.connected = false;
      s.snapshots = false;
      setStatus(adbErrorText(e, s.address), true);
      showReconnect(true);
      return;
    }
    await sleep(FRAME_GAP_MS);
  }
  s.snapshots = false;
}

function showReconnect(on: boolean): void {
  const b = q<HTMLButtonElement>("[data-adb=reconnect]");
  if (b) b.hidden = !on;
}

/**
 * Gelombang W: cek relay dulu memakai token brankas (HTTPS, timeout keras) sebelum
 * layar hitam: token ditolak / agen offline gagal jelas di sini
 * dengan kode HTTP + sebab Worker, bukan menggantung di "Menyambung…".
 * Sesi app lama tidak menghalangi: Worker mengambil alihnya (pemilik sama).
 */
async function relayPreflight(s: NonNullable<typeof session>): Promise<boolean> {
  if (!s.relay) return true;
  const machine = s.address.slice("relay:".length);
  setStatus(t("Checking the relay for {0} (device token and agent)…", s.address));
  try {
    const res = await withHardTimeout(
      invoke<{ status: number; body: string }>("sinaps_http_request", {
        request: {
          method: "GET",
          url: `${s.relay.workerUrl.replace(/\/+$/, "")}/v1/relay/status?machine=${encodeURIComponent(machine)}`,
          headers: { authorization: `Bearer ${s.relay.token}` },
        },
      }),
      RELAY_PREFLIGHT_TIMEOUT_MS,
      () => new Error("RELAY_PREFLIGHT_TIMEOUT")
    );
    const pre = parseRelayPreflight(res.status, res.body);
    if (pre.state === "online") return true;
    const detail = `HTTP ${pre.httpStatus}${pre.errorCode ? ` ${pre.errorCode}` : ""}${pre.message ? `: ${pre.message}` : ""}`;
    if (pre.state === "unauthorized") setStatus(adbErrorText(`RELAY_UNAUTHORIZED: ${detail}`), true);
    else if (pre.state === "agent-offline") setStatus(adbErrorText(`RELAY_AGENT_OFFLINE: ${detail}`), true);
    else setStatus(adbErrorText(`RELAY_PREFLIGHT_FAILED: ${detail}`), true);
    showReconnect(true);
    return false;
  } catch (e) {
    if (!s.alive) return false;
    const raw = e instanceof Error ? e.message : String(e);
    setStatus(adbErrorText(raw.startsWith("RELAY_") ? raw : `RELAY_PREFLIGHT_FAILED: ${raw}`), true);
    showReconnect(true);
    return false;
  }
}

async function connect(): Promise<void> {
  const s = session;
  if (!s || s.connecting) return;
  s.connecting = true;
  s.lastReconnectAt = Date.now();
  try {
    await connectInner(s);
  } finally {
    s.connecting = false;
  }
}

async function connectInner(s: NonNullable<typeof session>): Promise<void> {
  showReconnect(false);
  if (!(await ensureAdbUnlocked(t("Controlling a device"), (m) => setStatus(m, true)))) {
    showReconnect(true);
    return;
  }
  if (s.relay && !(await relayPreflight(s))) return;
  if (!s.alive) return;
  // Status tahap dengan detik berjalan: pengguna tahu tahap ini hidup dan berapa lama,
  // dan timeout keras di bawah memastikan tahap ini selalu berakhir (Gelombang W).
  const stageText = s.relay
    ? t("Connecting through the Cloudflare relay to {0}… If the device asks \"Allow USB debugging?\", tap Allow on the device.", s.address)
    : t("Connecting to {0}… If the device asks \"Allow USB debugging?\", tap Allow.", s.address);
  const startedAt = Date.now();
  setStatus(stageText);
  const ticker = window.setInterval(() => {
    if (s.alive && session === s) setStatus(`${stageText} (${Math.floor((Date.now() - startedAt) / 1000)} ${t("seconds")})`);
  }, 1000);
  try {
    await withHardTimeout(
      invoke<ConnectInfo>("sinaps_adb_connect", { address: s.address, relay: s.relay }),
      RELAY_CONNECT_TIMEOUT_MS,
      () => new Error("RELAY_CONNECT_TIMEOUT")
    );
    window.clearInterval(ticker);
    if (!s.alive) {
      void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
      return;
    }
    s.connected = true;
    if (s.machineRef && !s.leaseId && !(await acquireLease(s))) {
      s.connected = false;
      void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
      showReconnect(true);
      return;
    }
    if (!s.alive) return;
    if (!(await startLive(s))) void frameLoop(s, s.live === null ? liveNote : "");
  } catch (e) {
    window.clearInterval(ticker);
    // Timeout keras frontend: putuskan sesi backend supaya tidak ada sesi basi tertinggal.
    if (String(e instanceof Error ? e.message : e).startsWith("RELAY_CONNECT_TIMEOUT")) {
      void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
    }
    if (!s.alive) return;
    setStatus(adbErrorText(e, s.address), true);
    showReconnect(true);
    if (/^ADB_TLS_(REQUIRED|UNAUTHORIZED|HANDSHAKE_FAILED)/.test(String(e instanceof Error ? e.message : e))) {
      const d = q<HTMLDetailsElement>(".sx-adb-pair");
      if (d) d.open = true;
    }
  }
}

/** Isi awal alamat pairing: host perangkat + ":" (port pairing selalu beda, harus diketik). */
export function pairHostGuess(address: string): string {
  const a = address.trim();
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (m) return `[${m[1]}]:`;
  const i = a.lastIndexOf(":");
  const host = i > 0 && a.indexOf(":") === i ? a.slice(0, i) : a;
  return host ? `${host}:` : "";
}

function setPairStatus(text: string, bad = false): void {
  const el = q<HTMLElement>(".sx-adb-pair-status");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("sx-bad", bad);
}

let pairing = false;

async function pairWithCode(): Promise<void> {
  const s = session;
  if (!s || pairing) return;
  const addr = q<HTMLInputElement>(".sx-adb-pair-addr")?.value.trim() ?? "";
  const codeInput = q<HTMLInputElement>(".sx-adb-pair-code");
  const code = (codeInput?.value ?? "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) {
    setPairStatus(adbErrorText("ADB_PAIR_BAD_CODE"), true);
    return;
  }
  if (!(await ensureAdbUnlocked(t("Pairing a device"), (m) => setPairStatus(m, true)))) return;
  const btn = q<HTMLButtonElement>("[data-adb=pair]");
  pairing = true;
  if (btn) btn.disabled = true;
  setPairStatus(t("Pairing with {0}… (the first time, creating the ADB key can take a few seconds)", addr));
  try {
    const r = await invoke<PairResult>("sinaps_adb_pair", { address: addr, code });
    if (session !== s) return;
    if (codeInput) codeInput.value = "";
    setPairStatus(
      r.guid
        ? t("Paired with {0}. The device now trusts this app's key ({1}). Press Reconnect.", r.guid, r.fingerprint.slice(0, 16))
        : t("Paired. The device now trusts this app's key ({0}). Press Reconnect.", r.fingerprint.slice(0, 16))
    );
    if (!s.connected) showReconnect(true);
  } catch (e) {
    if (session !== s) return;
    setPairStatus(adbErrorText(e, addr), true);
  } finally {
    pairing = false;
    if (btn) btn.disabled = false;
  }
}

async function send(action: InputAction): Promise<boolean> {
  const s = session;
  if (!s || !s.connected) return false;
  if (s.live && !s.live.ended && s.live.id !== null && (action.kind === "key" || action.kind === "text")) {
    return liveControl(s, action.kind === "key" ? { type: "key", name: action.key } : { type: "text", text: action.text });
  }
  try {
    await invoke("sinaps_adb_input", { address: s.address, action });
    s.wake?.(); // ambil frame baru segera
    return true;
  } catch (e) {
    setStatus(adbErrorText(e, s.address), true);
    return false;
  }
}

/** Posisi pointer sebagai pecahan 0..1 dari gambar yang tampil (gambar tidak di-letterbox). */
function fraction(ev: PointerEvent, img: HTMLImageElement): { x: number; y: number } | null {
  const r = img.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { x: clamp((ev.clientX - r.left) / r.width), y: clamp((ev.clientY - r.top) / r.height) };
}

function onPointerDown(ev: PointerEvent): void {
  const img = ev.currentTarget as HTMLImageElement;
  const p = fraction(ev, img);
  if (!session || !p) return;
  ev.preventDefault();
  img.setPointerCapture(ev.pointerId);
  session.down = { ...p, at: performance.now() };
}

function onPointerUp(ev: PointerEvent): void {
  const img = ev.currentTarget as HTMLImageElement;
  const p = fraction(ev, img);
  const d = session?.down;
  if (!session || !p || !d) return;
  session.down = null;
  const dist = Math.hypot(p.x - d.x, p.y - d.y);
  const ms = Math.round(performance.now() - d.at);
  if (dist < 0.015) {
    // Tekan lama (>= 600 ms) = geser di tempat supaya jadi long-press di Android.
    void send(ms >= 600 ? { kind: "swipe", x1: d.x, y1: d.y, x2: d.x, y2: d.y, durationMs: Math.min(ms, 3000) } : { kind: "tap", x: d.x, y: d.y });
  } else {
    void send({ kind: "swipe", x1: d.x, y1: d.y, x2: p.x, y2: p.y, durationMs: Math.min(Math.max(ms, 80), 3000) });
  }
}

const AUTO_RECONNECT_COOLDOWN_MS = 8000;

/** Sambung ulang otomatis (watchdog/kembali ke app), dengan jeda supaya tidak berputar kencang. */
function scheduleAutoReconnect(s: NonNullable<typeof session>): void {
  window.setTimeout(() => {
    if (session !== s || !s.alive) return;
    if (Date.now() - s.lastReconnectAt < AUTO_RECONNECT_COOLDOWN_MS) return;
    if (
      shouldAutoReconnect({
        visible: document.visibilityState === "visible",
        alive: s.alive,
        connected: s.connected,
        liveEnded: !s.live || s.live.ended,
        lastFrameAt: s.live?.lastFrameAt ?? 0,
        now: Date.now(),
        reconnecting: s.connecting,
      })
    ) {
      setStatus(t("Reconnecting…"));
      void connect();
    }
  }, 1500);
}

function onVisibility(): void {
  const s = session;
  if (!s || !s.alive) return;
  if (document.visibilityState === "hidden") {
    // Lepas sentuhan yang sedang berjalan: pointer yang tertinggal "down" di perangkat
    // membuat sentuhan berikutnya ditolak InputDispatcher (pointers already down).
    const live = s.live;
    if (live?.touching) {
      live.touching = false;
      const p = live.pendingMove ?? { x: 0.5, y: 0.5 };
      live.pendingMove = null;
      void liveControl(s, { type: "touch", action: "up", ...p });
    }
    return;
  }
  // Kembali ke app: sesi sering sudah mati diam-diam saat proses dibekukan Android.
  scheduleAutoReconnect(s);
}

function startWatchdog(s: NonNullable<typeof session>): void {
  s.watchdog = window.setInterval(() => {
    if (session !== s || !s.alive || document.visibilityState !== "visible") return;
    if (s.live && !s.live.ended && Date.now() - s.lastReconnectAt >= AUTO_RECONNECT_COOLDOWN_MS) {
      scheduleAutoReconnect(s);
    }
  }, 1000);
}

export function closeAdbControl(): void {
  const s = session;
  if (!s) return;
  s.alive = false;
  s.wake?.();
  stopLive(s);
  s.el.remove();
  document.removeEventListener("keydown", onKey);
  document.removeEventListener("visibilitychange", onVisibility);
  if (s.watchdog !== null) window.clearInterval(s.watchdog);
  s.watchdog = null;
  session = null;
  void releaseLease(s);
  void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Kunci sementara mesin (sama dengan terminal SSH: ambil alih dengan konfirmasi bila dipegang agen).
// ---------------------------------------------------------------------------------------------

async function acquireLease(s: NonNullable<typeof session>): Promise<boolean> {
  if (!s.machineRef) return true;
  const req = {
    machineRef: s.machineRef,
    machineLabel: s.name,
    holder: { kind: "control", id: s.holderId, label: t("Amaan (Control)") },
    task: t("Control screen"),
    wait: false,
  };
  try {
    let res = await invoke<AcquireResult>("sinaps_leases_acquire", req);
    if (res.status === "busy") {
      const who = res.holderLabel ?? res.holder_label ?? "?";
      const task = res.task ?? "";
      if (!window.confirm(t("The machine is being used by {0} for {1}. Take over?", who, task || "-"))) {
        setStatus(t("The device is in use by {0}. Control was not started.", who), true);
        return false;
      }
      await invoke("sinaps_leases_force_release", { machineRef: s.machineRef });
      res = await invoke<AcquireResult>("sinaps_leases_acquire", req);
      if (res.status === "busy") {
        setStatus(t("The machine is still in use. Try again in a moment."), true);
        return false;
      }
    }
    s.leaseId = res.leaseId ?? res.lease_id ?? null;
    if (!s.leaseId) return false;
    s.heartbeat = window.setInterval(() => void beat(s), HEARTBEAT_MS);
    return true;
  } catch (e) {
    setStatus(t("Could not lock the device for control: {0}", String(e instanceof Error ? e.message : e)), true);
    return false;
  }
}

async function beat(s: NonNullable<typeof session>): Promise<void> {
  if (!s.leaseId || !s.machineRef) return;
  try {
    const ok = await invoke<boolean>("sinaps_leases_heartbeat", { machineRef: s.machineRef, leaseId: s.leaseId });
    if (!ok && session === s) {
      s.leaseId = null;
      if (s.heartbeat !== null) window.clearInterval(s.heartbeat);
      s.heartbeat = null;
      stopLive(s);
      s.connected = false;
      s.wake?.();
      void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
      setStatus(t("The device was taken over by someone else. Control was stopped."), true);
      showReconnect(true);
    }
  } catch {
    // Galat sesaat: coba lagi di detak berikutnya.
  }
}

async function releaseLease(s: NonNullable<typeof session>): Promise<void> {
  if (s.heartbeat !== null) window.clearInterval(s.heartbeat);
  s.heartbeat = null;
  const lease = s.leaseId;
  s.leaseId = null;
  if (lease && s.machineRef) await invoke("sinaps_leases_release", { machineRef: s.machineRef, leaseId: lease }).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Layar live (scrcpy-server + WebCodecs).
// ---------------------------------------------------------------------------------------------

let liveNote = "";

function liveText(reason: string): string {
  const key = liveReasonKey(reason);
  return key ? t(key) : adbErrorText(reason, session?.address ?? "");
}

async function startLive(s: NonNullable<typeof session>): Promise<boolean> {
  liveNote = "";
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
    liveNote = liveText("LIVE_DECODER");
    return false;
  }
  const canvas = q<HTMLCanvasElement>(".sx-adb-canvas");
  if (!canvas) return false;
  const live: Live = {
    id: null,
    decoder: null,
    codec: "",
    ctx: canvas.getContext("2d"),
    width: 0,
    height: 0,
    waitingKey: true,
    ended: false,
    touching: false,
    lastFrameAt: 0,
    pendingMove: null,
    chain: Promise.resolve(),
  };
  s.live = live;
  setStatus(t("Starting the live screen on {0}…", s.address));
  const channel = new Channel<unknown>((msg) => onLiveMessage(s, live, msg));
  try {
    const id = await invoke<number>("sinaps_adb_scrcpy_start", { address: s.address, onEvent: channel });
    live.id = id;
    if (!s.alive || live.ended || session !== s) {
      void invoke("sinaps_adb_scrcpy_stop", { id }).catch(() => undefined);
      return true;
    }
    return true;
  } catch (e) {
    live.ended = true;
    s.live = null;
    liveNote = liveText(String(e instanceof Error ? e.message : e));
    return false;
  }
}

function onLiveMessage(s: NonNullable<typeof session>, live: Live, msg: unknown): void {
  if (live.ended || !s.alive) return;
  const bytes = toBytes(msg);
  if (!bytes) return;
  const ev = parseLiveEvent(bytes);
  const canvas = q<HTMLCanvasElement>(".sx-adb-canvas");
  switch (ev.type) {
    case "session":
      live.width = ev.width;
      live.height = ev.height;
      if (canvas) {
        canvas.width = ev.width;
        canvas.height = ev.height;
        canvas.hidden = false;
      }
      {
        const img = q<HTMLImageElement>(".sx-adb-img");
        if (img) img.hidden = true;
      }
      setStatus(t("Connected · live · {0}", `${ev.width}×${ev.height}`));
      return;
    case "codec":
      try {
        live.decoder?.close();
      } catch {
        // dekoder lama sudah tertutup
      }
      live.waitingKey = true;
      live.codec = ev.codec;
      live.decoder = new VideoDecoder({
        output: (frame) => {
          const c = q<HTMLCanvasElement>(".sx-adb-canvas");
          if (c && live.ctx && !live.ended) live.ctx.drawImage(frame, 0, 0, c.width, c.height);
          frame.close();
        },
        error: (e) => endLive(s, live, `LIVE_DECODER: ${e.message}`),
      });
      try {
        live.decoder.configure({ codec: ev.codec, optimizeForLatency: true });
      } catch (e) {
        endLive(s, live, `LIVE_DECODER: ${String(e instanceof Error ? e.message : e)}`);
      }
      return;
    case "frame": {
      live.lastFrameAt = Date.now();
      if (!live.decoder || live.decoder.state !== "configured") return;
      // Drop-to-latest: antrean dekoder penuh = frame yang datang sudah basi.
      // Buang delta dan tunggu frame kunci (server i-frame-interval=2 dtk);
      // frame kunci saat antrean penuh me-reset dekoder agar antrean basi ikut terbuang.
      const act = frameAction(live.decoder.decodeQueueSize, ev.key, live.waitingKey);
      if (act === "drop-wait-key") {
        live.waitingKey = true;
        return;
      }
      live.waitingKey = false;
      try {
        if (act === "reset-decode") {
          live.decoder.reset();
          live.decoder.configure({ codec: live.codec, optimizeForLatency: true });
        }
        live.decoder.decode(new EncodedVideoChunk({ type: ev.key ? "key" : "delta", timestamp: ev.pts, data: ev.data }));
      } catch (e) {
        endLive(s, live, `LIVE_DECODER: ${String(e instanceof Error ? e.message : e)}`);
      }
      return;
    }
    case "end":
      endLive(s, live, ev.reason);
      return;
    default:
      return;
  }
}

/** Akhiri layar live; bila penyebabnya bukan penutupan layar, lanjut dengan gambar berkala. */
function endLive(s: NonNullable<typeof session>, live: Live, reason: string): void {
  if (live.ended) return;
  live.ended = true;
  try {
    live.decoder?.close();
  } catch {
    // sudah tertutup
  }
  live.decoder = null;
  if (live.id !== null) void invoke("sinaps_adb_scrcpy_stop", { id: live.id }).catch(() => undefined);
  if (s.live === live) s.live = null;
  if (s.alive && s.connected && session === s && shouldFallback(reason)) {
    if (s.relay) {
      // Lewat relay, PNG screencap berkala (ratusan KiB/frame) jauh lebih berat daripada
      // video dan membuat jalur makin macet: lebih baik sambung ulang layar live.
      s.connected = false;
      setStatus(liveText(reason), true);
      showReconnect(true);
      scheduleAutoReconnect(s);
    } else {
      void frameLoop(s, liveText(reason));
    }
  }
}

function stopLive(s: NonNullable<typeof session>): void {
  if (s.live) endLive(s, s.live, "LIVE_STOPPED");
}

type LiveInput =
  | { type: "touch"; action: "down" | "move" | "up"; x: number; y: number }
  | { type: "key"; name: string }
  | { type: "text"; text: string };

/** Kirim berurutan (perintah Tauri bisa berjalan paralel; urutan turun/geser/angkat harus terjaga). */
function liveControl(s: NonNullable<typeof session>, input: LiveInput): Promise<boolean> {
  const live = s.live;
  if (!live || live.id === null || live.ended) return Promise.resolve(false);
  const id = live.id;
  const run = live.chain.then(async () => {
    try {
      await invoke("sinaps_adb_scrcpy_control", { id, input });
      return true;
    } catch (e) {
      const raw = String(e instanceof Error ? e.message : e);
      if (raw.startsWith("SCRCPY_NO_FRAME")) return false;
      setStatus(liveText(raw), true);
      return false;
    }
  });
  live.chain = run;
  return run;
}

function canvasPoint(ev: PointerEvent, live: Live, clamp: boolean): { x: number; y: number } | null {
  const canvas = ev.currentTarget as HTMLCanvasElement;
  const r = canvas.getBoundingClientRect();
  const box = { left: r.left, top: r.top, width: r.width, height: r.height };
  return clamp ? containFractionClamped(ev.clientX, ev.clientY, box, live.width, live.height) : containFraction(ev.clientX, ev.clientY, box, live.width, live.height);
}

function onLiveDown(ev: PointerEvent): void {
  const s = session;
  const live = s?.live;
  if (!s || !live || live.ended || live.touching) return;
  const p = canvasPoint(ev, live, false);
  if (!p) return;
  ev.preventDefault();
  (ev.currentTarget as HTMLCanvasElement).setPointerCapture(ev.pointerId);
  live.touching = true;
  void liveControl(s, { type: "touch", action: "down", ...p });
}

function onLiveMove(ev: PointerEvent): void {
  const s = session;
  const live = s?.live;
  if (!s || !live || !live.touching) return;
  const p = canvasPoint(ev, live, true);
  if (!p) return;
  // Gabungkan gerakan: hanya posisi terbaru yang dikirim tiap frame layar.
  const first = live.pendingMove === null;
  live.pendingMove = p;
  if (first) {
    requestAnimationFrame(() => {
      const m = live.pendingMove;
      live.pendingMove = null;
      if (m && live.touching) void liveControl(s, { type: "touch", action: "move", ...m });
    });
  }
}

function onLiveUp(ev: PointerEvent): void {
  const s = session;
  const live = s?.live;
  if (!s || !live || !live.touching) return;
  live.touching = false;
  const p = canvasPoint(ev, live, true) ?? live.pendingMove;
  live.pendingMove = null;
  if (p) void liveControl(s, { type: "touch", action: "up", ...p });
}

function onKey(ev: KeyboardEvent): void {
  if (ev.key === "Escape" && !(ev.target instanceof HTMLInputElement)) closeAdbControl();
}

/**
 * Buka layar kendali. Pemanggil sudah meminta konfirmasi/PIN. `machineRef` = "dev:<id>" untuk kunci mesin.
 * Gelombang O: `relay` terisi bila alamatnya `relay:<id>` (lewat Cloudflare Worker, tanpa Tailscale);
 * pairing kode tidak berlaku di jalur ini.
 */
export function openAdbControl(name: string, address: string, machineRef: string | null = null, relay: RelayTarget | null = null): void {
  closeAdbControl();
  const el = document.createElement("div");
  el.className = "sx-adb";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.innerHTML = `
    <div class="sx-adb-top">
      <div class="sx-adb-title">${escapeHtml(name)} <span class="sx-muted">· ${escapeHtml(address)}</span></div>
      <button class="sx-btn" data-adb="close">${tHtml("Close")}</button>
    </div>
    <div class="sx-adb-status" role="status"></div>
    <div class="sx-adb-screen"><canvas class="sx-adb-canvas" aria-label="${tHtml("Live screen of {0}", escapeHtml(name))}" hidden></canvas><img class="sx-adb-img" alt="${tHtml("Screen of {0}", escapeHtml(name))}" draggable="false" hidden/></div>
    <div class="sx-adb-bar">
      <button class="sx-btn" data-adb="back">${tHtml("Back")}</button>
      <button class="sx-btn" data-adb="home">${tHtml("Home screen")}</button>
      <button class="sx-btn" data-adb="recents">${tHtml("Recent apps")}</button>
      <button class="sx-btn" data-adb="reconnect" hidden>${tHtml("Reconnect")}</button>
    </div>
    <div class="sx-adb-bar">
      <input class="sx-input sx-adb-text" maxlength="500" placeholder="${tHtml("Type text to send")}" autocomplete="off"/>
      <button class="sx-btn" data-adb="text">${tHtml("Send text")}</button>
      <button class="sx-btn" data-adb="enter">Enter</button>
      <button class="sx-btn" data-adb="delete">⌫</button>
    </div>
    ${relay ? `<p class="sx-muted">${tHtml("This session goes through your Cloudflare Worker relay, so Tailscale is not needed. Honest note: Cloudflare could theoretically see the contents of this session (screen and taps) while relaying it; end-to-end encryption is not built yet.")}</p>` : `<details class="sx-adb-pair">
      <summary>${tHtml("Pair with code (Wireless debugging)")}</summary>
      <p class="sx-muted">${tHtml("On the device: Developer options › Wireless debugging › Pair device with pairing code. Enter the IP address & port and the 6-digit code shown in that dialog. The app's ADB key from your PIN vault is sent to the device; the code is not saved.")}</p>
      <div class="sx-adb-bar">
        <input class="sx-input sx-adb-pair-addr" inputmode="url" autocomplete="off" spellcheck="false" placeholder="${tHtml("Pairing IP:port, e.g. 192.168.1.5:37123")}" aria-label="${tHtml("Pairing IP address and port")}" value="${escapeHtml(pairHostGuess(address))}"/>
        <input class="sx-input sx-adb-pair-code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="${tHtml("6-digit code")}" aria-label="${tHtml("6-digit pairing code")}"/>
        <button class="sx-btn" data-adb="pair">${tHtml("Pair")}</button>
      </div>
      <div class="sx-adb-pair-status" role="status"></div>
      <p class="sx-muted">${tHtml("After pairing, Reconnect uses {0}. If the IP address & port on the main Wireless debugging screen is different, change this device's ADB address in Devices to that one.", escapeHtml(address))}</p>
    </details>`}`;
  document.body.appendChild(el);
  session = {
    address,
    relay,
    name,
    el,
    alive: true,
    connected: false,
    wake: null,
    down: null,
    machineRef,
    holderId: `control-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    leaseId: null,
    heartbeat: null,
    live: null,
    snapshots: false,
    connecting: false,
    lastReconnectAt: 0,
    watchdog: null,
  };
  const canvas = el.querySelector<HTMLCanvasElement>(".sx-adb-canvas");
  canvas?.addEventListener("pointerdown", onLiveDown);
  canvas?.addEventListener("pointermove", onLiveMove);
  canvas?.addEventListener("pointerup", onLiveUp);
  canvas?.addEventListener("pointercancel", onLiveUp);
  canvas?.addEventListener("contextmenu", (ev) => ev.preventDefault());
  const img = el.querySelector<HTMLImageElement>(".sx-adb-img");
  img?.addEventListener("pointerdown", onPointerDown);
  img?.addEventListener("pointerup", onPointerUp);
  img?.addEventListener("pointercancel", () => session && (session.down = null));
  img?.addEventListener("contextmenu", (ev) => ev.preventDefault());
  el.addEventListener("click", (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>("[data-adb]");
    if (!b) return;
    switch (b.dataset.adb) {
      case "close":
        closeAdbControl();
        return;
      case "reconnect":
        void connect();
        return;
      case "pair":
        void pairWithCode();
        return;
      case "back":
      case "home":
      case "recents":
      case "enter":
      case "delete":
        void send({ kind: "key", key: b.dataset.adb });
        return;
      case "text": {
        const input = el.querySelector<HTMLInputElement>(".sx-adb-text");
        const text = input?.value ?? "";
        if (!text) return;
        void send({ kind: "text", text }).then((ok) => {
          if (ok && input) input.value = "";
        });
        return;
      }
    }
  });
  document.addEventListener("keydown", onKey);
  document.addEventListener("visibilitychange", onVisibility);
  startWatchdog(session);
  void connect();
}
