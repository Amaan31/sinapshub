// Sinaps Hub Gelombang H (item 2a): "Sambungkan agen CLI (MCP)" + kartu persetujuan mesin global.
// - Server MCP-mesin di Rust (sinaps_mcp_machines): bawaan MATI, hanya 127.0.0.1.
// - Token tidak pernah disimpan di WebView/localStorage. Cuplikan konfigurasi memakai placeholder;
//   token asli hanya dimasukkan saat pengguna menekan salin-dengan-PIN.
// - Kartu persetujuan muncul sebagai modal di atas app (di luar panel Hub) setiap kali agen CLI
//   meminta menjalankan perintah; perintah berbahaya meminta PIN bila PIN sudah dibuat.
import { invoke } from "./invoke-i18n";
import { listen } from "@tauri-apps/api/event";
import { dateLocale, escapeHtml, t, tHtml } from "../i18n";
import { hasPin, verifyPin } from "./store";
import { confirmApprovalPin } from "./pinGate";

type ApprovalMode = "always_ask" | "auto_safe";

interface McpmStatus {
  supported: boolean;
  enabled: boolean;
  running: boolean;
  port: number;
  endpoint: string;
  approvalMode: ApprovalMode;
  lastError: string | null;
  sessions: number;
  pendingApprovals: number;
  clientTokens?: number;
  pinSet?: boolean;
}

