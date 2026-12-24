// Sinaps Hub Gelombang K: layar "Master" — satu kolom chat, banyak AI di belakangnya.
// Anggota (urutan = prioritas): akun Muse (API internal tanpa key), preset AI lewat API, agen CLI.
// Rotasi otomatis saat kuota/429/sibuk/error/timeout/sesi keluar/jawaban kosong; riwayat dibawa.
// Ganti model: /pakai x, /model x, /auto, "pakai gemini ya", atau pemilih di atas.
// AI per akun tetap berdiri sendiri seperti biasa; Master hanya memakai mereka.
import { invoke } from "./invoke-i18n";
import { listen } from "@tauri-apps/api/event";
import { dateLocale, escapeHtml, getLanguage, t, tHtml } from "../i18n";
import { cycleAgentIndex, modelPanelOptions, pickSelectedAgent, swipeDirection } from "./masterSwipe";
import { skeletonListHtml } from "./skeleton";
import { ICON_MIC, ICON_PLUS_FILE, ICON_SEND_ARROW, bindComposerMorph, composerAction, startVoiceNoteNative } from "./composer";
import { collectAiSetups } from "./aiSetup";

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

export interface MasterAgentAvatar {
  url: string;
  video: string;
  moving: boolean;
}

export interface MasterHooks {
  setFlash: (msg: string) => void;
  render: () => void;
  /** Avatar nyata agent (akun Muse); null = inisial. */
  agentAvatar?: (memberId: string) => MasterAgentAvatar | null;
  /** Mode Privasi companion: foto disembunyikan jadi inisial. */
  privacyMode?: () => boolean;
}

let view: MasterView | null = null;
let hooks: MasterHooks | null = null;
let partial = "";
let sending = false;
let showMembers = false;
let showProfileSheet = false;
let selectedAgentId: string | null = (() => {
  try { return localStorage.getItem("sinaps.master.agentId"); } catch { return null; }
})();
let swipeSuppressClickUntil = 0;
// Master per kartu (Amaan 24 Des): tiap kartu riwayat/anggota terpisah.
let currentMasterId: string | null = null;
let masterDraft = "";
let masterFiles: Array<{ name: string; text: string }> = [];
let stopVoiceNote: (() => void) | null = null;
export function setMasterId(id: string | null): void {
  if (id !== currentMasterId) { currentMasterId = id; view = null; masterDraft = ""; showProfileSheet = false; }
}
export function getMasterId(): string | null { return currentMasterId; }

function saveSelectedAgent(id: string): void {
  selectedAgentId = id;
  try { localStorage.setItem("sinaps.master.agentId", id); } catch { /* abaikan */ }
}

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
    view = await invoke<MasterView>("sinaps_master_state", { masterId: currentMasterId });
  } catch {
    view = null;
  }
}

function kindText(k: MemberKind): string {
  return k === "muse_account" ? t("Muse account") : k === "api_agent" ? t("AI via API") : t("CLI agent");
}

/** Chat Master bersih sama chat pribadi: avatar siapa bertindak + pill + status.
 * Tap profil membuka lembar profil: swipe agent, deskripsi, Pilih Model. */
