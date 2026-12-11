// Sinaps Hub Gelombang G: terminal SSH interaktif (PTY) untuk Amaan, perintah Rust sinaps_ssh_*.
// - Sebelum login, kunci host dicek (TOFU): pertama kali → Amaan melihat sidik jari dan menekan
//   "Percayai"; bila berubah → peringatan merah, hanya bisa diganti lewat "Percayai kunci baru".
// - Terminal memegang kunci sementara mesin (sinaps_leases_*), kind "terminal". Bila mesin dipegang
//   agen → konfirmasi ambil alih (force_release lalu acquire). Heartbeat 30 dtk, dilepas saat tutup.
// - Kunci privat SSH app tidak pernah sampai ke WebView; password (bila dipilih) diambil dari brankas
//   PIN oleh pemanggil dan hanya dikirim untuk koneksi ini.
// - Gelombang H: `local: true` = shell lokal "HP ini / PC ini" (perintah sinaps_local_shell_*), tanpa
//   cek kunci host; kunci sementara & ambil alih sama persis. Event data/closed memakai nama yang sama.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { escapeHtml, t, tHtml } from "../i18n";

export interface SshConn {
  host: string;
  port: number;
  user: string;
  auth: "appKey" | "password";
  password?: string;
}

interface HostKeyCheck {
  status: "trusted" | "unknown" | "changed";
  hostId: string;
  fingerprint: string;
  algorithm: string;
  oldFingerprint: string | null;
}

type AcquireResult =
  | { status: "granted"; leaseId?: string; lease_id?: string }
  | { status: "busy"; holderLabel?: string; holder_label?: string; task?: string; since?: number };

const HEARTBEAT_MS = 30_000;

let current: {
  el: HTMLElement;
  term: Terminal;
  fit: FitAddon;
  name: string;
  machineRef: string;
  conn: SshConn;
  local: boolean;
  holderId: string;
  leaseId: string | null;
  sessionId: string | null;
  ctrl: boolean;
  alive: boolean;
  unlisten: UnlistenFn[];
  heartbeat: number | null;
  resizeObs: ResizeObserver | null;
  resizeTimer: number | null;
} | null = null;

/** Pesan jujur en/id untuk kode galat SSH dari Rust (`SSH_...`). */
export function sshErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const code = raw.split(":")[0].trim();
  switch (code) {
    case "SSH_HOSTKEY_UNKNOWN":
      return t("This machine's host key is not trusted yet. Check the fingerprint and press Trust.");
    case "SSH_HOSTKEY_CHANGED":
      return t("WARNING: this machine's host key CHANGED. It may be reinstalled, or someone may be intercepting the connection. Do not continue unless you know why.");
    case "SSH_AUTH_FAILED":
      return t("Login rejected. For the app key, paste the public key into ~/.ssh/authorized_keys on the machine; for a password, check the saved password.");
    case "SSH_CONNECT_TIMEOUT":
    case "SSH_CONNECT_FAILED":
      return t("Cannot reach the machine. Check Tailscale, the address and port, and that the SSH server is running.");
    case "SSH_NO_COMMON_ALGO":
      return t("The SSH server uses algorithms this app does not support (the app needs an Ed25519 host key).");
    case "SSH_KEY_MISSING":
      return t("No SSH key in this app yet. Create it in Devices first.");
    case "SSH_KEY_LOCKED":
    case "SSH_KEY_INVALID":
      return t("The SSH key cannot be decrypted (the app's secret key file is missing or changed). Create a new SSH key.");
    case "SSH_PASSWORD_MISSING":
      return t("No SSH password saved for this device.");
    case "SSH_TOO_MANY_SESSIONS":
      return t("Too many terminals are open. Close one first.");
    case "SSH_SESSION_NOT_FOUND":
      return t("The terminal session has ended.");
    case "LOCAL_SPAWN_FAILED":
    case "LOCAL_HOME":
    case "LOCAL_NO_RUNTIME":
      return t("The local shell could not be started: {0}", raw);
    default:
      return raw;
  }
}

function toB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function q<T extends Element>(sel: string): T | null {
  return current?.el.querySelector<T>(sel) ?? null;
}

