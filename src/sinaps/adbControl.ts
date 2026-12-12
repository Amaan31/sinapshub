// Sinaps Hub: layar "Kendalikan" untuk perangkat Android lewat adb TCP (perintah Rust sinaps_adb_*).
// Layar = screencap PNG berulang; sentuh/geser/ketik/tombol dikirim sebagai `input`. Koordinat dikirim
// sebagai pecahan 0..1 dari gambar; Rust menskalakannya ke piksel perangkat.
// Overlay ini elemen sendiri di <body> supaya frame baru tidak memicu render ulang seluruh hub.
import { invoke } from "@tauri-apps/api/core";
import { escapeHtml, t, tHtml } from "../i18n";
import { adbVaultErrorText, ensureAdbUnlocked } from "./pinGate";

interface ConnectInfo {
  address: string;
  banner: string;
  width: number | null;
  height: number | null;
  /** true bila sambungan memakai TLS (port Wireless debugging yang sudah dipasangkan). */
  tls?: boolean;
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

let session: {
  address: string;
  name: string;
  el: HTMLElement;
  alive: boolean;
  connected: boolean;
  wake: (() => void) | null;
  down: { x: number; y: number; at: number } | null;
} | null = null;

/** Pesan jujur en/id untuk kode galat dari Rust (`ADB_...`). */
export function adbErrorText(e: unknown, address = ""): string {
  const raw = e instanceof Error ? e.message : String(e);
  const code = raw.split(":")[0].trim();
  const detail = raw.slice(code.length + 1).trim();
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
      return t("Only plain letters, numbers and symbols (ASCII) can be typed for now.");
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
      return t("The connection to the device was lost. Press Reconnect.");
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

async function frameLoop(s: NonNullable<typeof session>): Promise<void> {
  while (s.alive && s.connected) {
    try {
      const f = await invoke<Frame>("sinaps_adb_screencap", { address: s.address });
      if (!s.alive) return;
      const img = q<HTMLImageElement>(".sx-adb-img");
      if (img) {
        img.src = `data:image/png;base64,${f.pngBase64}`;
        img.hidden = false;
      }
      setStatus(t("Connected · {0}", `${f.width}×${f.height}`));
    } catch (e) {
      if (!s.alive) return;
      s.connected = false;
      setStatus(adbErrorText(e, s.address), true);
      showReconnect(true);
      return;
    }
    await sleep(FRAME_GAP_MS);
  }
}

function showReconnect(on: boolean): void {
  const b = q<HTMLButtonElement>("[data-adb=reconnect]");
  if (b) b.hidden = !on;
}

async function connect(): Promise<void> {
  const s = session;
  if (!s) return;
  showReconnect(false);
  if (!(await ensureAdbUnlocked(t("Controlling a device"), (m) => setStatus(m, true)))) {
    showReconnect(true);
    return;
  }
  setStatus(t("Connecting to {0}… If the device asks \"Allow USB debugging?\", tap Allow.", s.address));
  try {
    await invoke<ConnectInfo>("sinaps_adb_connect", { address: s.address });
    if (!s.alive) {
      void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
      return;
    }
    s.connected = true;
    void frameLoop(s);
  } catch (e) {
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

export function closeAdbControl(): void {
  const s = session;
  if (!s) return;
  s.alive = false;
  s.wake?.();
  s.el.remove();
  document.removeEventListener("keydown", onKey);
  session = null;
  void invoke("sinaps_adb_disconnect", { address: s.address }).catch(() => undefined);
}

function onKey(ev: KeyboardEvent): void {
  if (ev.key === "Escape" && !(ev.target instanceof HTMLInputElement)) closeAdbControl();
}

/** Buka layar kendali. Pemanggil sudah meminta konfirmasi/PIN. */
export function openAdbControl(name: string, address: string): void {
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
    <div class="sx-adb-screen"><img class="sx-adb-img" alt="${tHtml("Screen of {0}", escapeHtml(name))}" draggable="false" hidden/></div>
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
    <details class="sx-adb-pair">
      <summary>${tHtml("Pair with code (Wireless debugging)")}</summary>
      <p class="sx-muted">${tHtml("On the device: Developer options › Wireless debugging › Pair device with pairing code. Enter the IP address & port and the 6-digit code shown in that dialog. The app's ADB key from your PIN vault is sent to the device; the code is not saved.")}</p>
      <div class="sx-adb-bar">
        <input class="sx-input sx-adb-pair-addr" inputmode="url" autocomplete="off" spellcheck="false" placeholder="${tHtml("Pairing IP:port, e.g. 192.168.1.5:37123")}" aria-label="${tHtml("Pairing IP address and port")}" value="${escapeHtml(pairHostGuess(address))}"/>
        <input class="sx-input sx-adb-pair-code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="${tHtml("6-digit code")}" aria-label="${tHtml("6-digit pairing code")}"/>
        <button class="sx-btn" data-adb="pair">${tHtml("Pair")}</button>
      </div>
      <div class="sx-adb-pair-status" role="status"></div>
      <p class="sx-muted">${tHtml("After pairing, Reconnect uses {0}. If the IP address & port on the main Wireless debugging screen is different, change this device's ADB address in Devices to that one.", escapeHtml(address))}</p>
    </details>`;
  document.body.appendChild(el);
  session = { address, name, el, alive: true, connected: false, wake: null, down: null };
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
  void connect();
}