function masterStage(v: MasterView): string {
  const lockedQuery = v.mode.type === "locked" ? v.mode.query : null;
  const agent = pickSelectedAgent(v.members, selectedAgentId, lockedQuery);
  if (!agent) {
    return `<div class="sx-master-stage is-empty"><p class="sx-muted">${tHtml("No members yet")}</p></div>`;
  }
  const enabled = v.members.filter((m) => m.enabled);
  const many = enabled.length > 1;
  const privacy = hooks?.privacyMode?.() ?? false;
  const av = privacy ? null : hooks?.agentAvatar?.(agent.id) ?? null;
  const initial = Array.from(agent.label.trim())[0]?.toUpperCase() || "A";
  const avatarInner = av?.url
    ? `<img class="sinaps-av-img" src="${escapeHtml(av.url)}" alt="" draggable="false"${av.video ? ` data-av-video="${escapeHtml(av.video)}"` : ""} />`
    : `<span class="sx-master-initial" aria-hidden="true">${escapeHtml(initial)}</span>`;
  const lockedToAgent = v.mode.type === "locked" && v.mode.query === agent.id;
  const status = lockedToAgent
    ? t("{0} is using the computer", agent.label)
    : t("{0} is next in the rotation", agent.label);
  const opts = modelPanelOptions(agent, v.mode);
  const sheet = showProfileSheet
    ? `<div class="sx-master-sheet" role="dialog" aria-label="${tHtml("Master")}">
        <div class="sx-row sx-master-model-head">
          <b>${tHtml("Master")}</b>
          <button class="sx-icon-btn" data-act="master-model-close" aria-label="${tHtml("Close model panel")}">&#x2715;</button>
        </div>
        <p class="sx-muted">${tHtml("One workspace, agents take turns acting. Not a group chat.")}</p>
        <div class="sx-master-stage" data-master-stage>
          <button class="sx-master-arrow" data-act="master-prev" ${many ? "" : "disabled"} aria-label="${tHtml("Previous agent")}">&#8249;</button>
          <div class="sx-master-avatar-wrap">
            <span class="sx-master-avatar">${avatarInner}</span>
            <span class="sx-master-name-pill">${escapeHtml(agent.label)}</span>
          </div>
          <button class="sx-master-arrow" data-act="master-next" ${many ? "" : "disabled"} aria-label="${tHtml("Next agent")}">&#8250;</button>
          <p class="sx-master-status">${escapeHtml(status)} · ${escapeHtml(kindText(agent.kind))} · ${escapeHtml(agent.platform)}${agent.model ? ` · ${escapeHtml(agent.model)}` : ""}</p>
          <div class="sx-master-dots" aria-hidden="true">${enabled.map((m) => `<span class="${m.id === agent.id ? "is-active" : ""}"></span>`).join("")}</div>
        </div>
        <div class="sx-master-model-panel" aria-label="${tHtml("Choose model")}">
          <b>${tHtml("Choose model")}</b>
          <p class="sx-muted">${tHtml("Model for {0}", escapeHtml(agent.label))}</p>
          ${opts.map((o) => o.id === "auto"
            ? `<button class="sx-master-model-opt ${o.selected ? "is-selected" : ""}" data-act="master-model-auto" aria-pressed="${o.selected}"><span><b>${tHtml("Automatic (rotate)")}</b><small>${tHtml("Automatic rotation across active agents")}</small></span><span class="sx-master-radio" aria-hidden="true"></span></button>`
            : `<button class="sx-master-model-opt ${o.selected ? "is-selected" : ""}" data-act="master-model-lock" aria-pressed="${o.selected}"><span><b>${escapeHtml(agent.label)}${o.model ? ` · ${escapeHtml(o.model)}` : ""}</b><small>${o.model ? tHtml("This agent only") : tHtml("No model reported by this agent")}</small></span><span class="sx-master-radio" aria-hidden="true"></span></button>`).join("")}
        </div>
      </div>`
    : "";
  return `<div class="sx-master-stage cmp-presence-ringkas" data-master-stage>
    <button class="sx-master-avatar" data-act="master-avatar" aria-haspopup="dialog" aria-expanded="${showProfileSheet}" title="${tHtml("Tap the profile to arrange")}" aria-label="${escapeHtml(agent.label)} — ${tHtml("Tap the profile to arrange")}">
      ${avatarInner}
    </button>
    <span class="sx-master-name-pill">${escapeHtml(agent.label)}</span>
    ${sheet}
  </div>`;
}

/** Swipe kiri/kanan pada panggung avatar mengganti agent. Dipanggil hub sesudah render. */
export function bindMasterStage(root: ParentNode): void {
  bindComposerMorph(
    root.querySelector<HTMLTextAreaElement>("#master-input"),
    root.querySelector<HTMLElement>("#master-vn-btn"),
    root.querySelector<HTMLElement>("[data-act=\"master-send\"]"),
    () => masterFiles.length > 0,
  );
  const fileInput = root.querySelector<HTMLInputElement>("#master-file-input");
  if (fileInput && fileInput.dataset.bound !== "1") {
    fileInput.dataset.bound = "1";
    fileInput.addEventListener("change", async () => {
      for (const f of [...(fileInput.files ?? [])].slice(0, 6)) {
        const text = f.size <= 200_000 ? await f.text().catch(() => "") : "";
        masterFiles = [...masterFiles, { name: f.name, text }];
      }
      hooks?.render();
    });
  }
  const stage = root.querySelector<HTMLElement>("[data-master-stage]");
  if (!stage || stage.dataset.bound === "1") return;
  stage.dataset.bound = "1";
  let startX = 0;
  let startY = 0;
  stage.addEventListener("pointerdown", (ev) => {
    startX = ev.clientX;
    startY = ev.clientY;
  });
  stage.addEventListener("pointerup", (ev) => {
    const dir = swipeDirection(ev.clientX - startX, ev.clientY - startY);
    if (!dir || !view) return;
    swipeSuppressClickUntil = Date.now() + 350;
    void switchAgent(dir).then(() => hooks?.render());
  });
}