function setStatus(text: string, kind: "" | "error" | "danger" = ""): void {
  const s = q<HTMLElement>(".sx-ssh-status");
  if (!s) return;
  s.textContent = text;
  s.classList.toggle("sx-ssh-error", kind === "error");
  s.classList.toggle("sx-ssh-danger", kind === "danger");
}

function showPanel(html: string): void {
  const p = q<HTMLElement>(".sx-ssh-panel");
  if (!p) return;
  p.innerHTML = html;
  p.hidden = !html;
}

async function send(data: string): Promise<void> {
  const c = current;
  if (!c?.sessionId) return;
  let text = data;
  if (c.ctrl && text.length === 1) {
    const code = text.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) text = String.fromCharCode(code - 64);
    setCtrl(false);
  }
  try {
    await invoke(cmd(c, "write"), { sessionId: c.sessionId, dataB64: toB64(new TextEncoder().encode(text)) });
  } catch (e) {
    setStatus(sshErrorText(e), "error");
  }
}

/** Nama perintah Rust untuk sesi aktif: SSH atau shell lokal. */
function cmd(c: { local: boolean } | null, op: "write" | "resize" | "close"): string {
  return c?.local ? `sinaps_local_shell_${op}` : `sinaps_ssh_${op}`;
}

function setCtrl(on: boolean): void {
  if (!current) return;
  current.ctrl = on;
  q<HTMLElement>("[data-ssh=ctrl]")?.classList.toggle("sx-primary", on);
}

async function acquireLease(): Promise<boolean> {
  const c = current;
  if (!c) return false;
  const req = {
    machineRef: c.machineRef,
    machineLabel: c.name,
    holder: { kind: "terminal", id: c.holderId, label: t("Amaan (terminal)") },
    task: c.local ? t("Local terminal") : t("Terminal SSH"),
    wait: false,
  };
  let res = await invoke<AcquireResult>("sinaps_leases_acquire", req);
  if (res.status === "busy") {
    const who = res.holderLabel ?? res.holder_label ?? "?";
    const task = res.task ?? "";
    if (!window.confirm(t("The machine is being used by {0} for {1}. Take over?", who, task || "-"))) return false;
    await invoke("sinaps_leases_force_release", { machineRef: c.machineRef });
    res = await invoke<AcquireResult>("sinaps_leases_acquire", req);
    if (res.status === "busy") {
      setStatus(t("The machine is still in use. Try again in a moment."), "error");
      return false;
    }
  }
  c.leaseId = res.leaseId ?? res.lease_id ?? null;
  if (!c.leaseId) return false;
  c.heartbeat = window.setInterval(() => void beat(), HEARTBEAT_MS);
  return true;
}

async function beat(): Promise<void> {
  const c = current;
  if (!c?.leaseId) return;
  try {
    const ok = await invoke<boolean>("sinaps_leases_heartbeat", { machineRef: c.machineRef, leaseId: c.leaseId });
    if (!ok) {
      c.leaseId = null;
      setStatus(t("The machine was taken over by someone else. The terminal was closed."), "error");
      await stopShell();
    }
  } catch {
    // Galat sesaat: coba lagi di detak berikutnya.
  }
}

async function stopShell(): Promise<void> {
  const c = current;
  if (!c) return;
  if (c.heartbeat !== null) window.clearInterval(c.heartbeat);
  c.heartbeat = null;
  const sid = c.sessionId;
  c.sessionId = null;
  if (sid) await invoke(cmd(c, "close"), { sessionId: sid }).catch(() => undefined);
  if (c.leaseId) {
    const lease = c.leaseId;
    c.leaseId = null;
    await invoke("sinaps_leases_release", { machineRef: c.machineRef, leaseId: lease }).catch(() => undefined);
  }
  const rc = q<HTMLButtonElement>("[data-ssh=reconnect]");
  if (rc) rc.hidden = false;
}

