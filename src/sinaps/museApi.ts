// Sinaps Hub Gelombang K: kartu "API Muse" di Hub (Perangkat).
// Endpoint OpenAI-compatible dari akun Muse yang login di app. Bawaan MATI, satu sakelar.
// Dengar di 127.0.0.1 (opsional juga IP tailnet). API key per klien: teks key hanya tampil sekali
// saat dibuat (butuh PIN backend); yang disimpan backend hanya hash.
import { invoke } from "./invoke-i18n";
import { dateLocale, escapeHtml, t, tHtml } from "../i18n";
import { hasPin, verifyPin } from "./store";

type BindMode = "loopback" | "tailnet";

interface KeyView {
  id: string;
  label: string;
  prefix: string;
  createdMs: number;
  lastUsedMs: number;
}

interface LogEntry {
  atMs: number;
  keyId: string;
  endpoint: string;
  account: string;
  status: string;
  ms: number;
}

export interface MuseApiStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  bind: BindMode;
  endpoints: string[];
  lastError: string | null;
  excludedAccounts: string[];
  maxParallelTotal: number;
  maxParallelPerAccount: number;
  toolEmulation: boolean;
  keys: KeyView[];
  accounts: { id: string; label: string }[];
  inFlight: number;
  log: LogEntry[];
}

export interface MuseApiHooks {
  setFlash: (msg: string) => void;
  render: () => void;
}

let status: MuseApiStatus | null = null;
let hooks: MuseApiHooks | null = null;
/** Key baru yang baru dibuat: tampil sekali, hilang saat kartu ditutup/dirender ulang dua kali. */
let freshKey: { id: string; text: string } | null = null;

export function initMuseApi(h: MuseApiHooks): void {
  hooks = h;
}

export async function loadMuseApiStatus(): Promise<void> {
  try {
    status = await invoke<MuseApiStatus>("sinaps_museapi_status");
  } catch {
    status = null;
  }
}

async function askPin(reason: string): Promise<string | null> {
  if (!hasPin()) {
    hooks?.setFlash(t("Set a 6-digit PIN in Security first."));
    return null;
  }
  const pin = window.prompt(`${reason}\n${t("Enter your 6-digit PIN")}`) ?? "";
  if (!pin) return null;
  if (!(await verifyPin(pin))) {
    hooks?.setFlash(t("Wrong PIN"));
    return null;
  }
  return pin;
}

function errText(e: unknown): string {
  const m = String(e);
  if (m.includes("MCPM_PIN_LOCKED")) return t("Too many wrong PINs. Wait a minute and try again.");
  if (m.includes("MCPM_PIN_WRONG")) return t("Wrong PIN");
  if (m.includes("MCPM_PIN_NOT_SET")) return t("Set a 6-digit PIN in Security first.");
  if (m.includes("MUSEAPI_BAD_PORT")) return t("Port must be between 1024 and 65535.");
  if (m.includes("MUSEAPI_TOO_MANY_KEYS")) return t("Too many API keys. Revoke one first.");
  return m;
}

function baseUrl(st: MuseApiStatus): string {
  return st.endpoints[0] ?? `http://127.0.0.1:${st.port}/v1`;
}

function snippets(st: MuseApiStatus): { label: string; body: string }[] {
  const url = baseUrl(st);
  return [
    { label: "curl", body: `curl ${url}/chat/completions \\\n  -H "Authorization: Bearer $SINAPS_MUSE_KEY" -H "Content-Type: application/json" \\\n  -d '{"model":"muse","messages":[{"role":"user","content":"Halo"}]}'` },
    { label: "OpenAI SDK (Python)", body: `from openai import OpenAI\nclient = OpenAI(base_url="${url}", api_key=os.environ["SINAPS_MUSE_KEY"])\nprint(client.chat.completions.create(model="muse", messages=[{"role":"user","content":"Halo"}]).choices[0].message.content)` },
    { label: "Codex CLI (~/.codex/config.toml)", body: `[model_providers.sinaps_muse]\nname = "Sinaps Muse"\nbase_url = "${url}"\nenv_key = "SINAPS_MUSE_KEY"\nwire_api = "responses"` },
  ];
}