async function switchAgent(dir: 1 | -1): Promise<void> {
  if (!view) return;
  const lockedQuery = view.mode.type === "locked" ? view.mode.query : null;
  const current = pickSelectedAgent(view.members, selectedAgentId, lockedQuery);
  const curIdx = current ? view.members.indexOf(current) : -1;
  const nextIdx = cycleAgentIndex(view.members, curIdx, dir);
  const next = nextIdx >= 0 ? view.members[nextIdx] : undefined;
  if (!next || next.id === current?.id) return;
  saveSelectedAgent(next.id);
  // Ganti agent = agent itu yang memakai komputer: kunci mode ke agent tersebut.
  view = await invoke<MasterView>("sinaps_master_set_mode", { masterId: currentMasterId, query: next.id });
}

export function masterPage(): string {
  const v = view;
  if (!v) {
    return `<section class="sx-master-full">${skeletonListHtml(4)}<div class="sx-row"><button class="sx-btn" data-act="master-refresh">${tHtml("Refresh")}</button></div></section>`;
  }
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
  return `<section class="sx-master-full">${masterStage(v)}
    <div class="sx-row">
      <button class="sx-btn" data-act="master-members">${showMembers ? tHtml("Hide members") : tHtml("Members")} (${v.members.filter((m) => m.enabled).length})</button>
      <button class="sx-btn sx-danger" data-act="master-clear">${tHtml("Clear chat")}</button>
    </div>
    ${showMembers ? `<div class="sx-master-members">${members || `<p class="sx-muted">${tHtml("No members yet")}</p>`}<p class="sx-muted">${tHtml("AI web pages (ChatGPT/Gemini/Claude websites) are not Master members yet.")}</p></div>` : ""}
    <div class="sx-master-log" id="master-log">${msgs || `<div class="sx-empty">${tHtml("Start chatting")}</div>`}
      ${busy ? `<div class="sx-master-msg is-ai"><div class="sx-muted">${tHtml("Answering…")}</div><div class="sx-pre" id="master-partial">${escapeHtml(partial)}</div></div>` : ""}
    </div>
    ${masterFiles.length ? `<div class="sx-composer-files">${masterFiles.map((f, i) => `<span class="sx-file-chip">${escapeHtml(f.name)}<button type="button" data-act="master-file-remove" data-id="${i}" aria-label="Hapus file">×</button></span>`).join("")}</div>` : ""}
    <div class="sx-composer">
      <input id="master-file-input" type="file" multiple hidden />
      <button id="master-attach-btn" class="sx-composer-btn" type="button" data-act="master-attach" aria-label="Tambah file" title="Tambah file" ${busy ? "disabled" : ""}>${ICON_PLUS_FILE}</button>
      <textarea id="master-input" class="sx-textarea" rows="1" maxlength="20000" placeholder="${tHtml("Message to Master")}" ${busy ? "disabled" : ""}>${escapeHtml(masterDraft)}</textarea>
      <button id="master-vn-btn" class="sx-composer-btn sx-vn-btn" type="button" data-act="master-vn" aria-label="VN" title="VN" ${busy ? "disabled" : ""} ${composerAction(masterDraft, masterFiles.length > 0) === "vn" ? "" : "hidden"}>${ICON_MIC}</button>
      <button class="sx-composer-btn sx-send-btn" data-act="master-send" aria-label="${tHtml("Send")}" title="${tHtml("Send")}" ${busy ? "disabled" : ""} ${composerAction(masterDraft, masterFiles.length > 0) === "send" ? "" : "hidden"}>${ICON_SEND_ARROW}</button>
    </div>
  </section>`;
}