async function checkHost(): Promise<boolean> {
  const c = current;
  if (!c) return false;
  setStatus(t("Checking the host key of {0}…", `${c.conn.host}:${c.conn.port}`));
  let hk: HostKeyCheck;
  try {
    hk = await invoke<HostKeyCheck>("sinaps_ssh_hostkey_check", { host: c.conn.host, port: c.conn.port });
  } catch (e) {
    setStatus(sshErrorText(e), "error");
    return false;
  }
  if (hk.status === "trusted") return true;
  if (hk.status === "unknown") {
    setStatus(t("First connection to this machine. Compare the fingerprint with the one on the machine (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub)."));
    showPanel(`<div class="sx-ssh-fp">${tHtml("Host key")} ${escapeHtml(hk.algorithm)}<br><code>${escapeHtml(hk.fingerprint)}</code></div>
      <div class="sx-row"><button class="sx-btn sx-primary" data-ssh="trust" data-fp="${escapeHtml(hk.fingerprint)}">${tHtml("Trust")}</button><button class="sx-btn" data-ssh="close">${tHtml("Cancel")}</button></div>`);
  } else {
    setStatus(sshErrorText("SSH_HOSTKEY_CHANGED"), "danger");
    showPanel(`<div class="sx-ssh-fp sx-ssh-danger">${tHtml("Old fingerprint")}: <code>${escapeHtml(hk.oldFingerprint ?? "")}</code><br>${tHtml("New fingerprint")}: <code>${escapeHtml(hk.fingerprint)}</code></div>
      <div class="sx-row"><button class="sx-btn sx-danger" data-ssh="trust-new" data-fp="${escapeHtml(hk.fingerprint)}">${tHtml("Trust the new key")}</button><button class="sx-btn" data-ssh="close">${tHtml("Cancel")}</button></div>`);
  }
  return false;
}

async function trust(fp: string, replace: boolean): Promise<void> {
  const c = current;
  if (!c) return;
  if (replace && !window.confirm(t("Replace the saved host key of {0}? Only do this if you know the machine was reinstalled or its SSH key was changed.", `${c.conn.host}:${c.conn.port}`))) return;
  try {
    await invoke("sinaps_ssh_hostkey_trust", { host: c.conn.host, port: c.conn.port, fingerprint: fp, replace });
    showPanel("");
    void start();
  } catch (e) {
    setStatus(sshErrorText(e), "danger");
  }
}

async function start(): Promise<void> {
  const c = current;
  if (!c || !c.alive) return;
  const rc = q<HTMLButtonElement>("[data-ssh=reconnect]");
  if (rc) rc.hidden = true;
  if (!c.local && !(await checkHost())) return;
  try {
    if (!(await acquireLease())) {
      setStatus(t("Terminal not opened: the machine is in use."), "error");
      if (rc) rc.hidden = false;
      return;
    }
  } catch (e) {
    setStatus(String(e instanceof Error ? e.message : e), "error");
    if (rc) rc.hidden = false;
    return;
  }
  c.fit.fit();
  try {
    let sid: string;
    let note = "";
    if (c.local) {
      setStatus(t("Opening the local shell…"));
      const opened = await invoke<{ sessionId?: string; session_id?: string; pty: boolean }>("sinaps_local_shell_open", { cols: c.term.cols, rows: c.term.rows });
      sid = opened.sessionId ?? opened.session_id ?? "";
      if (!opened.pty) note = " · " + t("simple mode without PTY: full-screen programs (vim, top) do not work");
    } else {
      setStatus(t("Connecting to {0}…", `${c.conn.user}@${c.conn.host}:${c.conn.port}`));
      sid = await invoke<string>("sinaps_ssh_open_shell", { conn: c.conn, cols: c.term.cols, rows: c.term.rows });
    }
    if (!current?.alive || current !== c) {
      void invoke(cmd(c, "close"), { sessionId: sid }).catch(() => undefined);
      return;
    }
    c.sessionId = sid;
    setStatus((c.local ? t("Local shell open") : t("Connected")) + note);
    c.term.focus();
  } catch (e) {
    setStatus(sshErrorText(e), String(e).startsWith("SSH_HOSTKEY_CHANGED") ? "danger" : "error");
    await stopShell();
  }
}

function scheduleResize(): void {
  const c = current;
  if (!c) return;
  if (c.resizeTimer !== null) window.clearTimeout(c.resizeTimer);
  c.resizeTimer = window.setTimeout(() => {
    c.resizeTimer = null;
    if (!current?.alive) return;
    c.fit.fit();
    if (c.sessionId) void invoke(cmd(c, "resize"), { sessionId: c.sessionId, cols: c.term.cols, rows: c.term.rows }).catch(() => undefined);
  }, 120);
}

export function closeSshTerminal(): void {
  const c = current;
  if (!c) return;
  c.alive = false;
  void stopShell();
  c.unlisten.forEach((u) => u());
  c.resizeObs?.disconnect();
  c.term.dispose();
  c.el.remove();
  current = null;
}