/** Isi kartu (dibungkus `card()` di hub.ts). */
export function museApiCardBody(isAndroid: boolean): string {
  const st = status;
  if (!st) {
    return `<p class="sx-muted">${tHtml("Status not checked yet.")}</p><div class="sx-row"><button class="sx-btn" data-act="museapi-refresh">${tHtml("Check status")}</button></div>`;
  }
  const state = st.running ? tHtml("running") : st.enabled ? tHtml("not running") : tHtml("off");
  const accs = st.accounts
    .map((a) => `<label class="sx-check"><input type="checkbox" data-museapi-acc="${escapeHtml(a.id)}" ${st.excludedAccounts.includes(a.id) ? "" : "checked"}/> ${escapeHtml(a.label)}</label>`)
    .join("");
  const keys = st.keys
    .map(
      (k) => `<div class="sx-row"><span><b>${escapeHtml(k.label || k.prefix)}</b> <span class="sx-muted">${escapeHtml(k.prefix)}… · ${escapeHtml(k.lastUsedMs ? `${t("last used")} ${new Date(k.lastUsedMs).toLocaleString(dateLocale())}` : t("never used"))}</span></span>
        <button class="sx-btn" data-act="museapi-rotate" data-id="${escapeHtml(k.id)}">${tHtml("Change key")}</button>
        <button class="sx-btn sx-danger" data-act="museapi-revoke" data-id="${escapeHtml(k.id)}">${tHtml("Revoke")}</button></div>`,
    )
    .join("");
  const fresh = freshKey
    ? `<div class="sx-note"><p>${tHtml("New key (shown only now, copy it):")}</p><pre class="sx-ssh-log">${escapeHtml(freshKey.text)}</pre><div class="sx-row"><button class="sx-btn" data-act="museapi-copy-fresh">${tHtml("Copy")}</button><button class="sx-btn" data-act="museapi-hide-fresh">${tHtml("Done")}</button></div></div>`
    : "";
  const log = st.log
    .slice(0, 15)
    .map((l) => `<div class="sx-muted">${escapeHtml(new Date(l.atMs).toLocaleTimeString(dateLocale()))} · ${escapeHtml(l.endpoint)} · ${escapeHtml(l.account || "-")} · ${escapeHtml(l.status)} · ${l.ms} ms</div>`)
    .join("");
  const snip = snippets(st)
    .map((s) => `<details class="sx-mc"><summary>${escapeHtml(s.label)}</summary><pre class="sx-ssh-log">${escapeHtml(s.body)}</pre></details>`)
    .join("");
  return `<p class="sx-muted">${tHtml("Use the signed-in Muse accounts as an OpenAI-compatible API (chat, responses, images, video) for apps and CLI agents on this device.")}${isAndroid ? ` ${tHtml("On Android it works while Sinaps Hub is open or its foreground service is running.")}` : ""}</p>
    <p>${tHtml("Status")}: <b>${state}</b> · ${escapeHtml(st.endpoints.join(" · ") || baseUrl(st))} · ${tHtml("running now")}: ${st.inFlight}${st.lastError ? ` · <span class="sx-warn-text">${escapeHtml(errText(st.lastError))}</span>` : ""}</p>
    <div class="sx-row">
      <label class="sx-muted" for="museapi-port">${tHtml("Port")}</label>
      <input id="museapi-port" class="sx-input sx-narrow" type="number" min="1024" max="65535" value="${st.port}"/>
      <select id="museapi-bind" class="sx-select">
        <option value="loopback" ${st.bind === "loopback" ? "selected" : ""}>${tHtml("This device only (127.0.0.1)")}</option>
        <option value="tailnet" ${st.bind === "tailnet" ? "selected" : ""}>${tHtml("This device + my Tailscale network")}</option>
      </select>
    </div>
    <div class="sx-row">
      <label class="sx-muted" for="museapi-total">${tHtml("Parallel requests total (0 = no limit)")}</label>
      <input id="museapi-total" class="sx-input sx-narrow" type="number" min="0" max="256" value="${st.maxParallelTotal}"/>
      <label class="sx-muted" for="museapi-per">${tHtml("Per account (0 = no limit)")}</label>
      <input id="museapi-per" class="sx-input sx-narrow" type="number" min="0" max="16" value="${st.maxParallelPerAccount}"/>
    </div>
    <label class="sx-check"><input id="museapi-tools" type="checkbox" ${st.toolEmulation ? "checked" : ""}/> ${tHtml("Tool calling (emulated through the prompt)")}</label>
    <p class="sx-muted">${tHtml("Muse accounts the API may use (all signed-in accounts by default):")}</p>
    <div class="sx-checks">${accs || `<span class="sx-muted">${tHtml("No signed-in Muse account")}</span>`}</div>
    <div class="sx-row">
      <button class="sx-btn" data-act="museapi-save">${tHtml("Save")}</button>
      ${st.enabled ? `<button class="sx-btn sx-danger" data-act="museapi-off">${tHtml("Turn off")}</button>` : `<button class="sx-btn sx-primary" data-act="museapi-on">${tHtml("Turn on")}</button>`}
      <button class="sx-btn" data-act="museapi-refresh">${tHtml("Check status")}</button>
    </div>
    <h4 class="sx-h">${tHtml("API keys (one per app/client)")}</h4>
    ${keys || `<p class="sx-muted">${tHtml("No API key yet.")}</p>`}
    <div class="sx-row"><input id="museapi-key-label" class="sx-input" maxlength="40" placeholder="${tHtml("Key name, e.g. Codex laptop")}"/><button class="sx-btn" data-act="museapi-new-key">${tHtml("Create key (PIN)")}</button></div>
    ${fresh}
    <details class="sx-mc"><summary>${tHtml("Client settings")}</summary>${snip}</details>
    <details class="sx-mc"><summary>${tHtml("Recent requests (no prompt content)")}</summary>${log || `<p class="sx-muted">${tHtml("Nothing yet")}</p>`}</details>`;
}

