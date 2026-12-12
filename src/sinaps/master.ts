// Sinaps Hub Gelombang K: layar "Master" — satu kolom chat, banyak AI di belakangnya.
// Anggota (urutan = prioritas): akun Muse (API internal tanpa key), preset AI lewat API, agen CLI.
// Rotasi otomatis saat kuota/429/sibuk/error/timeout/sesi keluar/jawaban kosong; riwayat dibawa.
// Ganti model: /pakai x, /model x, /auto, "pakai gemini ya", atau pemilih di atas.
// AI per akun tetap berdiri sendiri seperti biasa; Master hanya memakai mereka.
import { invoke } from "./invoke-i18n";
import { listen } from "@tauri-apps/api/event";
import { dateLocale, escapeHtml, getLanguage, t, tHtml } from "../i18n";

type MemberKind = "muse_account" | "api_agent" | "cli_agent";

interface Member {
  id: string;
  kind: MemberKind;
  label: string;
  platform: string;
  model: string;
  enabled: boolean;
}

interface Msg {
  role: "user" | "assistant" | "system";
  text: string;
  memberId?: string;
  memberLabel?: string;
  model?: string;
  note?: string;
  atMs: number;
}

type Mode = { type: "auto" } | { type: "locked"; query: string };

interface MasterView {
  members: Member[];
  mode: Mode;
  history: Msg[];
  busy: boolean;
}

export interface MasterHooks {
  setFlash: (msg: string) => void;
  render: () => void;
}

let view: MasterView | null = null;
let hooks: MasterHooks | null = null;
let partial = "";
let sending = false;
let showMembers = false;

export async function initMaster(h: MasterHooks): Promise<void> {
  hooks = h;
  await listen<{ text: string }>("sinaps-master-progress", (ev) => {
    partial = ev.payload.text;
    const el = document.getElementById("master-partial");
    if (el) el.textContent = partial;
  });
}

export async function loadMaster(): Promise<void> {
  try {
    view = await invoke<MasterView>("sinaps_master_state");
  } catch {
    view = null;
  }
}

function kindText(k: MemberKind): string {
  return k === "muse_account" ? t("Muse account") : k === "api_agent" ? t("AI via API") : t("CLI agent");
}

/** Pilihan pemilih model: Otomatis + kata kunci unik per platform/anggota. */
function pickerOptions(members: Member[]): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const m of members.filter((x) => x.enabled)) {
    if (!seen.has(m.platform)) {
      seen.add(m.platform);
      const n = members.filter((x) => x.enabled && x.platform === m.platform).length;
      out.push({ value: m.platform, label: n > 1 ? `${m.platform} (${n})` : m.platform });
    }
  }
  return out;
}