const KEYS: Array<[string, string]> = [
  ["esc", "\x1b"],
  ["tab", "\t"],
  ["up", "\x1b[A"],
  ["down", "\x1b[B"],
  ["right", "\x1b[C"],
  ["left", "\x1b[D"],
];

/** Buka terminal. Pemanggil sudah meminta konfirmasi/PIN dan mengambil password dari brankas bila perlu. */
export async function openSshTerminal(opts: { name: string; machineRef: string; conn?: SshConn; local?: boolean }): Promise<void> {
  const local = opts.local === true;
  const conn: SshConn = opts.conn ?? { host: "local", port: 0, user: "", auth: "appKey" };
  const where = local ? t("local shell") : `${conn.user}@${conn.host}:${conn.port}`;
  closeSshTerminal();
  const el = document.createElement("div");
  el.className = "sx-ssh";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.innerHTML = `
    <div class="sx-ssh-top">
      <div class="sx-ssh-title">${escapeHtml(opts.name)} <span class="sx-muted">· ${escapeHtml(where)}</span></div>
      <button class="sx-btn" data-ssh="close">${tHtml("Close")}</button>
    </div>
    <div class="sx-ssh-status" role="status"></div>
    <div class="sx-ssh-panel" hidden></div>
    <div class="sx-ssh-screen"></div>
    <div class="sx-ssh-bar">
      <button class="sx-btn" data-ssh="esc">Esc</button>
      <button class="sx-btn" data-ssh="tab">Tab</button>
      <button class="sx-btn" data-ssh="ctrl" aria-pressed="false">Ctrl</button>
      <button class="sx-btn" data-ssh="left" aria-label="${tHtml("Left")}">&#8592;</button>
      <button class="sx-btn" data-ssh="up" aria-label="${tHtml("Up")}">&#8593;</button>
      <button class="sx-btn" data-ssh="down" aria-label="${tHtml("Down")}">&#8595;</button>
      <button class="sx-btn" data-ssh="right" aria-label="${tHtml("Right")}">&#8594;</button>
      <button class="sx-btn" data-ssh="reconnect" hidden>${tHtml("Reconnect")}</button>
    </div>`;
  document.body.appendChild(el);
  const term = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 3000, convertEol: false });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const screen = el.querySelector<HTMLElement>(".sx-ssh-screen");
  if (screen) term.open(screen);
  const holderId = `terminal:${crypto.randomUUID()}`;
  current = {
    el,
    term,
    fit,
    name: opts.name,
    machineRef: opts.machineRef,
    conn,
    local,
    holderId,
    leaseId: null,
    sessionId: null,
    ctrl: false,
    alive: true,
    unlisten: [],
    heartbeat: null,
    resizeObs: null,
    resizeTimer: null,
  };
  const c = current;
  term.onData((d) => void send(d));
  el.addEventListener("click", (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>("[data-ssh]");
    if (!b) return;
    const act = b.dataset.ssh ?? "";
    if (act === "close") return closeSshTerminal();
    if (act === "reconnect") return void start();
    if (act === "trust") return void trust(b.dataset.fp ?? "", false);
    if (act === "trust-new") return void trust(b.dataset.fp ?? "", true);
    if (act === "ctrl") {
      setCtrl(!c.ctrl);
      b.setAttribute("aria-pressed", String(c.ctrl));
      term.focus();
      return;
    }
    const k = KEYS.find(([n]) => n === act);
    if (k) {
      void send(k[1]);
      term.focus();
    }
  });
  c.unlisten.push(
    await listen<{ sessionId: string; dataB64: string }>("sinaps-ssh-data", (ev) => {
      if (current === c && ev.payload.sessionId === c.sessionId) c.term.write(fromB64(ev.payload.dataB64));
    }),
    await listen<{ sessionId: string; reason: string }>("sinaps-ssh-closed", (ev) => {
      if (current !== c || ev.payload.sessionId !== c.sessionId) return;
      c.sessionId = null;
      setStatus(t("The session ended ({0}).", ev.payload.reason));
      void stopShell();
    })
  );
  if (!c.alive) return;
  c.resizeObs = new ResizeObserver(() => scheduleResize());
  if (screen) c.resizeObs.observe(screen);
  void start();
}