async function saveMembers(order: string[]): Promise<void> {
  const disabled = [...document.querySelectorAll<HTMLInputElement>("[data-master-member]")].filter((el) => !el.checked).map((el) => el.dataset.masterMember ?? "");
  view = await invoke<MasterView>("sinaps_master_set_members", { masterId: currentMasterId, order, disabled });
}

export async function onMasterAction(act: string, btn: HTMLElement): Promise<void> {
  const draftEl = document.getElementById("master-input") as HTMLTextAreaElement | null;
  if (draftEl && act !== "master-send") masterDraft = draftEl.value;
  const v = view;
  switch (act) {
    case "master-refresh":
      await loadMaster();
      return;
    case "master-members":
      showMembers = !showMembers;
      return;
    case "master-prev":
      await switchAgent(-1);
      return;
    case "master-next":
      await switchAgent(1);
      return;
    case "master-avatar":
      if (Date.now() < swipeSuppressClickUntil) return;
      showProfileSheet = !showProfileSheet;
      return;
    case "master-model-close":
      showProfileSheet = false;
      return;
    case "master-model-auto":
      view = await invoke<MasterView>("sinaps_master_set_mode", { masterId: currentMasterId, query: null });
      showProfileSheet = false;
      return;
    case "master-model-lock": {
      if (!v) return;
      const lockedQuery = v.mode.type === "locked" ? v.mode.query : null;
      const agent = pickSelectedAgent(v.members, selectedAgentId, lockedQuery);
      if (!agent) return;
      saveSelectedAgent(agent.id);
      view = await invoke<MasterView>("sinaps_master_set_mode", { masterId: currentMasterId, query: agent.id });
      showProfileSheet = false;
      return;
    }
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
    case "master-attach":
      document.getElementById("master-file-input")?.click();
      return;
    case "master-file-remove":
      masterFiles = masterFiles.filter((_, i) => i !== Number(btn.dataset.id));
      return;
    case "master-vn": {
      if (stopVoiceNote) { stopVoiceNote(); stopVoiceNote = null; return; }
      const stop = startVoiceNoteNative({
        lang: getLanguage() === "id" ? "id-ID" : "en-US",
        onText: (text) => { masterDraft = masterDraft ? `${masterDraft} ${text}` : text; hooks?.render(); },
        onError: () => hooks?.setFlash("VN gagal di perangkat ini, ketik saja."),
        onEnd: () => { stopVoiceNote = null; },
      });
      if (!stop) { hooks?.setFlash("VN belum didukung di perangkat ini, ketik saja."); return; }
      stopVoiceNote = stop;
      hooks?.setFlash("Merekam VN… ketuk mic lagi buat berhenti.");
      return;
    }
    case "master-clear":
      if (!window.confirm(t("Clear the Master chat history?"))) return;
      view = await invoke<MasterView>("sinaps_master_clear", { masterId: currentMasterId });
      return;
    case "master-send": {
      const input = document.getElementById("master-input") as HTMLTextAreaElement | null;
      const base = input?.value.trim() ?? "";
      const attachBlock = masterFiles.map((f) => `[File: ${f.name}]${f.text ? `\n${f.text.slice(0, 8000)}` : ""}`).join("\n\n");
      const text = [base, attachBlock].filter(Boolean).join("\n\n");
      if (!text || sending) return;
      masterDraft = "";
      masterFiles = [];
      sending = true;
      partial = "";
      if (view) view.history = [...view.history, { role: "user", text, atMs: Date.now() }];
      hooks?.render();
      try {
        view = await invoke<MasterView>("sinaps_master_send", { masterId: currentMasterId, text, lang: getLanguage(), setups: collectAiSetups() });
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
    view = await invoke<MasterView>("sinaps_master_set_mode", { masterId: currentMasterId, query: q || null });
    return true;
  }
  if (el.dataset.masterMember !== undefined && view) {
    await saveMembers(view.members.map((m) => m.id));
    return true;
  }
  return false;
}

/** Pilihan anggota dari alur Buat Master: yang dipilih aktif, sisanya nonaktif. */
export async function setMasterMembersSelection(selected: string[], all: string[]): Promise<void> {
  const disabled = all.filter((id) => !selected.includes(id));
  view = await invoke<MasterView>("sinaps_master_set_members", { masterId: currentMasterId, order: selected, disabled });
}