function readInputs(enabled: boolean) {
  const st = status;
  const num = (id: string, d: number) => {
    const v = Number((document.getElementById(id) as HTMLInputElement | null)?.value);
    return Number.isFinite(v) ? Math.trunc(v) : d;
  };
  const excluded = [...document.querySelectorAll<HTMLInputElement>("[data-museapi-acc]")].filter((el) => !el.checked).map((el) => el.dataset.museapiAcc ?? "");
  return {
    enabled,
    port: num("museapi-port", st?.port ?? 19744),
    bind: ((document.getElementById("museapi-bind") as HTMLSelectElement | null)?.value || st?.bind || "loopback") as BindMode,
    excludedAccounts: excluded,
    maxParallelTotal: Math.max(0, num("museapi-total", st?.maxParallelTotal ?? 0)),
    maxParallelPerAccount: Math.max(0, num("museapi-per", st?.maxParallelPerAccount ?? 0)),
    toolEmulation: (document.getElementById("museapi-tools") as HTMLInputElement | null)?.checked ?? st?.toolEmulation ?? true,
  };
}

export async function onMuseApiAction(act: string, btn: HTMLElement): Promise<void> {
  const apply = async (enabled: boolean) => {
    const input = readInputs(enabled);
    if (input.port < 1024 || input.port > 65535) {
      hooks?.setFlash(t("Port must be between 1024 and 65535."));
      return;
    }
    try {
      status = await invoke<MuseApiStatus>("sinaps_museapi_apply", { input });
      if (enabled && !status.running) hooks?.setFlash(status.lastError ? errText(status.lastError) : t("The server did not start."));
    } catch (e) {
      hooks?.setFlash(errText(e));
    }
  };
  switch (act) {
    case "museapi-refresh":
      await loadMuseApiStatus();
      return;
    case "museapi-on":
      await apply(true);
      return;
    case "museapi-off":
      await apply(false);
      return;
    case "museapi-save":
      await apply(status?.enabled ?? false);
      return;
    case "museapi-new-key": {
      const label = (document.getElementById("museapi-key-label") as HTMLInputElement | null)?.value.trim() ?? "";
      const pin = await askPin(t("Creating a Muse API key"));
      if (pin === null) return;
      try {
        const text = await invoke<string>("sinaps_museapi_create_key", { pin, label });
        await loadMuseApiStatus();
        freshKey = { id: status?.keys.at(-1)?.id ?? "", text };
      } catch (e) {
        hooks?.setFlash(errText(e));
      }
      return;
    }
    case "museapi-rotate": {
      const id = btn.dataset.id ?? "";
      if (!window.confirm(t("Change this key? Apps using the old key stop working until you paste the new one."))) return;
      const pin = await askPin(t("Changing a Muse API key"));
      if (pin === null) return;
      try {
        const text = await invoke<string>("sinaps_museapi_rotate_key", { pin, id });
        freshKey = { id, text };
        await loadMuseApiStatus();
      } catch (e) {
        hooks?.setFlash(errText(e));
      }
      return;
    }
    case "museapi-revoke": {
      const id = btn.dataset.id ?? "";
      if (!window.confirm(t("Revoke this key? Apps using it stop working."))) return;
      try {
        await invoke<boolean>("sinaps_museapi_revoke_key", { id });
        if (freshKey?.id === id) freshKey = null;
        await loadMuseApiStatus();
      } catch (e) {
        hooks?.setFlash(errText(e));
      }
      return;
    }
    case "museapi-copy-fresh":
      if (!freshKey) return;
      try {
        await navigator.clipboard.writeText(freshKey.text);
        hooks?.setFlash(t("Copied. Do not paste it into an AI chat."));
      } catch (e) {
        hooks?.setFlash(`${t("Could not copy to the clipboard")}: ${String(e)}`);
      }
      return;
    case "museapi-hide-fresh":
      freshKey = null;
      return;
  }
}