interface MachineCard {
  id: string;
  client: string;
  machine: string;
  machineRef: string;
  summary: string;
  dangerous: boolean;
  reason: string;
  allowSession: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface McpmHooks {
  setFlash: (msg: string) => void;
  render: () => void;
  notify: (title: string, body: string) => void;
}

const PLACEHOLDER = "PASTE_TOKEN_HERE";
const SERVER_NAME = "sinaps_mesin";

let status: McpmStatus | null = null;
let pairing: { code: string; expiresAtMs: number } | null = null;
let cards: MachineCard[] = [];
let hooks: McpmHooks | null = null;
let modalEl: HTMLElement | null = null;

/** Minta PIN dan kembalikan nilainya (untuk command yang memeriksa PIN di backend). */
async function askPinValue(reason: string): Promise<string | null> {
  if (!hasPin()) {
    hooks?.setFlash(t("Set a 6-digit PIN in Security first."));
    return null;
  }
  const pin = window.prompt(`${reason}\n${t("Enter your 6-digit PIN")}`) ?? "";
  if (!pin) return null;
  const ok = await verifyPin(pin);
  if (!ok) {
    hooks?.setFlash(t("Wrong PIN"));
    return null;
  }
  return pin;
}

/** PIN dibuat sebelum versi ini hanya ada di frontend: daftarkan sekali ke backend. */
async function ensureBackendPin(pin: string): Promise<void> {
  if (status?.pinSet) return;
  await invoke<boolean>("sinaps_mcpm_pin_sync", { pin, oldPin: null });
  if (status) status.pinSet = true;
}

function pinErrorText(e: unknown): string {
  const msg = String(e);
  if (msg.includes("MCPM_PIN_LOCKED")) return t("Too many wrong PINs. Wait a minute and try again.");
  if (msg.includes("MCPM_PIN_WRONG")) return t("Wrong PIN");
  return msg;
}

export async function loadMcpmStatus(): Promise<void> {
  try {
    status = await invoke<McpmStatus>("sinaps_mcpm_status");
  } catch {
    status = null;
  }
}

function snippets(port: number): { id: string; label: string; file: string; body: string; note: string }[] {
  const url = `http://127.0.0.1:${port}/mcp`;
  return [
    {
      id: "claude",
      label: "Claude Code",
      file: t("Terminal"),
      body: `claude mcp add --transport http ${SERVER_NAME} ${url} --header "Authorization: Bearer {TOKEN}"`,
      note: "",
    },
    {
      id: "codex",
      label: "Codex CLI",
      file: "~/.codex/config.toml",
      body: `[mcp_servers.${SERVER_NAME}]\nurl = "${url}"\nbearer_token_env_var = "SINAPS_MCP_TOKEN"\ntool_timeout_sec = 600\n\n# ~/.bashrc\nexport SINAPS_MCP_TOKEN="{TOKEN}"`,
      note: t("tool_timeout_sec 600 lets a command wait for your approval card (up to 5 minutes)."),
    },
    {
      id: "opencode",
      label: "OpenCode",
      file: "opencode.json",
      body: JSON.stringify(
        { $schema: "https://opencode.ai/config.json", mcp: { servers: { [SERVER_NAME]: { type: "remote", url, oauth: false, headers: { Authorization: "Bearer {TOKEN}" } } } } },
        null,
        2,
      ),
      note: t("Older OpenCode versions put the server directly under mcp, without the servers level."),
    },
    {
      id: "gemini",
      label: "Gemini CLI",
      file: "~/.gemini/settings.json",
      body: JSON.stringify({ mcpServers: { [SERVER_NAME]: { httpUrl: url, headers: { Authorization: "Bearer {TOKEN}" }, timeout: 600000 } } }, null, 2),
      note: "",
    },
    {
      id: "antigravity",
      label: "Antigravity (agy)",
      file: "~/.gemini/config/mcp_config.json",
      body: JSON.stringify({ mcpServers: { [SERVER_NAME]: { serverUrl: url, headers: { Authorization: "Bearer {TOKEN}" } } } }, null, 2),
      note: t("Format taken from third-party guides; Antigravity's own documentation was not checked."),
    },
  ];
}

/** Isi kartu "Sambungkan agen CLI (MCP)" (dibungkus `card()` di hub.ts). */
export function mcpmCardBody(isAndroid: boolean): string {
  const st = status;
  if (!st) {
    return `<p class="sx-muted">${tHtml("Status not checked yet.")}</p><div class="sx-row"><button class="sx-btn" data-act="mcpm-refresh">${tHtml("Check status")}</button></div>`;
  }
  const port = st.port;
  const state = st.running ? tHtml("running") : st.enabled ? tHtml("not running") : tHtml("off");
  const snip = snippets(port)
    .map(
      (s) => `<details class="sx-mc"><summary>${escapeHtml(s.label)} <span class="sx-muted">· ${escapeHtml(s.file)}</span></summary>
        <pre class="sx-ssh-log">${escapeHtml(s.body.split("{TOKEN}").join(PLACEHOLDER))}</pre>
        ${s.note ? `<p class="sx-muted">${escapeHtml(s.note)}</p>` : ""}
        <div class="sx-row"><button class="sx-btn" data-act="mcpm-copy" data-id="${s.id}">${tHtml("Copy")}</button><button class="sx-btn" data-act="mcpm-copy-token" data-id="${s.id}">${tHtml("Copy with token (PIN)")}</button></div>
      </details>`,
    )
    .join("");
  const pairHtml = pairing
    ? `<p>${tHtml("Pairing code")}: <b>${escapeHtml(pairing.code)}</b> <span class="sx-muted">· ${tHtml("valid until")} ${escapeHtml(new Date(pairing.expiresAtMs).toLocaleTimeString(dateLocale()))}</span></p>
       <pre class="sx-ssh-log">${escapeHtml(`curl -s -X POST http://127.0.0.1:${port}/pair -d '{"code":"${pairing.code}"}'`)}</pre>
       <p class="sx-muted">${tHtml("Run this on the same device; the answer contains the token. The code works once, for 5 minutes.")}</p>`
    : "";
  return `<p class="sx-muted">${tHtml("CLI agents (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity) can use the machines in Devices through MCP. The same rules apply as for AI accounts: machine locks, a log per machine, and dangerous commands always wait for your approval card.")}</p>
    <p class="sx-muted">${isAndroid ? tHtml("On this phone, a CLI in Termux uses 127.0.0.1 of the same phone. Keep Sinaps Hub open: Android may stop the server and the approval cards when the app is in the background.") : tHtml("The server listens on 127.0.0.1 only: a CLI on this computer can connect, other devices cannot.")}</p>
    <p>${tHtml("Status")}: <b>${state}</b> · ${escapeHtml(st.endpoint)} · ${tHtml("sessions")}: ${st.sessions}${st.lastError ? ` · <span class="sx-warn-text">${escapeHtml(st.lastError)}</span>` : ""}</p>
    <div class="sx-row">
      <label class="sx-muted" for="mcpm-port">${tHtml("Port")}</label>
      <input id="mcpm-port" class="sx-input sx-narrow" type="number" min="1024" max="65535" value="${port}"/>
      <select id="mcpm-mode" class="sx-select">
        <option value="always_ask" ${st.approvalMode === "always_ask" ? "selected" : ""}>${tHtml("Ask before every command")}</option>
        <option value="auto_safe" ${st.approvalMode === "auto_safe" ? "selected" : ""}>${tHtml("Run safe commands automatically (dangerous ones still ask)")}</option>
      </select>
      <button class="sx-btn" data-act="mcpm-save">${tHtml("Save")}</button>
      ${st.enabled ? `<button class="sx-btn sx-danger" data-act="mcpm-off">${tHtml("Turn off")}</button>` : `<button class="sx-btn sx-primary" data-act="mcpm-on">${tHtml("Turn on")}</button>`}
    </div>
    <div class="sx-row">
      <button class="sx-btn" data-act="mcpm-pair" ${st.running ? "" : "disabled"}>${tHtml("Create pairing code")}</button>
      ${pairing ? `<button class="sx-btn" data-act="mcpm-pair-cancel">${tHtml("Cancel code")}</button>` : ""}
      <button class="sx-btn sx-danger" data-act="mcpm-rotate">${tHtml("Change token")}</button>
      <button class="sx-btn" data-act="mcpm-refresh">${tHtml("Check status")}</button>
    </div>
    ${pairHtml}
    <p class="sx-muted">${tHtml("Ready-to-copy settings. They show a placeholder; Copy with token asks for your PIN and puts the real token in.")}</p>
    ${snip}`;
}

/** Tombol `data-act="mcpm-*"` dari panel Hub. */
export async function onMcpmAction(act: string, btn: HTMLElement): Promise<void> {
  const st = status;
  const port = Number((document.getElementById("mcpm-port") as HTMLInputElement | null)?.value || st?.port || 19733);
  const mode = ((document.getElementById("mcpm-mode") as HTMLSelectElement | null)?.value || st?.approvalMode || "always_ask") as ApprovalMode;
  const apply = async (enabled: boolean) => {
    status = await invoke<McpmStatus>("sinaps_mcpm_apply", { enabled, port, approvalMode: mode });
    if (enabled && !status.running) hooks?.setFlash(status.lastError ?? t("The server did not start."));
  };
  switch (act) {
    case "mcpm-refresh":
      await loadMcpmStatus();
      return;
    case "mcpm-on":
      await apply(true);
      return;
    case "mcpm-off":
      pairing = null;
      await apply(false);
      return;
    case "mcpm-save":
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        hooks?.setFlash(t("Port must be between 1024 and 65535."));
        return;
      }
      await apply(st?.enabled ?? false);
      return;
    case "mcpm-pair": {
      const res = await invoke<{ code: string; expiresAtMs: number }>("sinaps_mcpm_pairing", { op: "start" });
      pairing = { code: res.code, expiresAtMs: res.expiresAtMs };
      window.setTimeout(() => {
        if (pairing && Date.now() > pairing.expiresAtMs) {
          pairing = null;
          hooks?.render();
        }
      }, res.expiresAtMs - Date.now() + 500);
      return;
    }
    case "mcpm-pair-cancel":
      await invoke("sinaps_mcpm_pairing", { op: "cancel" });
      pairing = null;
      return;
    case "mcpm-rotate":
      if (!window.confirm(t("Change the token? CLI agents using the old token stop working until you paste the new one."))) return;
      {
        const pin = await askPinValue(t("Changing the MCP token"));
        if (pin === null) return;
        try {
          await ensureBackendPin(pin);
          status = await invoke<McpmStatus>("sinaps_mcpm_rotate_token", { pin });
          hooks?.setFlash(t("Token changed"));
        } catch (e) {
          hooks?.setFlash(pinErrorText(e));
        }
      }
      return;
    case "mcpm-copy":
    case "mcpm-copy-token": {
      const s = snippets(st?.port ?? port).find((x) => x.id === btn.dataset.id);
      if (!s) return;
      let token = PLACEHOLDER;
      if (act === "mcpm-copy-token") {
        if (!window.confirm(t("The copied text will contain the MCP token. Anyone with it can ask to run commands on your machines (dangerous ones still need your approval). Continue?"))) return;
        const pin = await askPinValue(t("Copying the MCP token"));
        if (pin === null) return;
        try {
          await ensureBackendPin(pin);
          // Backend memeriksa PIN lagi dan membuat token khusus untuk klien ini.
          token = await invoke<string>("sinaps_mcpm_token", { pin });
        } catch (e) {
          hooks?.setFlash(pinErrorText(e));
          return;
        }
      }
      try {
        await navigator.clipboard.writeText(s.body.split("{TOKEN}").join(token));
        hooks?.setFlash(act === "mcpm-copy-token" ? t("Copied with the token. Do not paste it into an AI chat.") : t("Copied"));
      } catch (e) {
        hooks?.setFlash(`${t("Could not copy to the clipboard")}: ${String(e)}`);
      }
      return;
    }
  }
}

function renderModal(): void {
  const now = Date.now();
  cards = cards.filter((c) => c.expiresAtMs > now);
  if (!cards.length) {
    modalEl?.remove();
    modalEl = null;
    return;
  }
  if (!modalEl) {
    modalEl = document.createElement("div");
    modalEl.className = "sx-modal sx-mcpm";
    modalEl.setAttribute("role", "dialog");
    modalEl.setAttribute("aria-modal", "true");
    modalEl.addEventListener("click", (ev) => void onModalClick(ev));
    document.body.appendChild(modalEl);
  }
  modalEl.innerHTML = `<div class="sx-modal-card">
    <h3 class="sx-h">${tHtml("CLI agent wants to run a command")}</h3>
    ${cards
      .map(
        (c) => `<div class="sx-approval">
        <div class="sx-note-t">${escapeHtml(c.client)} (MCP) → ${escapeHtml(c.machine)} ${c.dangerous ? `<span class="sx-tag bad">${tHtml("Dangerous")}</span>` : `<span class="sx-tag">${tHtml("Run")}</span>`}</div>
        <pre class="sx-ssh-log">${escapeHtml(c.summary)}</pre>
        <p class="sx-muted">${tHtml("Denied automatically at")} ${escapeHtml(new Date(c.expiresAtMs).toLocaleTimeString(dateLocale()))}</p>
        <div class="sx-row">
          <button class="sx-btn sx-primary" data-mcpm-answer="allow_once" data-id="${escapeHtml(c.id)}">${tHtml("Allow once")}</button>
          ${c.allowSession ? `<button class="sx-btn" data-mcpm-answer="allow_session" data-id="${escapeHtml(c.id)}">${tHtml("Allow for this session")}</button>` : ""}
          <button class="sx-btn sx-danger" data-mcpm-answer="deny" data-id="${escapeHtml(c.id)}">${tHtml("Deny")}</button>
        </div>
      </div>`,
      )
      .join("")}
  </div>`;
}

async function onModalClick(ev: Event): Promise<void> {
  const btn = (ev.target as HTMLElement).closest<HTMLElement>("[data-mcpm-answer]");
  if (!btn) return;
  const id = btn.dataset.id ?? "";
  const decision = btn.dataset.mcpmAnswer ?? "deny";
  const c = cards.find((x) => x.id === id);
  if (!c) return;
  if (decision !== "deny" && c.dangerous && !(await confirmApprovalPin(id, c.summary, (m) => hooks?.setFlash(m)))) return;
  try {
    await invoke<boolean>("sinaps_mcpm_answer", { id, decision });
  } catch (e) {
    hooks?.setFlash(String(e));
  }
  cards = cards.filter((x) => x.id !== id);
  renderModal();
}

/** Dipanggil sekali dari init hub. Kartu tetap muncul walau panel Hub tertutup. */
export async function initMcpmApprovals(h: McpmHooks): Promise<void> {
  hooks = h;
  await listen<MachineCard>("sinaps-machine-approval", (event) => {
    const c = event.payload;
    if (!cards.some((x) => x.id === c.id)) cards.push(c);
    h.notify(t("Machine command needs approval"), `${c.client} → ${c.machine}`);
    renderModal();
  });
  await listen<{ id: string }>("sinaps-machine-approval-done", (event) => {
    cards = cards.filter((x) => x.id !== event.payload.id);
    renderModal();
  });
  try {
    for (const c of await invoke<MachineCard[]>("sinaps_mcpm_approvals")) {
      if (!cards.some((x) => x.id === c.id)) cards.push(c);
    }
    renderModal();
  } catch {
    /* jendela lain atau backend lama: tidak ada kartu */
  }
  window.setInterval(() => {
    if (cards.length) renderModal();
  }, 15_000);
}