export function masterPage(): string {
  const v = view;
  if (!v) {
    return `<section class="sx-card"><p class="sx-muted">${tHtml("Master is loading…")}</p><div class="sx-row"><button class="sx-btn" data-act="master-refresh">${tHtml("Refresh")}</button></div></section>`;
  }
  const locked = v.mode.type === "locked" ? v.mode.query : "";
  const opts = pickerOptions(v.members);
  const picker = `<select id="master-mode" class="sx-select" aria-label="${tHtml("Model")}">
      <option value="" ${!locked ? "selected" : ""}>${tHtml("Automatic (rotate)")}</option>
      ${opts.map((o) => `<option value="${escapeHtml(o.value)}" ${locked === o.value ? "selected" : ""}>${tHtml("Lock")}: ${escapeHtml(o.label)}</option>`).join("")}
      ${locked && !opts.some((o) => o.value === locked) ? `<option value="${escapeHtml(locked)}" selected>${tHtml("Lock")}: ${escapeHtml(locked)}</option>` : ""}
    </select>`;
  const msgs = v.history
    .map((m) => {
      const time = new Date(m.atMs).toLocaleTimeString(dateLocale());
      if (m.role === "system") return `<div class="sx-master-sys sx-muted">${escapeHtml(m.text)}</div>`;
      if (m.role === "user") return `<div class="sx-master-msg is-user"><div class="sx-pre">${escapeHtml(m.text)}</div><div class="sx-muted">${escapeHtml(time)}</div></div>`;
      return `<div class="sx-master-msg is-ai">
        <div class="sx-note-t"><span class="sx-tag">${escapeHtml(m.memberLabel ?? "AI")}</span> <span class="sx-muted">${escapeHtml(time)}</span></div>
        ${m.note ? `<div class="sx-muted">${escapeHtml(m.note)}</div>` : ""}
        <div class="sx-pre">${escapeHtml(m.text)}</div>
      </div>`;
    })
    .join("");
  const members = v.members
    .map(
      (m, i) => `<div class="sx-row">
        <label class="sx-check"><input type="checkbox" data-master-member="${escapeHtml(m.id)}" ${m.enabled ? "checked" : ""}/> <b>${i + 1}. ${escapeHtml(m.label)}</b></label>
        <span class="sx-muted">${escapeHtml(kindText(m.kind))} · ${escapeHtml(m.platform)}${m.model ? ` · ${escapeHtml(m.model)}` : ""}</span>
        <button class="sx-btn" data-act="master-up" data-id="${escapeHtml(m.id)}" ${i === 0 ? "disabled" : ""} aria-label="${tHtml("Move up")}">↑</button>
        <button class="sx-btn" data-act="master-down" data-id="${escapeHtml(m.id)}" ${i === v.members.length - 1 ? "disabled" : ""} aria-label="${tHtml("Move down")}">↓</button>
      </div>`,
    )
    .join("");
  const busy = sending || v.busy;
  return `<section class="sx-card sx-master">
    <div class="sx-row">
      <h3 class="sx-h">${tHtml("Master")}</h3>
      ${picker}
      <button class="sx-btn" data-act="master-members">${showMembers ? tHtml("Hide members") : tHtml("Members")} (${v.members.filter((m) => m.enabled).length})</button>
      <button class="sx-btn sx-danger" data-act="master-clear">${tHtml("Clear chat")}</button>
    </div>
    <p class="sx-muted">${tHtml("One chat, many AIs behind it. If one runs out of quota, is rate limited, busy, errors, times out, is signed out or answers empty, the next one in the list continues with the same history. Switch with /pakai deepseek, /model claude, /auto, or \"pakai gemini ya\".")}</p>
    ${showMembers ? `<div class="sx-master-members">${members || `<p class="sx-muted">${tHtml("No members yet: sign in to a Muse account or add an AI via API / CLI agent.")}</p>`}<p class="sx-muted">${tHtml("AI web pages (ChatGPT/Gemini/Claude websites) are not Master members yet.")}</p></div>` : ""}
    <div class="sx-master-log" id="master-log">${msgs || `<div class="sx-empty">${tHtml("Start chatting")}</div>`}
      ${busy ? `<div class="sx-master-msg is-ai"><div class="sx-muted">${tHtml("Answering…")}</div><div class="sx-pre" id="master-partial">${escapeHtml(partial)}</div></div>` : ""}
    </div>
    <div class="sx-row">
      <textarea id="master-input" class="sx-textarea" rows="2" maxlength="20000" placeholder="${tHtml("Message to Master")}" ${busy ? "disabled" : ""}></textarea>
      <button class="sx-btn sx-primary" data-act="master-send" ${busy ? "disabled" : ""}>${tHtml("Send")}</button>
    </div>
  </section>`;
}

async function saveMembers(order: string[]): Promise<void> {
  const disabled = [...document.querySelectorAll<HTMLInputElement>("[data-master-member]")].filter((el) => !el.checked).map((el) => el.dataset.masterMember ?? "");
  view = await invoke<MasterView>("sinaps_master_set_members", { order, disabled });
}

export async function onMasterAction(act: string, btn: HTMLElement): Promise<void> {
  const v = view;
  switch (act) {
    case "master-refresh":
      await loadMaster();
      return;
    case "master-members":
      showMembers = !showMembers;
      return;
    case "master-up":
    case "master-down": {
      if (!v) return;
      const order = v.members.map((m) => m.id);
      const i = order.indexOf(btn.dataset.id ?? "");
      const j = act === "master-up" ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= order.length) return;
      [order[i], order[j]] = [order[j], order[i]];
      await saveMembers(order);
      return;
    }
    case "master-clear":
      if (!window.confirm(t("Clear the Master chat history?"))) return;
      view = await invoke<MasterView>("sinaps_master_clear");
      return;
    case "master-send": {
      const input = document.getElementById("master-input") as HTMLTextAreaElement | null;
      const text = input?.value.trim() ?? "";
      if (!text || sending) return;
      sending = true;
      partial = "";
      if (view) view.history = [...view.history, { role: "user", text, atMs: Date.now() }];
      hooks?.render();
      try {
        view = await invoke<MasterView>("sinaps_master_send", { text, lang: getLanguage() });
      } catch (e) {
        const msg = String(e);
        hooks?.setFlash(msg.includes("MASTER_BUSY") ? t("Master is still answering the previous message.") : msg);
        await loadMaster();
      } finally {
        sending = false;
        partial = "";
      }
      return;
    }
  }
}

/** Perubahan pemilih model / centang anggota (dipanggil dari handler `change` hub). */
export async function onMasterChange(el: HTMLElement): Promise<boolean> {
  if (el.id === "master-mode") {
    const q = (el as HTMLSelectElement).value;
    view = await invoke<MasterView>("sinaps_master_set_mode", { query: q || null });
    return true;
  }
  if (el.dataset.masterMember !== undefined && view) {
    await saveMembers(view.members.map((m) => m.id));
    return true;
  }
  return false;
}
