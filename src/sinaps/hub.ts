// Sinaps Hub — tab "Hub": fitur Gelombang B & C yang dibangun di atas perintah backend yang sudah ada.
// Semua aksi memakai perintah Tauri asli (send_direct_message, prewarm_account, switch_account, dst.).
// Tidak ada data contoh / tombol pajangan: kalau sesuatu butuh server atau key yang belum diatur,
// UI menulis "belum diatur" dengan jujur.
import { invoke } from "./invoke-i18n";
import { SKELETON_DELAY_MS, shouldShowSkeleton, skeletonListHtml } from "./skeleton";
import { listen } from "@tauri-apps/api/event";
import { dateLocale, escapeHtml, t, tBackend, tHtml } from "../i18n";
import type {
  AccountKey,
  AccountRecord,
  AiReplyNotificationPayload,
  DirectApprovalRequest,
  GroupChatMessage,
  GroupChatRecord,
  LocalMcpStatus,
  ManagerSnapshot,
} from "../types";
import {
  GALLERY_COUNT,
  avatarOverrideUrl,
  cropToDataUrl,
  galleryAvatar,
  generateAiAvatar,
  getAvatarOverride,
  hydrateAvatars,
  loadImage,
  loadVideo,
  setAvatarOverride,
  startAvatarObserver,
  storeVideoBlob,
} from "./avatar";
import {
  changePin,
  hasPin,
  isValidPinFormat,
  loadJson,
  lockVault,
  saveJson,
  uid,
  unlockVault,
  vaultGet,
  vaultNames,
  vaultSet,
  vaultUnlocked,
  verifyPin,
} from "./store";
import {
  applyKantorMerged,
  buildKantorPart,
  emptyKantorMeta,
  kantorFingerprint,
  otherReactionCount,
  type KantorSyncMeta,
  type KantorSyncPart,
} from "./kantor-sync";
import "./sinaps.css";
import { adbErrorText, openAdbControl } from "./adbControl";
import { relayAddress, relaySetupProblem, validRelayId } from "./relay";
import { isLegacyMemorySite, memoryServerUrl, recallUrl, setMemoryServerUrl } from "./memoryServer";
import { AGENT_CATALOG, customAgentPlan, runtimeCardHtml, type RuntimeState } from "./runtime";
import { cookieGuardHtml, sessionCardHtml, sessionKey, type SessionStatus, type SessionStore } from "./sessionStatus";
import { openSshTerminal, sshErrorText } from "./sshTerminal";
import { TERMUX_SSH_ADDR, TERMUX_SSH_USER, localDeviceHtml, localMachineCardHtml, localMachineName, termuxGuideText, type TermuxStatus } from "./localMachine";
import { initMcpmApprovals, loadMcpmStatus, mcpmCardBody, onMcpmAction } from "./mcpMachines";
import { initMuseApi, loadMuseApiStatus, museApiCardBody, onMuseApiAction } from "./museApi";
import { bindMasterStage, initMaster, loadMaster, masterPage, onMasterAction, onMasterChange, setMasterId, setMasterMembersSelection } from "./master";
import { confirmApprovalPin, ensureAdbUnlocked, promptPin, type AdbKeyStatus } from "./pinGate";
import {
  RuangServerClient,
  buildServerRoomRows,
  RuangServerError,
  SERVER_ROOM_PREFIX,
  memberKeyToAccount,
  mergeCreatedRoom,
  mergeMessages,
  serverMessageNumber,
  serverMessageToChat,
  supabaseBase,
  topicMetaFromServer,
  type RuangSession,
  type ServerMember,
  type ServerMessage,
  type ServerRoom,
  type ServerRoomListRow,
} from "./ruangServer";
import {
  TG_ROOM_PREFIX,
  TG_GENERAL_THREAD,
  TG_MSG_PREFIX,
  TelegramBot,
  TelegramError,
  addTopic,
  checkSetup,
  emptyStore,
  messagesToChat,
  pickBot,
  pollOnce,
  sendOnce,
  tgMessageNumber,
  tgThreadOf,
  toTgReaction,
  validBotToken,
  validChatId,
  type SetupItem,
  type TgStore,
} from "./ruangTelegram";
import { isNetworkErrorText, machineHintKind } from "./humanError";
import { bindSwipeReply, renderTopic, renderTopicList, type RuangCtx, type RuangState, type TopicFilter, type TopicMeta } from "./ruangSinaps";
import { hubBackAction, isRoomChatView, type RoomOrigin } from "./roomNavigation";
import {
  activeLock,
  connectionGuide,
  favoriteRefs,
  fmtSpan,
  liveLease,
  queueOf,
  sanitizeFavorites,
  type LeasesState,
  freshness,
  lostLinks,
  machinesContextLine,
  newReporterToken,
  releaseAllOf,
  releaseMachine,
  reporterInstallText,
  reportSummary,
  sanitizeLocks,
  fmtKb,
  isSandboxAgentKind,
  sandboxIdsFromList,
  validSandboxId,
  type GuideMachine,
  type MachineLock,
  type MachineReport,
} from "./machines";

// ======================= Status & data lokal =======================
type Page =
  | "home"
  | "master"
  | "accounts"
  | "health"
  | "broadcast"
  | "notify"
  | "approvals"
  | "office"
  | "content"
  | "transfer"
  | "stats"
  | "routines"
  | "devices"
  | "security";

interface AccountMeta {
  role?: string;
  employee?: boolean;
  memory?: string;
  autoApprove?: { enabled: boolean; read: boolean; write: boolean; run: boolean };
  /** Akun Muse: punya VM Muse sendiri. undefined = bawaan (aktif untuk Muse). */
  ownVm?: boolean;
  /** Sertakan daftar mesin (tanpa alamat/rahasia) saat mengirim tugas dengan ingatan akun. */
  machineContext?: boolean;
}

interface HubSettings {
  autoSwitchOnQuota: boolean;
  tokenRefresh: boolean;
  emergencyStop: boolean;
  pinForSensitive: boolean;
}

interface NotifyItem {
  id: string;
  at: number;
  kind: string;
  title: string;
  body: string;
  providerId?: string | null;
  uuid?: string | null;
  groupId?: string | null;
  read: boolean;
}

interface ApprovalLog {
  at: number;
  account: string;
  summary: string;
  decision: string;
  auto: boolean;
}

interface TaskItem {
  id: string;
  code: string;
  title: string;
  detail: string;
  assignee: AccountKey | null;
  status: "queued" | "doing" | "done";
  sentAt?: number;
  doneAt?: number;
  reply?: string;
  error?: string;
  createdAt?: number;
}

type ContentStage = "idea" | "script" | "review" | "ready" | "posted";
interface ContentItem {
  id: string;
  title: string;
  body: string;
  tags: string;
  stage: ContentStage;
  note?: string;
  updatedAt: number;
}

interface Routine {
  id: string;
  name: string;
  prompt: string;
  accounts: AccountKey[];
  mode: "interval" | "daily";
  everyMins: number;
  dailyAt: string;
  enabled: boolean;
  lastRunMs?: number;
  lastResult?: string;
}

interface Persona {
  id: string;
  name: string;
  content: string;
}

interface OfficeServer {
  supabaseUrl: string;
  cloudflareUrl: string;
  brakePercent: number;
  runningSummary: boolean;
  neverAutoDelete: boolean;
  dailyDriveBackup: boolean;
  importantToIngatan: boolean;
  dailyPing: boolean;
  dualReconcile: boolean;
  lowEgressPolling: boolean;
  /** Gelombang M: Ruang Sinaps lewat Telegram (bawaan mati). Token bot ada di brankas PIN, bukan di sini. */
  telegramEnabled: boolean;
  telegramChatId: string;
}

interface RoomSummary {
  at: number;
  text: string;
}

interface Decision {
  id: string;
  at: number;
  room: string;
  text: string;
}

type MachineKind = "mi9se" | "laptop" | "other" | "instabox" | "e2b" | "daytona" | "codespaces" | "kaggle" | "colab" | "freestyle" | "server" | "local";
const MACHINE_KINDS: Array<{ id: MachineKind; label: string }> = [
  { id: "mi9se", label: "Phone server" },
  { id: "laptop", label: "Laptop" },
  { id: "instabox", label: "InstaBox" },
  { id: "e2b", label: "E2B" },
  { id: "daytona", label: "Daytona" },
  { id: "codespaces", label: "GitHub Codespaces" },
  { id: "kaggle", label: "Kaggle" },
  { id: "colab", label: "Google Colab" },
  { id: "freestyle", label: "Freestyle" },
  { id: "server", label: "Other server" },
  { id: "other", label: "Other" },
  // Gelombang H: perangkat ini sendiri; dibuat lewat tombol di kartu "HP ini sebagai mesin", tidak di pilihan jenis.
  { id: "local", label: "This phone / this PC" },
];
/** Jenis mesin yang key layanannya disimpan di brankas `cloud.<id>`. */
const CLOUD_KEY_KINDS = new Set<MachineKind>(["instabox", "e2b", "daytona", "codespaces", "kaggle", "freestyle"]);

interface SavedDevice {
  id: string;
  name: string;
  /** Data lama hanya punya mi9se/laptop/other; jenis lain ditambahkan Gelombang F. */
  kind: MachineKind;
  address: string;
  /** Alamat adb TCP (host:port, mis. 100.x.y.z:5555) untuk tombol Kendalikan. */
  adb?: string;
  /** Gelombang O: id mesin relay (mis. mi9se) untuk Kendalikan lewat Cloudflare Worker tanpa
   * Tailscale. Bila terisi, jalur relay dipakai (alamat relay:<id>), bukan alamat adb. */
  relay?: string;
  /** Pengguna sudah menyetujui mengendalikan perangkat ini sekali. */
  adbConfirmed?: boolean;
  /** Gelombang G: alamat SSH host:port (mis. 100.x.y.z:22) dan pengguna (mis. ubuntu). Data lama tanpa field ini tetap sah. */
  ssh?: string;
  sshUser?: string;
  /** Cara login terminal: kunci SSH app (bawaan) atau password dari brankas `ssh.<id>`. */
  sshAuth?: "appKey" | "password";
  /** Izinkan agen AI menjalankan perintah di mesin ini (bawaan MATI; agen hanya memakai kunci app). */
  agentAllowed?: boolean;
  /** Gelombang H: id sandbox (InstaBox/E2B/Daytona) untuk agen. Data lama tanpa field ini tetap sah. */
  sandboxId?: string;
}

const metas: Record<string, AccountMeta> = loadJson("accountMeta", {});
const settings: HubSettings = Object.assign(
  { autoSwitchOnQuota: false, tokenRefresh: false, emergencyStop: false, pinForSensitive: true },
  loadJson<Partial<HubSettings>>("settings", {})
);
let notifications: NotifyItem[] = loadJson("notifications", []);
let approvalLog: ApprovalLog[] = loadJson("approvalLog", []);
let tasks: TaskItem[] = loadJson("tasks", []);
let content: ContentItem[] = loadJson("content", []);
let routines: Routine[] = loadJson("routines", []);
let personas: Persona[] = loadJson("personas", []);
const officeServer: OfficeServer = Object.assign(
  {
    supabaseUrl: "",
    cloudflareUrl: "",
    brakePercent: 70,
    runningSummary: true,
    neverAutoDelete: true,
    dailyDriveBackup: true,
    importantToIngatan: true,
    dailyPing: true,
    dualReconcile: true,
    lowEgressPolling: true,
    telegramEnabled: false,
    telegramChatId: "",
  },
  loadJson<Partial<OfficeServer>>("officeServer", {})
);
const roomSummaries: Record<string, RoomSummary> = loadJson("roomSummaries", {});
let decisions: Decision[] = loadJson("decisions", []);
// Kantor lengkap: reaksi (disimpan di perangkat ini), Pustaka, akun pembangun agen untuk bel.
const REACTIONS = ["👍", "✅", "❗", "❓"] as const;
const reactions: Record<string, string[]> = loadJson("reactions", {});
interface LibraryItem {
  id: string;
  title: string;
  body: string;
  tags: string;
  at: number;
}
let library: LibraryItem[] = loadJson("library", []);
const officePrefs: { builder: string } = Object.assign({ builder: "" }, loadJson<Partial<{ builder: string }>>("officePrefs", {}));
const roomSearch: Record<string, string> = {};
// Gelombang I: Ruang Sinaps (Kantor = grup bertopik, ruang = topik). Metadata topik disimpan di perangkat.
const ruang: RuangState = {
  topics: loadJson<Record<string, TopicMeta>>("ruangTopics", {}),
  open: null,
  filter: "all",
  memberFilter: null,
  search: "",
  replyTo: {},
  showInfo: false,
};
const ruangFiles: Record<string, Array<{ name: string; mimeType: string; dataBase64: string; size: number }>> = {};
let ruangScrollBottom = false;
const RUANG_MAX_FILE = 8 * 1024 * 1024;
function saveRuang(): void {
  saveJson("ruangTopics", ruang.topics);
}
function topicMeta(gid: string): TopicMeta {
  return (ruang.topics[gid] ??= {});
}
let librarySearch = "";
// Data Kantor ikut bundel sinkron terenkripsi (lihat kantor-sync.ts).
let kantorMeta: KantorSyncMeta = Object.assign(emptyKantorMeta(), loadJson<Partial<KantorSyncMeta>>("kantorSyncMeta", {}));
let devices: SavedDevice[] = loadJson("devices", []);
// Gelombang F: kunci mesin (eksklusif, ikut sinkron), pelapor VM Muse (token di brankas `reporter.<akun>`).
let machineLocks: MachineLock[] = sanitizeLocks(loadJson("machineLocks", []));
const machineReporters: Record<string, { id: string; createdAt: number }> = loadJson("machineReporters", {});
// Gelombang G: mesin favorit per akun (bukan kunci) + status kunci sementara dari Rust.
const machineFavorites: Record<string, string[]> = sanitizeFavorites(loadJson("machineFavorites", {}));
let leasesState: LeasesState | null = null;
let leasesFetchedAt = 0;
let leasesError = "";
const reporterReports: Record<string, MachineReport> = {};
let reportsFetchedAt = 0;
let reportsError = "";
const machineStats: Record<string, string> = {};
const lastActive: Record<string, number> = loadJson("lastActive", {});
const tokenRefreshAt: Record<string, number> = loadJson("tokenRefreshAt", {});

function persist(): void {
  saveJson("accountMeta", metas);
  saveJson("settings", settings);
  saveJson("notifications", notifications.slice(0, 300));
  saveJson("approvalLog", approvalLog.slice(0, 300));
  saveJson("tasks", tasks);
  saveJson("content", content);
  saveJson("routines", routines);
  saveJson("personas", personas);
  saveJson("officeServer", officeServer);
  saveJson("roomSummaries", roomSummaries);
  saveJson("decisions", decisions);
  saveJson("devices", devices);
  saveJson("machineLocks", machineLocks);
  saveJson("machineReporters", machineReporters);
  saveJson("machineFavorites", machineFavorites);
  saveJson("lastActive", lastActive);
  saveJson("tokenRefreshAt", tokenRefreshAt);
  scheduleKantorSync();
  syncExecMachines();
}

// ======================= Mesin untuk agen (Gelombang G) =======================
/** host:port → {host, port}; IPv6 dalam [..]. Port bawaan dipakai bila tidak ditulis. */
function splitHostPort(addr: string, defPort: number): { host: string; port: number } | null {
  const m = /^(\[([0-9a-fA-F:]+)\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(addr.trim());
  if (!m) return null;
  const port = m[3] ? Number(m[3]) : defPort;
  if (!port || port > 65535) return null;
  return { host: m[2] ?? m[1], port };
}

/** Daftar mesin untuk agen di Rust (tanpa rahasia). SSH dipakai bila ada; kalau tidak, adb. */
type ExecMachine = { ref: string; label: string; kind: string; host: string; port: number; user: string; agentAllowed: boolean };
function execMachineList(): ExecMachine[] {
  const out: ExecMachine[] = [];
  for (const d of devices) {
    if (d.kind === "local") {
      out.push({ ref: `dev:${d.id}`, label: d.name, kind: "local", host: "local", port: 0, user: "", agentAllowed: d.agentAllowed === true });
      continue;
    }
    if (isSandboxAgentKind(d.kind)) {
      // Sandbox cloud: host = id sandbox. Key-nya diaktifkan terpisah (memori Rust, lihat sandboxKeyActivate).
      if (d.sandboxId && validSandboxId(d.kind, d.sandboxId)) out.push({ ref: `dev:${d.id}`, label: d.name, kind: d.kind, host: d.sandboxId, port: 0, user: "", agentAllowed: d.agentAllowed === true });
      continue;
    }
    if (CLOUD_KEY_KINDS.has(d.kind)) continue; // Codespaces/Kaggle/Freestyle: tidak ada exec lewat API resmi
    const ssh = d.ssh ? splitHostPort(d.ssh, 22) : null;
    const adb = d.adb ? splitHostPort(d.adb, 5555) : null;
    const allowed = d.agentAllowed === true;
    if (ssh && d.sshUser) out.push({ ref: `dev:${d.id}`, label: d.name, kind: "ssh", ...ssh, user: d.sshUser, agentAllowed: allowed });
    else if (adb) out.push({ ref: `dev:${d.id}`, label: d.name, kind: "adb", ...adb, user: "", agentAllowed: allowed });
  }
  return out;
}

let execMachinesSig = "";
function syncExecMachines(force = false): void {
  const list = execMachineList();
  const sig = JSON.stringify(list);
  if (!force && sig === execMachinesSig) return;
  execMachinesSig = sig;
  void invoke("sinaps_exec_machines_set", { list }).catch((e) => {
    execMachinesSig = "";
    console.warn("sinaps_exec_machines_set", e);
  });
}

async function sshConnOf(d: SavedDevice): Promise<{ host: string; port: number; user: string; auth: "appKey" | "password"; password?: string } | null> {
  const hp = d.ssh ? splitHostPort(d.ssh, 22) : null;
  if (!hp || !d.sshUser) {
    setFlash(t("Set the SSH address and user first."));
    return null;
  }
  if ((d.sshAuth ?? "appKey") === "appKey") return { ...hp, user: d.sshUser, auth: "appKey" };
  if (!vaultUnlocked()) {
    setFlash(t("Unlock the vault first"));
    return null;
  }
  const password = vaultGet(`ssh.${d.id}`);
  if (!password) {
    setFlash(sshErrorText("SSH_PASSWORD_MISSING"));
    return null;
  }
  return { ...hp, user: d.sshUser, auth: "password", password };
}

function sshDeviceHtml(d: SavedDevice): string {
  if (d.kind === "local") return localDeviceHtml(d, deviceLog[d.id]);
  const cloud = CLOUD_KEY_KINDS.has(d.kind);
  const id = escapeHtml(d.id);
  const auth = d.sshAuth ?? "appKey";
  const sshLine = d.ssh
    ? `<div class="sx-muted">SSH ${escapeHtml(`${d.sshUser ?? "?"}@${d.ssh}`)} · ${auth === "appKey" ? tHtml("login with this app's SSH key") : tHtml("login with a password from the vault")}</div>`
    : "";
  const sshBtns = `<div class="sx-row">${d.ssh ? `<button class="sx-btn sx-primary" data-act="dev-terminal" data-id="${id}">${tHtml("Terminal")}</button><button class="sx-btn" data-act="dev-ssh-test" data-id="${id}">${tHtml("Test SSH")}</button>` : ""}
    <button class="sx-btn" data-act="dev-ssh" data-id="${id}">${tHtml("Set SSH address")}</button>
    ${d.ssh ? `<button class="sx-btn" data-act="dev-ssh-auth" data-id="${id}">${auth === "appKey" ? tHtml("Use a password instead") : tHtml("Use this app's SSH key instead")}</button>` : ""}
    ${d.ssh && auth === "password" ? `<button class="sx-btn" data-act="dev-ssh-pw" data-id="${id}">${tHtml("Save SSH password")}</button>` : ""}
    ${d.ssh || d.adb ? `<button class="sx-btn" data-act="dev-exec-log" data-id="${id}">${tHtml("Command log")}</button><button class="sx-btn sx-danger" data-act="dev-exec-stop" data-id="${id}">${tHtml("Stop agent command")}</button>` : ""}</div>`;
  const agent = cloud
    ? sandboxAgentHtml(d)
    : d.ssh || d.adb
      ? `<label class="sx-check"><input type="checkbox" data-dev-agent="${id}" ${d.agentAllowed ? "checked" : ""}/> ${tHtml("Allow AI agents to run commands on this machine")}</label>
         <div class="sx-muted">${tHtml("Agents only log in with this app's SSH key (or ADB key), never with a password. Dangerous commands always need your approval card; every command is logged here.")}${d.ssh && !d.sshUser ? ` ${tHtml("Set the SSH user so agents can use SSH.")}` : ""}</div>`
      : "";
  return `${sshLine}${sshBtns}${agent}${deviceLog[d.id] ? `<pre class="sx-ssh-log">${escapeHtml(deviceLog[d.id])}</pre>` : ""}`;
}

/** Sandbox cloud sebagai mesin agen (Gelombang H). Key per layanan hanya di memori Rust sampai app ditutup / brankas dikunci. */
function sandboxAgentHtml(d: SavedDevice): string {
  const id = escapeHtml(d.id);
  if (d.kind === "codespaces") {
    return `<div class="sx-muted">${tHtml("AI agents: GitHub Codespaces is not supported through the official API (the REST API cannot run commands). Alternative: run sshd in the codespace, connect it to Tailscale, then add it here as an SSH machine.")}</div>`;
  }
  if (!isSandboxAgentKind(d.kind)) return `<div class="sx-muted">${tHtml("AI agents: not supported for agents yet (cloud sandbox).")}</div>`;
  const active = sandboxKeysActive.has(d.kind);
  const idLine = d.sandboxId
    ? `<div class="sx-muted">${tHtml("Sandbox ID")}: ${escapeHtml(d.sandboxId)}</div>`
    : `<div class="sx-muted">${tHtml("Set the sandbox ID so agents can use this sandbox.")}</div>`;
  const btns = `<div class="sx-row"><button class="sx-btn" data-act="dev-sbx-id" data-id="${id}">${tHtml("Set sandbox ID")}</button>
    ${d.sandboxId ? `<button class="sx-btn" data-act="dev-exec-log" data-id="${id}">${tHtml("Command log")}</button><button class="sx-btn sx-danger" data-act="dev-exec-stop" data-id="${id}">${tHtml("Stop agent command")}</button>` : ""}
    ${d.sandboxId && d.agentAllowed ? (active ? `<button class="sx-btn" data-act="dev-sbx-key-off" data-id="${id}">${tHtml("Turn off sandbox key")}</button>` : `<button class="sx-btn sx-primary" data-act="dev-sbx-key" data-id="${id}">${tHtml("Activate sandbox key (PIN)")}</button>`) : ""}</div>`;
  const allow = d.sandboxId
    ? `<label class="sx-check"><input type="checkbox" data-dev-agent="${id}" ${d.agentAllowed ? "checked" : ""}/> ${tHtml("Allow AI agents to run commands on this machine")}</label>
       <div class="sx-muted">${active ? tHtml("Sandbox key active.") : tHtml("Sandbox key not active.")} ${tHtml("Agents can use this sandbox until the app is closed or the vault is locked.")} ${tHtml("Not tested with a real key yet.")}</div>`
    : "";
  return `${idLine}${btns}${allow}`;
}

/** Jenis sandbox yang key-nya aktif di memori Rust (cermin; sumber kebenaran ada di Rust). */
const sandboxKeysActive = new Set<string>();
/** Id sandbox dari tombol "Daftar mesin" terakhir, untuk dipilih saat mengisi id. */
const cloudIds: Record<string, string[]> = {};

async function refreshSandboxKeys(): Promise<void> {
  try {
    const kinds = await invoke<string[]>("sinaps_sandbox_key_status");
    sandboxKeysActive.clear();
    for (const k of kinds) sandboxKeysActive.add(k);
  } catch {
    // Build lama tanpa perintah ini: anggap tidak ada key aktif.
    sandboxKeysActive.clear();
  }
}

/** Salin key layanan dari brankas ke memori Rust untuk agen. Wajib konfirmasi + PIN. */
async function sandboxKeyActivate(d: SavedDevice): Promise<void> {
  if (!isSandboxAgentKind(d.kind)) return;
  if (!vaultUnlocked()) return setFlash(t("Unlock the vault first"));
  const secret = vaultGet(`cloud.${d.kind}`);
  if (!secret) return setFlash(t("No {0} key in the vault yet. Add it in Devices.", kindLabel(d.kind)));
  if (!window.confirm(t("Let AI agents use your {0} key? Agents can use this sandbox until the app is closed or the vault is locked. The key stays in memory only and is never sent to the AI.", kindLabel(d.kind)))) return;
  if (!(await askPin(t("Activating a sandbox key for agents")))) return;
  await guard("sandbox-key", async () => {
    await invoke("sinaps_sandbox_key_set", { kind: d.kind, key: secret });
    sandboxKeysActive.add(d.kind);
    flash = t("Sandbox key active until the app is closed or the vault is locked.");
  });
}

async function sandboxKeyClear(kind: string | null): Promise<void> {
  try {
    await invoke("sinaps_sandbox_key_clear", { kind });
  } catch (e) {
    console.warn("sinaps_sandbox_key_clear", e);
  }
  if (kind) sandboxKeysActive.delete(kind);
  else sandboxKeysActive.clear();
}

const deviceLog: Record<string, string> = {};
let sshPublicKey = "";

let snap: ManagerSnapshot | null = null;
// Skeleton loading (reel @saiful.azizz): tampil hanya bila snapshot belum
// datang melewati ambang singkat, muat cepat tanpa tampilan loading.
let snapWaitSince = Date.now();
let skeletonTimer: ReturnType<typeof setTimeout> | null = null;
let page: Page = "home";
let open = false;
let flash = "";
let busy = "";
let officeTab: "rooms" | "tasks" | "review" | "library" | "server" = "rooms";
// Asal layar chat/panel grup baru: back harus pulang ke tempat pengguna datang,
// bukan selalu daftar topik Kantor. Hub sendiri tetap pusat setting/manajemen.
let roomOrigin: RoomOrigin | null = null;
let newGroupOrigin: RoomOrigin | null = null;
let officeTestLines: Array<{ ok: boolean; text: string }> = [];
let broadcastStatus: Record<string, string> = {};
let broadcastRunning = false;
let wakeStatus = "";
let resourceText = "";
let deviceStatus: Record<string, string> = {};
let termuxStatus: TermuxStatus | null = null;
let runtimeState: RuntimeState = { ready: false, agents: [], status: "", busy: false };
let runtimeLoaded = false;
let localMcp: LocalMcpStatus | null = null;
const handledApprovals = new Set<string>();
let switchGuardUntil = 0;

// ======================= Bantuan umum =======================
function k(a: { providerId: string; uuid: string }): string {
  return `${a.providerId}:${a.uuid}`;
}

function meta(a: { providerId: string; uuid: string }): AccountMeta {
  const key = k(a);
  if (!metas[key]) metas[key] = {};
  return metas[key];
}

// Akun situs server memori pengguna (dibuat diam-diam saat dibuka) bukan akun AI: disembunyikan dari Hub.
function isRumahUrl(c: { name: string; entryUrl: string }): boolean {
  return isLegacyMemorySite(c.name, c.entryUrl, memoryServerUrl());
}

function accounts(): AccountRecord[] {
  const all = snap?.accounts ?? [];
  const hidden = new Set((snap?.customProviders ?? []).filter((c) => isRumahUrl(c)).map((c) => c.id));
  return hidden.size ? all.filter((a) => !hidden.has(a.providerId)) : all;
}

function findAcc(key: string): AccountRecord | undefined {
  return accounts().find((a) => k(a) === key);
}

function providerName(pid: string): string {
  const p = snap?.providers.find((x) => x.id === pid);
  return p ? t(p.name) : pid;
}

function accLabel(a: AccountRecord): string {
  const role = meta(a).role;
  return `${a.alias || a.uuid.slice(0, 6)} · ${providerName(a.providerId)}${role ? ` · ${role}` : ""}`;
}

function isLoggedIn(a: AccountRecord): boolean {
  return a.authState !== "logged_out";
}

function quotaEmpty(a: AccountRecord): boolean {
  return a.quotaPercent === 0 || Boolean(a.quotaText?.includes("用尽"));
}

function fmtTime(ms: number | undefined | null): string {
  if (!ms) return t("never");
  const d = new Date(ms);
  const now = Date.now();
  const diff = now - ms;
  if (diff < 60_000) return t("just now");
  if (diff < 3_600_000) return t("{0} min ago", Math.round(diff / 60_000));
  if (diff < 86_400_000) return t("{0} h ago", Math.round(diff / 3_600_000));
  return d.toLocaleString(dateLocale());
}

function directChat(a: { providerId: string; uuid: string }) {
  return (snap?.cueDirectChats ?? []).find(
    (c) => c.accountUuid === a.uuid && (c.providerId ?? "cue") === a.providerId
  );
}

function allMessagesOf(a: { providerId: string; uuid: string }): GroupChatMessage[] {
  const chat = directChat(a);
  const out: GroupChatMessage[] = [...(chat?.messages ?? [])];
  for (const topic of chat?.archivedTopics ?? []) out.push(...topic.messages);
  for (const g of snap?.groupChats ?? []) {
    for (const m of g.messages) {
      if (m.sender && m.sender.providerId === a.providerId && m.sender.uuid === a.uuid) out.push(m);
    }
  }
  return out;
}

function waitingCount(a: AccountRecord): number {
  const msgs = directChat(a)?.messages ?? [];
  return msgs.filter((m) => ["queued", "sending", "streaming", "waiting_approval"].includes(m.status)).length;
}

function computeLastActive(a: AccountRecord): number | undefined {
  let best = lastActive[k(a)] ?? 0;
  for (const m of directChat(a)?.messages ?? []) if (m.createdAtMs > best) best = m.createdAtMs;
  return best || undefined;
}

function checkbox(id: string, on: boolean, label: string, attrs = ""): string {
  return `<label class="sx-check"><input type="checkbox" id="${id}" ${on ? "checked" : ""} ${attrs}/> <span>${escapeHtml(label)}</span></label>`;
}

function accountPicker(name: string, selected: Set<string>, onlyLoggedIn = true): string {
  const list = accounts().filter((a) => !onlyLoggedIn || isLoggedIn(a));
  if (list.length === 0) return `<div class="sx-empty">${tHtml("No signed-in accounts yet. Add accounts in Contacts.")}</div>`;
  return `<div class="sx-picker">${list
    .map(
      (a) =>
        `<label class="sx-check"><input type="checkbox" name="${name}" value="${escapeHtml(k(a))}" ${selected.has(k(a)) ? "checked" : ""}/> <span>${escapeHtml(accLabel(a))}</span></label>`
    )
    .join("")}</div>`;
}

function pickedKeys(name: string): AccountKey[] {
  const out: AccountKey[] = [];
  document.querySelectorAll<HTMLInputElement>(`#sinaps-hub input[name="${name}"]:checked`).forEach((el) => {
    const [providerId, ...rest] = el.value.split(":");
    out.push({ providerId, uuid: rest.join(":") });
  });
  return out;
}

function val(id: string): string {
  const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
  return el ? el.value : "";
}

function checked(id: string): boolean {
  return Boolean((document.getElementById(id) as HTMLInputElement | null)?.checked);
}

function atobSafe(b64url: string): string {
  try {
    return atob(b64url.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "";
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function setFlash(msg: string): void {
  flash = msg;
  render();
}

async function askPin(reason: string): Promise<boolean> {
  if (!hasPin()) return true;
  // Gelombang V: dialog PIN masked keyboard angka, bukan window.prompt plaintext.
  const pin = (await promptPin(reason)) ?? "";
  if (!pin) return false;
  const ok = await verifyPin(pin);
  if (!ok) setFlash(t("Wrong PIN"));
  return ok;
}

function applySnapshot(next: unknown): void {
  if (next && typeof next === "object" && "accounts" in (next as object)) {
    onSnapshot(next as ManagerSnapshot);
  }
}

async function sendTo(acc: AccountKey, text: string): Promise<void> {
  const res = await invoke<ManagerSnapshot>("send_direct_message", {
    providerId: acc.providerId,
    uuid: acc.uuid,
    content: text,
    attachments: null,
  });
  lastActive[k(acc)] = Date.now();
  applySnapshot(res);
}

function withMemory(acc: AccountKey, text: string, useMemory: boolean): string {
  const m = metas[k(acc)];
  const parts = [useMemory ? (m?.memory ?? "").trim() : ""];
  if (useMemory && m?.machineContext) parts.push(machinesContextLine(guideMachinesOf(acc, false)));
  const mem = parts.filter(Boolean).join("\n");
  return mem ? `${t("Context for you (account memory):")}\n${mem}\n\n${text}` : text;
}

// ======================= Penunggu balasan (tugas berkode & ringkasan ruang) =======================
interface PendingReply {
  kind: "task" | "summary";
  ref: string;
  acc: AccountKey;
  sentAt: number;
}
let pendingReplies: PendingReply[] = loadJson("pendingReplies", []);

function latestReplyAfter(acc: AccountKey, after: number): GroupChatMessage | undefined {
  const msgs = directChat(acc)?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m.createdAtMs < after) break;
    if (m.role !== "user" && m.status === "done" && m.content.trim()) return m;
  }
  return undefined;
}

function checkPendingReplies(): boolean {
  let changed = false;
  pendingReplies = pendingReplies.filter((p) => {
    const reply = latestReplyAfter(p.acc, p.sentAt);
    if (!reply) return true;
    changed = true;
    if (p.kind === "task") {
      const task = tasks.find((x) => x.id === p.ref);
      if (task) {
        task.status = "done";
        task.doneAt = reply.createdAtMs;
        task.reply = reply.content.slice(0, 4000);
      }
    } else {
      roomSummaries[p.ref] = { at: reply.createdAtMs, text: reply.content.slice(0, 6000) };
    }
    return false;
  });
  if (changed) {
    saveJson("pendingReplies", pendingReplies);
    persist();
  }
  return changed;
}

// ======================= Pemberitahuan =======================
function pushNotify(item: Omit<NotifyItem, "id" | "at" | "read">): void {
  notifications.unshift({ ...item, id: uid("n-"), at: Date.now(), read: false });
  if (notifications.length > 300) notifications = notifications.slice(0, 300);
  saveJson("notifications", notifications);
  updateBadge();
}

function unreadCount(): number {
  return notifications.filter((n) => !n.read).length;
}

function updateBadge(): void {
  syncBubbleBadge(unreadCount() + pendingApprovals().length + phoneRequests.length);
  document.querySelectorAll<HTMLElement>("[data-sinaps-badge]").forEach((el) => {
    const n = unreadCount() + pendingApprovals().length + phoneRequests.length;
    const text = n > 0 ? String(Math.min(n, 99)) : "";
    if (el.textContent !== text) el.textContent = text;
    if (el.hidden !== (n === 0)) el.hidden = n === 0;
  });
}

const prevAuth = new Map<string, string>();
const prevQuotaLow = new Set<string>();

function diffForNotifications(next: ManagerSnapshot): void {
  for (const a of next.accounts) {
    const key = k(a);
    const before = prevAuth.get(key);
    if (before && before !== "logged_out" && a.authState === "logged_out") {
      pushNotify({
        kind: "auth",
        title: t("Signed out"),
        body: t("{0} needs to sign in again.", accLabel(a)),
        providerId: a.providerId,
        uuid: a.uuid,
      });
    }
    prevAuth.set(key, a.authState);
    const low = quotaEmpty(a) || (a.quotaPercent !== null && a.quotaPercent <= 15);
    if (low && !prevQuotaLow.has(key)) {
      prevQuotaLow.add(key);
      pushNotify({
        kind: "quota",
        title: quotaEmpty(a) ? t("Quota used up") : t("Quota low"),
        body: `${accLabel(a)} — ${a.quotaText ?? `${a.quotaPercent}%`}`,
        providerId: a.providerId,
        uuid: a.uuid,
      });
    } else if (!low) {
      prevQuotaLow.delete(key);
    }
  }
  for (const e of next.accountErrors ?? []) {
    const id = `err:${e.providerId}:${e.uuid}:${e.message}`;
    if (!handledApprovals.has(id)) {
      handledApprovals.add(id);
      const acc = next.accounts.find((a) => a.providerId === e.providerId && a.uuid === e.uuid);
      pushNotify({
        kind: "error",
        title: t("Page error"),
        body: `${acc ? accLabel(acc) : e.uuid}: ${e.message}`,
        providerId: e.providerId,
        uuid: e.uuid,
      });
    }
  }
}

// ======================= Persetujuan & Auto Approve =======================
interface PendingApproval {
  scope: "direct" | "group";
  acc: AccountRecord | null;
  groupId?: string;
  groupName?: string;
  msg: GroupChatMessage;
  req: DirectApprovalRequest;
}

function pendingApprovals(): PendingApproval[] {
  const out: PendingApproval[] = [];
  if (!snap) return out;
  for (const chat of snap.cueDirectChats ?? []) {
    const pid = chat.providerId ?? "cue";
    const acc = snap.accounts.find((a) => a.providerId === pid && a.uuid === chat.accountUuid) ?? null;
    for (const m of chat.messages) {
      if (m.status === "waiting_approval" && m.pendingApproval) {
        out.push({ scope: "direct", acc, msg: m, req: m.pendingApproval });
      }
    }
  }
  for (const g of snap.groupChats) {
    for (const m of g.messages) {
      if (m.status === "waiting_approval" && m.pendingApproval) {
        const acc = m.sender
          ? (snap.accounts.find((a) => a.providerId === m.sender?.providerId && a.uuid === m.sender?.uuid) ?? null)
          : null;
        out.push({ scope: "group", acc, groupId: g.id, groupName: g.name, msg: m, req: m.pendingApproval });
      }
    }
  }
  return out;
}

const SENSITIVE_RE =
  /(send|email|message|post|publish|pay|purchase|buy|checkout|transfer|delete|remove|drop|wipe|rm\s|kirim|bayar|beli|hapus|unggah|posting|发送|支付|购买|删除|转账|发布)/i;
const RUN_RE = /(run|exec|command|shell|terminal|script|install|jalankan|perintah|执行|运行|安装|命令)/i;
const WRITE_RE = /(write|edit|modify|create|save|update|rename|move|tulis|ubah|buat|simpan|写|修改|创建|保存|更新)/i;

type ApprovalCategory = "sensitive" | "run" | "write" | "read";

function categorize(req: DirectApprovalRequest): ApprovalCategory {
  const text = `${req.summary} ${req.displayHint ?? ""}`;
  // Aksi komputer (termasuk yang dikirim dari HP ke PC lewat sinkron) selalu dianggap sensitif:
  // tidak pernah disetujui otomatis dan selalu minta PIN.
  if (req.provider === "desktop" || req.inputMode === "password" || SENSITIVE_RE.test(text)) return "sensitive";
  if (RUN_RE.test(text)) return "run";
  if (WRITE_RE.test(text)) return "write";
  return "read";
}

function safeAllowOption(req: DirectApprovalRequest): string | null {
  const opts = req.options.filter((o) => !o.destructive);
  const order = ["allow_once", "approve", "continue_more"];
  for (const d of order) if (opts.some((o) => o.decision === d)) return d;
  return null;
}

async function resolveApproval(p: PendingApproval, decision: string, auto: boolean): Promise<void> {
  if (p.scope === "direct" && p.acc) {
    applySnapshot(
      await invoke("resolve_direct_approval", {
        providerId: p.acc.providerId,
        uuid: p.acc.uuid,
        msgId: p.msg.id,
        decision,
      })
    );
  } else if (p.scope === "group" && p.groupId) {
    applySnapshot(
      await invoke("resolve_group_approval", { groupId: p.groupId, msgId: p.msg.id, decision, inputText: null })
    );
  }
  approvalLog.unshift({
    at: Date.now(),
    account: p.acc ? accLabel(p.acc) : (p.groupName ?? "-"),
    summary: p.req.summary.slice(0, 300),
    decision,
    auto,
  });
  approvalLog = approvalLog.slice(0, 300);
  saveJson("approvalLog", approvalLog);
}

function runAutoApprove(): void {
  if (settings.emergencyStop) return;
  for (const p of pendingApprovals()) {
    const id = `${p.scope}:${p.msg.id}:${p.req.approvalId}`;
    if (handledApprovals.has(id) || !p.acc) continue;
    const rule = metas[k(p.acc)]?.autoApprove;
    if (!rule?.enabled) continue;
    const cat = categorize(p.req);
    if (cat === "sensitive") continue; // kirim/bayar/hapus tidak pernah otomatis
    if ((cat === "read" && !rule.read) || (cat === "write" && !rule.write) || (cat === "run" && !rule.run)) continue;
    const decision = safeAllowOption(p.req);
    if (!decision) continue;
    handledApprovals.add(id);
    void resolveApproval(p, decision, true).catch((e) => {
      handledApprovals.delete(id);
      pushNotify({ kind: "error", title: t("Auto Approve failed"), body: errText(e) });
    });
  }
}

async function emergencyStop(): Promise<void> {
  settings.emergencyStop = true;
  persist();
  let cancelled = 0;
  for (const chat of snap?.cueDirectChats ?? []) {
    const pid = chat.providerId ?? "cue";
    for (const m of chat.messages) {
      if (["queued", "sending", "streaming"].includes(m.status)) {
        try {
          applySnapshot(
            await invoke("cancel_direct_message", { providerId: pid, uuid: chat.accountUuid, msgId: m.id })
          );
          cancelled += 1;
        } catch {}
      }
    }
  }
  broadcastRunning = false;
  setFlash(t("Emergency stop on: automation paused, {0} running replies cancelled.", cancelled));
}

// ======================= Ganti akun otomatis & pembaruan token =======================
function runAutoSwitch(): void {
  if (!settings.autoSwitchOnQuota || settings.emergencyStop || !snap?.activeAccount) return;
  if (Date.now() < switchGuardUntil) return;
  const active = findAcc(k(snap.activeAccount));
  if (!active || !quotaEmpty(active)) return;
  const candidates = accounts()
    .filter((a) => a.providerId === active.providerId && k(a) !== k(active) && isLoggedIn(a) && !quotaEmpty(a))
    .sort((a, b) => (b.quotaPercent ?? 50) - (a.quotaPercent ?? 50));
  const next = candidates[0];
  if (!next) return;
  switchGuardUntil = Date.now() + 60_000;
  void invoke("switch_account", { providerId: next.providerId, uuid: next.uuid })
    .then((res) => {
      applySnapshot(res);
      pushNotify({
        kind: "switch",
        title: t("Switched account automatically"),
        body: t("{0} ran out of quota, now using {1}.", accLabel(active), accLabel(next)),
        providerId: next.providerId,
        uuid: next.uuid,
      });
    })
    .catch((e) => pushNotify({ kind: "error", title: t("Auto switch failed"), body: errText(e) }));
}

function runTokenRefresh(): void {
  if (!settings.tokenRefresh || settings.emergencyStop) return;
  const now = Date.now();
  for (const a of accounts()) {
    if (!isLoggedIn(a) || !a.cookieExpiresAtMs) continue;
    const left = a.cookieExpiresAtMs - now;
    if (left > 24 * 3_600_000) continue;
    if (now - (tokenRefreshAt[k(a)] ?? 0) < 3_600_000) continue;
    tokenRefreshAt[k(a)] = now;
    saveJson("tokenRefreshAt", tokenRefreshAt);
    void invoke("prewarm_account", { providerId: a.providerId, uuid: a.uuid }).catch(() => undefined);
  }
}

// ======================= Rutinitas (berjalan selama app terbuka) =======================
function routineDue(r: Routine, now: number): boolean {
  if (!r.enabled) return false;
  if (r.mode === "interval") return now - (r.lastRunMs ?? 0) >= Math.max(5, r.everyMins) * 60_000;
  const [hh, mm] = r.dailyAt.split(":").map((x) => Number(x));
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return false;
  const today = new Date(now);
  today.setHours(hh, mm, 0, 0);
  return now >= today.getTime() && (r.lastRunMs ?? 0) < today.getTime();
}

async function runRoutine(r: Routine): Promise<void> {
  r.lastRunMs = Date.now();
  const results: string[] = [];
  for (const acc of r.accounts) {
    try {
      await sendTo(acc, r.prompt);
      results.push(`${findAcc(k(acc))?.alias ?? acc.uuid}: ${t("sent")}`);
    } catch (e) {
      results.push(`${findAcc(k(acc))?.alias ?? acc.uuid}: ${errText(e)}`);
    }
  }
  r.lastResult = results.join(" · ");
  persist();
  if (open && page === "routines") render();
}

function tickRoutines(): void {
  if (settings.emergencyStop) return;
  const now = Date.now();
  for (const r of routines) if (routineDue(r, now)) void runRoutine(r);
}

// ======================= Menerima snapshot =======================
let snapshotSink: ((s: ManagerSnapshot) => void) | null = null;

function onSnapshot(next: ManagerSnapshot, fromBackendEvent = false): void {
  diffForNotifications(next);
  releaseMachinesOfVanished(snap, next);
  snap = next;
  if (desktopModes === null && next.platform === "android") void loadDesktopModes();
  if (!fromBackendEvent) snapshotSink?.(next);
  const repliesChanged = checkPendingReplies();
  scanPhoneRequests();
  runAutoApprove();
  runAutoSwitch();
  updateBadge();
  if (open && (repliesChanged || !document.activeElement?.closest("#sinaps-hub input, #sinaps-hub textarea"))) {
    render();
  }
}

// ======================= Tampilan =======================
// Gelombang N: navigasi Hub = rail kiri vertikal (HP: ikon + label pendek; desktop: label penuh).
// Ikon SVG garis sederhana buatan sendiri, relevan per halaman, tanpa dependency/emoji.
const PAGE_ICONS: Record<Page, string> = {
  home: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  accounts: '<circle cx="9" cy="8" r="3.4"/><path d="M3 20c0-3.3 2.7-5 6-5s6 1.7 6 5"/><path d="M15.5 5.4a3.4 3.4 0 0 1 0 5.9M17.8 15.4c2 .7 3.2 2.2 3.2 4.6"/>',
  master: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  health: '<path d="M3 12h4l2.5-6 4 12 2.5-6h5"/>',
  broadcast: '<path d="M21 3 10.5 13.5"/><path d="M21 3l-6.8 18-3.7-7.5L3 9.8z"/>',
  notify: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15z"/><path d="M10 21a2.2 2.2 0 0 0 4 0"/>',
  approvals: '<circle cx="12" cy="12" r="8.5"/><path d="m8.3 12.4 2.5 2.5 4.9-5.3"/>',
  office: '<rect x="4" y="3.5" width="16" height="17" rx="1.5"/><path d="M8.5 8h2M13.5 8h2M8.5 12h2M13.5 12h2M10 20.5v-3h4v3"/>',
  content: '<path d="m12 3.5 8.5 4.5L12 12.5 3.5 8z"/><path d="m3.5 12.5 8.5 4.5 8.5-4.5M3.5 16.5l8.5 4.5 8.5-4.5"/>',
  transfer: '<path d="M4 7.5h12.5L13.5 4.5M20 16.5H7.5l3 3"/>',
  stats: '<path d="M4 20.5h16"/><path d="M7 20v-6M12 20V5M17 20v-9"/>',
  routines: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  devices: '<rect x="3" y="4.5" width="18" height="12" rx="1.5"/><path d="M9 20.5h6M12 16.5v4"/>',
  security: '<path d="M12 3.5 5 6v5.5c0 4.4 2.9 7.4 7 9 4.1-1.6 7-4.6 7-9V6z"/><path d="m9 11.8 2.2 2.2 3.8-4.2"/>',
};
const PAGES: Array<{ id: Page; label: string; short: string }> = [
  { id: "home", label: "Overview", short: "Overview" },
  { id: "accounts", label: "Accounts", short: "Accounts" },
  { id: "master", label: "Master", short: "Master" },
  { id: "health", label: "Health & sessions", short: "Health" },
  { id: "broadcast", label: "Broadcast", short: "Broadcast" },
  { id: "notify", label: "Notifications", short: "Alerts" },
  { id: "approvals", label: "Approvals", short: "Approve" },
  { id: "office", label: "Office", short: "Office" },
  { id: "content", label: "Content stock", short: "Content" },
  { id: "transfer", label: "Skill transfer", short: "Skills" },
  { id: "stats", label: "Statistics", short: "Stats" },
  { id: "routines", label: "Routines", short: "Routines" },
  { id: "devices", label: "Devices", short: "Devices" },
  { id: "security", label: "Security", short: "Security" },
];

let avatarEditor: { key: string; tab: "account" | "upload" | "gallery" | "ai"; preview?: string; videoBlob?: Blob; videoMime?: string; zoom: number; offX: number; offY: number; motion: boolean; srcUrl?: string; isVideo?: boolean } | null = null;
let cookieImportKey: string | null = null;
// Brankas cookie (cadangan sesi terenkripsi): uuid -> waktu simpan (ms). Hanya metadata, tanpa isi cookie.
let vaultStatus: Record<string, number> = {};
// Gelombang L: status sesi Muse per akun + akun yang sedang dicek.
let sessionStore: SessionStore = { accounts: {} };
const sessionBusy = new Set<string>();

async function loadSessionStatus(): Promise<void> {
  try {
    sessionStore = await invoke<SessionStore>("sinaps_session_status");
  } catch {
    // Di luar app Tauri (pratinjau web) perintah ini tidak ada; kartu menampilkan "belum dicek".
  }
}

async function runSessionCheck(key: string, wake: boolean): Promise<void> {
  const acc = accFromKey(key);
  const sk = sessionKey(acc.providerId, acc.uuid);
  if (sessionBusy.has(sk)) return;
  sessionBusy.add(sk);
  render();
  try {
    const st = await invoke<SessionStatus>("sinaps_session_check", { providerId: acc.providerId, uuid: acc.uuid, wake });
    const e = sessionStore.accounts[sk] ?? { keepalive: true };
    sessionStore.accounts[sk] = { ...e, last: st };
    await loadSessionStatus();
  } catch (e) {
    setFlash(errText(e));
  } finally {
    sessionBusy.delete(sk);
    render();
  }
}
let vaultBackend = "";
let vaultLoading = false;
let selectedBroadcast = new Set<string>();
let selectedTransfer = new Set<string>();

function root(): HTMLElement {
  let el = document.getElementById("sinaps-hub");
  if (!el) {
    el = document.createElement("div");
    el.id = "sinaps-hub";
    el.className = "sx-root";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    document.body.appendChild(el);
    el.addEventListener("click", (ev) => void onClick(ev).finally(() => scheduleKantorSync()));
    el.addEventListener("change", (ev) => void onChange(ev).finally(() => scheduleKantorSync()));
    bindSwipeReply(el, (gid, msgId) => {
      ruang.replyTo[gid] = msgId;
      render();
      (document.getElementById(`room-msg-${gid}`) as HTMLInputElement | null)?.focus();
    });
    el.addEventListener("keydown", (ev) => {
      const inp = ev.target as HTMLElement;
      if (ev.key === "Enter" && !ev.shiftKey && inp.classList.contains("rs-input")) {
        ev.preventDefault();
        inp.closest(".rs-compose")?.querySelector<HTMLElement>(".rs-send")?.click();
      }
    });
  }
  return el;
}

function render(): void {
  if (!open) return;
  const el = root();
  const mainBefore = el.querySelector<HTMLElement>(".sx-main");
  const scroll = mainBefore?.scrollTop ?? 0;
  // Ruang Sinaps: pesan baru masuk saat pengguna sedang di bawah → tetap ikut ke bawah.
  if (mainBefore && ruang.open && el.querySelector(".rs-topic-view") && mainBefore.scrollHeight - mainBefore.scrollTop - mainBefore.clientHeight < 80) ruangScrollBottom = true;
  const chatView = isRoomChatView(page, officeTab, Boolean(ruang.open));
  // Ruang terbuka = layar chat biasa, bukan halaman manajemen Hub: tanpa rel kiri,
  // tab Kantor, banner brankas, tombol darurat, atau X. Header chat punya panah back.
  el.innerHTML = chatView
    ? `
    <div class="sx-shell sx-shell-chat">
      ${flash && flash !== t("Vault unlocked") ? `<div class="sx-flash sx-flash-chat" role="status">${escapeHtml(flash)} <button class="sx-link" data-act="flash-x">${tHtml("Dismiss")}</button></div>` : ""}
      <main class="sx-main sx-main-chat">${officeRooms()}</main>
      ${avatarEditor ? renderAvatarEditor() : ""}
      ${cookieImportKey ? renderCookieImport() : ""}
    </div>`
    : `
    <div class="sx-shell">
      <header class="sx-top">
        <button class="sx-icon-btn" data-act="close" aria-label="${tHtml("Close")}">&#x2715;</button>
        <div class="sx-title">Sinaps Hub</div>
        ${settings.emergencyStop
          ? `<button class="sx-btn sx-warn" data-act="resume-auto">${tHtml("Resume automation")}</button>`
          : `<button class="sx-btn sx-danger" data-act="emergency">${tHtml("Emergency stop")}</button>`}
      </header>
      <nav class="sx-nav" aria-label="Sinaps Hub">
        ${PAGES.map((p) => {
          const n = p.id === "notify" ? unreadCount() : p.id === "approvals" ? pendingApprovals().length : 0;
          const full = t(p.label);
          return `<button class="sx-nav-item ${page === p.id ? "is-active" : ""}" data-page="${p.id}" title="${escapeHtml(full)}" aria-label="${escapeHtml(full)}"${page === p.id ? ' aria-current="page"' : ""}><svg class="sx-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PAGE_ICONS[p.id]}</svg><span class="sx-nav-full">${escapeHtml(full)}</span><span class="sx-nav-short" aria-hidden="true">${tHtml(p.short)}</span>${n ? `<span class="sx-pill">${n}</span>` : ""}</button>`;
        }).join("")}
      </nav>
      ${flash ? `<div class="sx-flash" role="status">${escapeHtml(flash)} <button class="sx-link" data-act="flash-x">${tHtml("Dismiss")}</button></div>` : ""}
      <main class="sx-main">${renderPage()}</main>
      ${avatarEditor ? renderAvatarEditor() : ""}
      ${cookieImportKey ? renderCookieImport() : ""}
    </div>`;
  const main = el.querySelector(".sx-main");
  if (main) main.scrollTop = scroll;
  el.querySelector(".sx-nav-item.is-active")?.scrollIntoView({ block: "nearest" });
  hydrateAvatars(el);
  bindMasterStage(el);
  afterRuangRender(el);
}

function renderPage(): string {
  if (!snap) {
    if (!shouldShowSkeleton(Date.now() - snapWaitSince)) {
      if (!skeletonTimer) {
        skeletonTimer = setTimeout(() => { skeletonTimer = null; if (open && !snap) render(); }, SKELETON_DELAY_MS);
      }
      return "";
    }
    return skeletonListHtml();
  }
  switch (page) {
    case "home":
      return pageHome();
    case "accounts":
      return pageAccounts();
    case "health":
      return pageHealth();
    case "broadcast":
      return pageBroadcast();
    case "notify":
      return pageNotify();
    case "approvals":
      return pageApprovals();
    case "office":
      return pageOffice();
    case "content":
      return pageContent();
    case "transfer":
      return pageTransfer();
    case "stats":
      return pageStats();
    case "routines":
      return pageRoutines();
    case "master":
      return masterPage();
    case "devices":
      return pageDevices();
    case "security":
      return pageSecurity();
  }
}

/** Panah header chat: pulang ke asal ruang, bukan selalu daftar topik Kantor. */
function goBackFromRoom(): void {
  const action = hubBackAction({
    open,
    editorOpen: false,
    roomOpen: true,
    roomOrigin,
    newGroupOpen: false,
    newGroupOrigin: null,
  });
  ruang.open = null;
  ruang.showInfo = false;
  roomOrigin = null;
  if (action === "back-to-messages") {
    close();
    return;
  }
  page = "office";
  officeTab = "rooms";
  render();
}

/**
 * Back Android/Escape saat overlay Hub/chat terbuka. Mengembalikan true bila
 * ditangani di sini; false hanya di layar utama root, tempat app boleh keluar.
 */
export function handleHubBack(): boolean {
  const action = hubBackAction({
    open,
    editorOpen: Boolean(avatarEditor || cookieImportKey),
    roomOpen: isRoomChatView(page, officeTab, Boolean(ruang.open)),
    roomOrigin,
    newGroupOpen: page === "office" && officeTab === "rooms" && Boolean(ruang.showNewGroup),
    newGroupOrigin,
  });
  switch (action) {
    case "none":
      return false;
    case "close-editor":
      avatarEditor = null;
      cookieImportKey = null;
      render();
      return true;
    case "back-to-messages":
    case "back-to-office-topics":
      goBackFromRoom();
      return true;
    case "close-new-group-to-messages":
      ruang.showNewGroup = false;
      newGroupOrigin = null;
      close();
      return true;
    case "close-new-group":
      ruang.showNewGroup = false;
      newGroupOrigin = null;
      render();
      return true;
    case "close-hub":
      close();
      return true;
  }
}

function stat(label: string, value: string | number, tone = ""): string {
  return `<div class="sx-stat ${tone}"><div class="sx-stat-v">${escapeHtml(String(value))}</div><div class="sx-stat-l">${escapeHtml(label)}</div></div>`;
}

function card(title: string, body: string, extra = ""): string {
  return `<section class="sx-card ${extra}"><h3 class="sx-h">${escapeHtml(title)}</h3>${body}</section>`;
}

function pageHome(): string {
  const list = accounts();
  const signed = list.filter(isLoggedIn).length;
  const empty = list.filter(quotaEmpty).length;
  const warm = snap?.warmAccounts.length ?? 0;
  const appr = pendingApprovals().length;
  const doing = tasks.filter((x) => x.status !== "done").length;
  return `
    <div class="sx-stats">
      ${stat(t("Accounts"), list.length)}
      ${stat(t("Signed in"), signed, "ok")}
      ${stat(t("Warm now"), warm)}
      ${stat(t("Quota used up"), empty, empty ? "bad" : "")}
      ${stat(t("Waiting approval"), appr, appr ? "warn" : "")}
      ${stat(t("Open tasks"), doing)}
    </div>
    ${card(
      t("Quick actions"),
      `<div class="sx-row">
        <button class="sx-btn" data-act="wake-all">${tHtml("Wake all")}</button>
        <button class="sx-btn" data-page="broadcast">${tHtml("Broadcast")}</button>
        <button class="sx-btn" data-act="open-rumah">${tHtml("Open memory server")}</button>
        <button class="sx-btn" data-act="quota-sync">${tHtml("Refresh quotas")}</button>
      </div>${wakeStatus ? `<p class="sx-muted">${escapeHtml(wakeStatus)}</p>` : ""}`
    )}
    ${card(
      t("Latest notifications"),
      notifications.slice(0, 5).map(renderNotifyRow).join("") || `<div class="sx-empty">${tHtml("Nothing yet")}</div>`
    )}`;
}

function avatarHtml(a: AccountRecord): string {
  const initial = Array.from(a.alias || "#")[0]?.toUpperCase() ?? "#";
  const override = avatarOverrideUrl(a);
  const url = override ?? a.avatarUrl;
  // Avatar bergerak asli dari akun dipakai hanya kalau pengguna tidak memasang avatar sendiri.
  const video = override ? "" : (avatarVideos[`acc:${a.providerId}:${a.uuid}`] ?? "");
  const vidAttr = video ? ` data-av-video="${escapeHtml(video)}"` : "";
  return `<div class="sx-av">${url ? `<img class="sinaps-av-img" src="${escapeHtml(url)}" alt=""${vidAttr} />` : `<span>${escapeHtml(initial)}</span>`}</div>`;
}

function pageAccounts(): string {
  const list = accounts();
  if (list.length === 0) return `<div class="sx-empty">${tHtml("No accounts yet. Add accounts in Contacts.")}</div>`;
  return `${cookieGuardHtml(sessionStore.guardEnabled !== false, t)}<div class="sx-grid">${list
    .map((a) => {
      const m = meta(a);
      const key = escapeHtml(k(a));
      const warm = snap?.warmAccounts.some((w) => k(w) === k(a));
      const active = snap?.activeAccount && k(snap.activeAccount) === k(a);
      return `<article class="sx-acc ${active ? "is-active" : ""}">
        <div class="sx-acc-head">
          ${avatarHtml(a)}
          <div class="sx-acc-id">
            <div class="sx-acc-name">${escapeHtml(a.alias || a.uuid.slice(0, 8))}</div>
            <div class="sx-muted">${escapeHtml(providerName(a.providerId))}${m.role ? ` · ${escapeHtml(m.role)}` : ""}${m.employee ? ` · ${tHtml("Employee mode")}` : ""}</div>
          </div>
          <span class="sx-dot ${isLoggedIn(a) ? (quotaEmpty(a) ? "bad" : "ok") : "off"}" title="${escapeHtml(a.authState)}"></span>
        </div>
        <dl class="sx-kv">
          <dt>${tHtml("Last active")}</dt><dd>${escapeHtml(fmtTime(computeLastActive(a)))}</dd>
          <dt>${tHtml("Waiting messages")}</dt><dd>${waitingCount(a)}</dd>
          <dt>${tHtml("Quota")}</dt><dd>${escapeHtml(a.quotaText ? tBackend(a.quotaText) : (a.quotaPercent !== null ? `${a.quotaPercent}%` : t("unknown")))}</dd>
          <dt>${tHtml("Session")}</dt><dd>${warm ? tHtml("warm") : tHtml("sleeping")}</dd>
          <dt>${tHtml("Session backup")}</dt><dd>${escapeHtml(vaultLabel(a))}</dd>
        </dl>
        <label class="sx-field"><span>${tHtml("Role label")}</span><input data-meta="role" data-key="${key}" value="${escapeHtml(m.role ?? "")}" maxlength="40" placeholder="${tHtml("e.g. Researcher")}"/></label>
        ${checkbox(`emp-${key}`, Boolean(m.employee), t("Employee mode (this account can receive coded tasks on the Office board)"), `data-meta="employee" data-key="${key}"`)}
        <label class="sx-field"><span>${tHtml("Account memory")}</span><textarea data-meta="memory" data-key="${key}" rows="2" maxlength="4000" placeholder="${tHtml("Facts this account should always know")}">${escapeHtml(m.memory ?? "")}</textarea></label>
        ${desktopControlsHtml(a, key)}
        ${sessionCardHtml(a.providerId, k(a), sessionStore.accounts[sessionKey(a.providerId, a.uuid)], sessionBusy.has(sessionKey(a.providerId, a.uuid)), fmtTime, t)}
        ${accountMachinesHtml(a, key)}
        <div class="sx-row">
          <button class="sx-btn" data-act="open-acc" data-key="${key}">${tHtml("Open")}</button>
          <button class="sx-btn" data-act="rename" data-key="${key}">${tHtml("Rename")}</button>
          <button class="sx-btn" data-act="avatar" data-key="${key}">${tHtml("Avatar")}</button>
          <button class="sx-btn" data-act="cookie" data-key="${key}">${tHtml("Import cookie")}</button>
          ${vaultButtonsHtml(a, key)}
          <button class="sx-btn" data-act="reload-acc" data-key="${key}">${tHtml("Reload")}</button>
          <button class="sx-btn sx-warn" data-act="logout-acc" data-key="${key}">${tHtml("Sign out session")}</button>
          <button class="sx-btn sx-danger" data-act="remove-acc" data-key="${key}">${tHtml("Delete")}</button>
        </div>
      </article>`;
    })
    .join("")}</div>`;
}

function healthScore(a: AccountRecord): number {
  let s = 100;
  if (!isLoggedIn(a)) s -= 60;
  if (quotaEmpty(a)) s -= 30;
  else if (a.quotaPercent !== null && a.quotaPercent <= 20) s -= 15;
  if (a.cookieExpiresAtMs && a.cookieExpiresAtMs - Date.now() < 24 * 3_600_000) s -= 15;
  if ((snap?.accountErrors ?? []).some((e) => e.providerId === a.providerId && e.uuid === a.uuid)) s -= 20;
  return Math.max(0, s);
}

function pageHealth(): string {
  const rows = accounts()
    .map((a) => {
      const score = healthScore(a);
      const warm = snap?.warmAccounts.some((w) => k(w) === k(a));
      const exp = a.cookieSessionOnly
        ? t("session cookie")
        : a.cookieExpiresAtMs
          ? new Date(a.cookieExpiresAtMs).toLocaleString(dateLocale())
          : t("unknown");
      const err = (snap?.accountErrors ?? []).find((e) => e.providerId === a.providerId && e.uuid === a.uuid);
      return `<tr>
        <td>${escapeHtml(accLabel(a))}</td>
        <td><span class="sx-score ${score >= 80 ? "ok" : score >= 50 ? "warn" : "bad"}">${score}</span></td>
        <td>${escapeHtml(a.authState)}</td>
        <td>${warm ? tHtml("warm") : "—"}</td>
        <td>${escapeHtml(a.quotaText ? tBackend(a.quotaText) : (a.quotaPercent !== null ? `${a.quotaPercent}%` : "—"))}</td>
        <td>${escapeHtml(exp)}</td>
        <td>${escapeHtml(vaultLabel(a))}</td>
        <td>${err ? escapeHtml(tBackend(err.message)) : ""}</td>
      </tr>`;
    })
    .join("");
  const providers = Array.from(new Set(accounts().map((a) => a.providerId)));
  return `
    ${card(
      t("Automation"),
      `${checkbox("set-autoswitch", settings.autoSwitchOnQuota, t("Switch to another account of the same platform when the active one runs out of quota"))}
       ${checkbox("set-tokenrefresh", settings.tokenRefresh, t("Keep sessions fresh: open accounts in the background (at most once an hour) when their cookie expires within 24 hours"))}
       <p class="sx-muted">${tHtml("Keeping sessions fresh only helps when the site renews its cookie on visit. Sites that need a new login still need you.")}</p>
       <div class="sx-row">
         <button class="sx-btn" data-act="wake-all">${tHtml("Wake all")}</button>
         <button class="sx-btn" data-act="quota-sync">${tHtml("Refresh quotas")}</button>
         ${providers.map((p) => `<button class="sx-btn" data-act="proxy-check" data-pid="${escapeHtml(p)}">${tHtml("Check proxies")}: ${escapeHtml(providerName(p))}</button>`).join("")}
       </div>
       ${wakeStatus ? `<p class="sx-muted">${escapeHtml(wakeStatus)}</p>` : ""}`
    )}
    ${card(
      t("App CPU / RAM (total for the whole app)"),
      `<p class="sx-muted">${tHtml("All account pages share one browser engine, so usage can only be measured for the whole app. Warm accounts are the ones using memory now.")}</p>
       <div class="sx-row"><button class="sx-btn" data-act="resource">${tHtml("Measure now")}</button></div>
       ${resourceText ? `<p>${escapeHtml(resourceText)}</p>` : ""}
       <p class="sx-muted">${tHtml("Warm now")}: ${escapeHtml((snap?.warmAccounts ?? []).map((w) => findAcc(k(w))?.alias ?? w.uuid.slice(0, 6)).join(", ") || "—")}</p>`
    )}
    ${card(
      t("Session backup"),
      `<p class="sx-muted">${tHtml("Cookies you import (or save with Save session backup) are kept as an encrypted copy per account, so Restore session can put them back if the in-app browser loses or expires them.")}</p>
       <p class="sx-muted">${vaultBackend === "android-keystore"
         ? tHtml("On Android the copy is encrypted with AES-256-GCM using a key held in Android Keystore that cannot be exported.")
         : tHtml("On this device the copy is encrypted with AES-256-GCM using a random key file in the app data folder (readable only by your user). Someone who can read the app data folder can also read the key.")}</p>
       <p class="sx-muted">${tHtml("Honest limit: the in-app browser keeps its own cookie database, which is managed by the system WebView and is not encrypted by Sinaps Hub. Signing out or deleting an account also deletes its backup.")}</p>`
    )}
    ${card(
      t("Account health"),
      `<div class="sx-table-wrap"><table class="sx-table"><thead><tr>
        <th>${tHtml("Account")}</th><th>${tHtml("Score")}</th><th>${tHtml("Login")}</th><th>${tHtml("Session")}</th><th>${tHtml("Quota")}</th><th>${tHtml("Cookie expires")}</th><th>${tHtml("Session backup")}</th><th>${tHtml("Error")}</th>
      </tr></thead><tbody>${rows}</tbody></table></div>`
    )}`;
}

function pageBroadcast(): string {
  return card(
    t("Broadcast to many accounts"),
    `<p class="sx-muted">${tHtml("Sends the same message to every selected account, across all platforms, one after another.")}</p>
     <textarea id="bc-text" class="sx-textarea" rows="4" maxlength="20000" placeholder="${tHtml("Message")}"></textarea>
     ${checkbox("bc-memory", true, t("Add each account's memory at the start"))}
     <div class="sx-row"><button class="sx-btn" data-act="bc-all">${tHtml("Select all")}</button><button class="sx-btn" data-act="bc-none">${tHtml("Select none")}</button></div>
     ${accountPicker("bc", selectedBroadcast)}
     <div class="sx-row"><button class="sx-btn sx-primary" data-act="bc-send" ${broadcastRunning ? "disabled" : ""}>${broadcastRunning ? tHtml("Sending…") : tHtml("Send")}</button></div>
     <ul class="sx-list">${Object.entries(broadcastStatus)
       .map(([key, s]) => `<li>${escapeHtml(findAcc(key) ? accLabel(findAcc(key) as AccountRecord) : key)}: ${escapeHtml(s)}</li>`)
       .join("")}</ul>`
  );
}

function renderNotifyRow(n: NotifyItem): string {
  return `<div class="sx-note ${n.read ? "" : "is-unread"}">
    <div class="sx-note-t">${escapeHtml(n.title)} <span class="sx-muted">· ${escapeHtml(fmtTime(n.at))}</span></div>
    <div class="sx-note-b">${escapeHtml(n.body)}</div>
    ${n.providerId && n.uuid ? `<button class="sx-link" data-act="open-acc" data-key="${escapeHtml(`${n.providerId}:${n.uuid}`)}">${tHtml("Open")}</button>` : ""}
  </div>`;
}

function pageNotify(): string {
  return card(
    t("Notification center"),
    `<div class="sx-row"><button class="sx-btn" data-act="notify-read">${tHtml("Mark all read")}</button><button class="sx-btn" data-act="notify-clear">${tHtml("Clear")}</button></div>
     ${notifications.map(renderNotifyRow).join("") || `<div class="sx-empty">${tHtml("Nothing yet")}</div>`}`
  );
}

function pageApprovals(): string {
  const list = pendingApprovals();
  const cards = phoneRequestCards() + list
    .map((p, i) => {
      const cat = categorize(p.req);
      return `<div class="sx-approval">
        <div class="sx-note-t">${escapeHtml(p.acc ? accLabel(p.acc) : (p.groupName ?? ""))} ${p.req.provider === "desktop" ? `<span class="sx-tag bad">${tHtml("Computer · PIN")}</span>` : ""} <span class="sx-tag ${cat === "sensitive" ? "bad" : ""}">${tHtml(cat === "sensitive" ? "Sensitive" : cat === "run" ? "Run" : cat === "write" ? "Write" : "Read")}</span></div>
        <div class="sx-note-b">${escapeHtml(p.req.summary)}</div>
        <div class="sx-row">${p.req.options
          .map(
            (o) =>
              `<button class="sx-btn ${o.destructive ? "sx-danger" : ""}" data-act="approve" data-idx="${i}" data-decision="${escapeHtml(o.decision)}" data-sensitive="${cat === "sensitive" || o.destructive ? "1" : "0"}">${escapeHtml(t(o.label))}</button>`
          )
          .join("")}</div>
      </div>`;
    })
    .join("");
  const rules = accounts()
    .filter(isLoggedIn)
    .map((a) => {
      const r = meta(a).autoApprove ?? { enabled: false, read: true, write: false, run: false };
      const key = escapeHtml(k(a));
      return `<div class="sx-rule"><div class="sx-acc-name">${escapeHtml(accLabel(a))}</div>
        ${checkbox(`aa-en-${key}`, r.enabled, t("Auto Approve"), `data-aa="enabled" data-key="${key}"`)}
        ${checkbox(`aa-r-${key}`, r.read, t("Read"), `data-aa="read" data-key="${key}"`)}
        ${checkbox(`aa-w-${key}`, r.write, t("Write"), `data-aa="write" data-key="${key}"`)}
        ${checkbox(`aa-x-${key}`, r.run, t("Run"), `data-aa="run" data-key="${key}"`)}
      </div>`;
    })
    .join("");
  const log = approvalLog
    .slice(0, 100)
    .map(
      (l) =>
        `<li><span class="sx-muted">${escapeHtml(new Date(l.at).toLocaleString(dateLocale()))}</span> ${escapeHtml(l.account)} — ${escapeHtml(l.decision)}${l.auto ? ` (${tHtml("auto")})` : ""}: ${escapeHtml(l.summary)}</li>`
    )
    .join("");
  return `
    ${card(t("Waiting for you"), cards || `<div class="sx-empty">${tHtml("No approvals waiting")}</div>`)}
    ${card(
      t("Auto Approve per account"),
      `<p class="sx-muted">${tHtml("Only the safest option (allow once) is chosen automatically. Sending, paying, deleting, posting and password requests are never approved automatically. The emergency stop pauses everything.")}</p>
       ${checkbox("set-pin-sensitive", settings.pinForSensitive, t("Ask for my PIN before I approve sensitive requests"))}
       ${rules || `<div class="sx-empty">${tHtml("No signed-in accounts yet. Add accounts in Contacts.")}</div>`}`
    )}
    ${card(t("History"), `<ul class="sx-list">${log || `<li class="sx-muted">${tHtml("Nothing yet")}</li>`}</ul>`)}`;
}

function accountSelect(id: string, list: AccountRecord[], selected = ""): string {
  return `<select id="${id}" class="sx-select"><option value="">${tHtml("Choose account")}</option>${list
    .map((a) => `<option value="${escapeHtml(k(a))}" ${selected === k(a) ? "selected" : ""}>${escapeHtml(accLabel(a))}</option>`)
    .join("")}</select>`;
}

function pageOffice(): string {
  const tabs: Array<[typeof officeTab, string]> = [
    ["rooms", "Ruang Sinaps"],
    ["tasks", "Task board"],
    ["review", "Review room"],
    ["library", "Library"],
    ["server", "Server & safeguards"],
  ];
  const head = `<div class="sx-tabs">${tabs
    .map(([id, label]) => `<button class="sx-tab ${officeTab === id ? "is-active" : ""}" data-office="${id}" aria-pressed="${officeTab === id}">${tHtml(label)}</button>`)
    .join("")}</div>`;
  if (officeTab === "rooms") return head + officeRooms();
  if (officeTab === "tasks") return head + officeTasks();
  if (officeTab === "review") return head + officeReview();
  if (officeTab === "library") return head + officeLibrary();
  return head + officeServerPage();
}

// ------------------------------------------------------------------ Ruang Sinaps lewat server (Gelombang I)
// Aktif hanya bila alamat Supabase + publishable key diisi dan pengguna menekan "Masuk". Tanpa itu: lokal.
const RUANG_SESSION = "office.ruangSession";
let ruangClient: RuangServerClient | null = null;
let ruangClientSig = "";
const srv = {
  rooms: [] as ServerRoom[],
  members: {} as Record<string, ServerMember[]>,
  msgs: {} as Record<string, ServerMessage[]>,
  /** Cuplikan pesan terakhir tiap ruang (daftar Pesan utama); bukan cache riwayat. */
  latest: {} as Record<string, ServerMessage>,
  error: "",
  loadedAt: 0,
};
let srvPollTimer: number | null = null;
let srvPolling = false;
let roomCreateError = "";
let devAddError = "";
let devDraft: Record<string, string> = {};
let srvAutoBusy = false;
let srvAutoLastTry = 0;
/** Tanda tangan baris ruang server yang terakhir digambar daftar Pesan utama. */
let srvRowsSig = "";

function srvRowsSignature(): string {
  return srv.rooms.map((r) => `${r.id}:${srv.latest[r.id]?.id ?? 0}`).join(",");
}

/**
 * Data ruang server berubah di sisi Hub (masuk otomatis sesudah brankas dibuka,
 * refresh dari tab Ruang Sinaps): gambar ulang daftar utama (Pesan) supaya baris
 * ruang server muncul tanpa menunggu snapshot backend berubah. Hanya bila tanda
 * tangannya berubah, jadi tidak ada lingkaran render <-> refresh.
 */
function notifyMainRoomsChanged(): void {
  const sig = srvRowsSignature();
  if (sig === srvRowsSig) return;
  srvRowsSig = sig;
  if (snap) snapshotSink?.(snap);
}

function ruangServerClient(): RuangServerClient | null {
  const base = supabaseBase(officeServer.supabaseUrl);
  if (!base || !vaultUnlocked()) return null;
  const key = vaultGet(OFFICE_SUPA_KEY);
  if (!key) return null;
  if (ruangClient && ruangClientSig === `${base}|${key}`) return ruangClient;
  let session: RuangSession | null = null;
  try {
    const raw = vaultGet(RUANG_SESSION);
    session = raw ? (JSON.parse(raw) as RuangSession) : null;
  } catch {
    session = null;
  }
  ruangClient = new RuangServerClient(base, key, officeHttp, session, (x) => {
    void vaultSet(RUANG_SESSION, x ? JSON.stringify(x) : null).catch(() => undefined);
  });
  ruangClientSig = `${base}|${key}`;
  return ruangClient;
}

/** Galat jaringan mentah -> saran manusiawi; galat lain diteruskan apa adanya. */
function networkErrorText(e: unknown): string | null {
  return isNetworkErrorText(errText(e))
    ? t("Could not reach the server. Check your internet connection (and Tailscale/VPN if you use one), then try again.")
    : null;
}

function srvErrorText(e: unknown): string {
  if (e instanceof RuangServerError) {
    const known: Record<string, string> = {
      ANON_DISABLED: t("Ruang Sinaps server: turn on Anonymous sign-ins in Supabase (Authentication > Sign In / Providers) first."),
      UNAUTHORIZED: t("Ruang Sinaps server: access refused. Sign in again or check the key."),
      SCHEMA_MISSING: t("Ruang Sinaps server: schema.sql has not been run yet."),
      NOT_SIGNED_IN: t("Ruang Sinaps server: not signed in yet."),
      EMPTY: t("Message is empty"),
    };
    return known[e.code] ?? t("Ruang Sinaps server error (HTTP {0}): {1}", e.status, e.message.slice(0, 160));
  }
  return networkErrorText(e) ?? errText(e);
}

/** Ambil daftar ruang (+ anggota) dan pesan baru (keyset) untuk ruang yang sedang dibuka. */
async function srvRefresh(openRoomId?: string): Promise<void> {
  const c = ruangServerClient();
  if (!c?.signedIn) return;
  try {
    if (!openRoomId || Date.now() - srv.loadedAt > 60_000) {
      srv.rooms = await c.listRooms();
      srv.loadedAt = Date.now();
      // Metadata topik ruang server mengikuti server (lastReadAt tetap per perangkat).
      for (const r of srv.rooms) {
        const m = topicMeta(`${SERVER_ROOM_PREFIX}${r.id}`);
        Object.assign(m, topicMetaFromServer(r));
      }
      saveRuang();
      // Cuplikan pesan terakhir untuk daftar Pesan utama (satu query; gagal = cuplikan kosong saja).
      srv.latest = await c.fetchLatestMessages(srv.rooms.map((r) => r.id)).catch(() => srv.latest);
    }
    const ids = openRoomId ? [openRoomId] : [];
    for (const id of ids) {
      srv.members[id] = await c.listMembers(id);
      const cache = srv.msgs[id] ?? [];
      const after = cache.length ? cache[cache.length - 1].id : 0;
      const fresh = await c.fetchMessages(id, after);
      if (fresh.length || !srv.msgs[id]) srv.msgs[id] = mergeMessages(cache, fresh);
      const me = c.userKey;
      const last = srv.msgs[id][srv.msgs[id].length - 1]?.id;
      if (me && last) await c.touchPresence(id, me, last).catch(() => undefined);
    }
    srv.error = "";
  } catch (e) {
    srv.error = srvErrorText(e);
  }
}

/**
 * Masuk server otomatis bila konfigurasi + key tersimpan dan brankas terbuka.
 * Sesi lama di brankas dipakai lagi; bila belum ada sesi, anonymous sign-in
 * dibuat sendiri (pengguna sudah pernah mengatur server + Tes koneksi).
 * Sesudah masuk, daftar ruang diambil supaya ruang lama tampil lagi.
 */
async function srvAutoSignIn(force = false): Promise<void> {
  if (srvAutoBusy) return;
  const c = ruangServerClient();
  if (!c) return;
  if (c.signedIn) {
    if (force || Date.now() - srv.loadedAt > 60_000) {
      srvAutoBusy = true;
      try { await srvRefresh(); render(); notifyMainRoomsChanged(); } finally { srvAutoBusy = false; }
    }
    return;
  }
  if (!force && Date.now() - srvAutoLastTry < 30_000) return;
  srvAutoBusy = true;
  srvAutoLastTry = Date.now();
  try {
    await c.signInAnonymous();
    srv.loadedAt = 0;
    await srvRefresh();
    srv.error = "";
  } catch (e) {
    srv.error = srvErrorText(e);
  } finally {
    srvAutoBusy = false;
    render();
    notifyMainRoomsChanged();
  }
}

/**
 * Pindah ke tab Ruang Sinaps dan buka topik ruang server ini.
 * Ruang hasil buat/gabung dimasukkan ke daftar lokal dulu (tanpa dobel), lalu
 * daftar+anggota+pesan di-refresh; bila refresh gagal/kosong ruangnya tetap terbuka.
 */
async function openServerRoom(room: ServerRoom, origin: RoomOrigin = "office"): Promise<void> {
  srv.rooms = mergeCreatedRoom(srv.rooms, room);
  page = "office";
  officeTab = "rooms";
  roomOrigin = origin;
  ruang.open = `${SERVER_ROOM_PREFIX}${room.id}`;
  ruang.showInfo = false;
  ruang.showNewGroup = false;
  ruangScrollBottom = true;
  // Overlay dipakai sebagai wadah layar chat; render() menggambarnya chat-first
  // tanpa chrome Hub. openHub sekalian memuat status brankas.
  openHub("office");
  srv.loadedAt = 0;
  await srvRefresh(room.id);
  srv.rooms = mergeCreatedRoom(srv.rooms, room);
  ruangScrollBottom = true;
  render();
}

function serverTopics(): GroupChatRecord[] {
  const c = ruangClient;
  if (!c?.signedIn) return [];
  return srv.rooms.map((r) => {
    const members = srv.members[r.id] ?? [];
    const names = new Map(members.map((m) => [m.member_key, m.display_name] as [string, string]));
    const keys = members.map((m) => memberKeyToAccount(m.member_key)).filter((x): x is { providerId: string; uuid: string } => !!x) as AccountKey[];
    const roles = members
      .filter((m) => m.role !== "member")
      .map((m) => ({ member: memberKeyToAccount(m.member_key), role: m.role === "owner" ? t("Owner") : t("Admin") }))
      .filter((x) => x.member) as GroupChatRecord["memberRoles"];
    return {
      id: `${SERVER_ROOM_PREFIX}${r.id}`,
      name: r.name,
      members: keys,
      createdAtMs: 0,
      messages: (srv.msgs[r.id] ?? []).map((m) => serverMessageToChat(m, c.userKey, names)) as unknown as GroupChatMessage[],
      sharedContext: "",
      sharedSkills: [],
      memberRoles: roles,
    };
  });
}

/** Polling hemat: hanya saat topik server sedang terbuka di layar. */
function srvSyncPolling(): void {
  const want = open && page === "office" && officeTab === "rooms" && !!ruang.open?.startsWith(SERVER_ROOM_PREFIX);
  if (want && srvPollTimer === null) {
    const every = officeServer.lowEgressPolling ? 15_000 : 6_000;
    srvPollTimer = window.setInterval(() => {
      if (srvPolling || !ruang.open?.startsWith(SERVER_ROOM_PREFIX)) return;
      srvPolling = true;
      const before = JSON.stringify(srv.msgs[ruang.open.slice(SERVER_ROOM_PREFIX.length)]?.slice(-1) ?? []);
      void srvRefresh(ruang.open.slice(SERVER_ROOM_PREFIX.length)).finally(() => {
        srvPolling = false;
        const id = ruang.open?.slice(SERVER_ROOM_PREFIX.length) ?? "";
        if (JSON.stringify(srv.msgs[id]?.slice(-1) ?? []) !== before) render();
      });
    }, every);
  } else if (!want && srvPollTimer !== null) {
    window.clearInterval(srvPollTimer);
    srvPollTimer = null;
  }
}

/** Topik server: simpan perubahan metadata ke server (hanya owner ruang yang berhasil). */
async function pushServerTopic(gid: string): Promise<void> {
  if (!gid.startsWith(SERVER_ROOM_PREFIX)) return;
  const c = ruangServerClient();
  if (!c?.signedIn) return;
  const m = topicMeta(gid);
  try {
    const ok = await c.updateTopic(gid.slice(SERVER_ROOM_PREFIX.length), {
      icon: m.icon ?? "",
      topic_order: m.pinned ? 1 : 0,
      closed_at: m.closed ? new Date().toISOString() : null,
      pinned_message_id: serverMessageNumber(m.pinnedMsgId),
    });
    if (!ok) setFlash(t("Only the room owner can change this topic on the server; the change is kept on this device only."));
  } catch (e) {
    setFlash(srvErrorText(e));
  }
}

// ------------------------------------------------------------------ Ruang Sinaps lewat Telegram (Gelombang M)
// Jenis server ketiga, sejajar Supabase/Cloudflare. Bawaan mati; aktif hanya bila Chat ID grup + token bot
// utama diisi dan sakelar dinyalakan. Token bot (utama + per kru) hanya di brankas PIN perangkat ini.
// Pesan Telegram disimpan di perangkat ini saja (tidak ikut sinkron), karena getUpdates hanya menyimpan
// pesan yang belum diambil selama 24 jam. Tidak ada AI jawab otomatis.
const OFFICE_TG_READER = "office.telegram.reader";
const OFFICE_TG_CREW = "office.telegram.bot.";
let tgStore: TgStore = (() => {
  const s = loadJson<TgStore | null>("telegramRuang", null);
  return s && s.chatId === officeServer.telegramChatId ? s : emptyStore(officeServer.telegramChatId);
})();
const tgState = {
  error: "",
  failures: 0,
  polling: false,
  stopped: false,
  sending: new Set<string>(),
  /** Teks yang kirimannya gagal tanpa kepastian (jaringan putus/5xx): mungkin sudah sampai di Telegram. */
  uncertain: new Map<string, string>(),
  setup: null as null | { botName: string; chatTitle: string; items: SetupItem[] },
};
/** Satu objek per token supaya masa tunggu 429 berlaku untuk semua panggilan bot itu. */
const tgBots = new Map<string, TelegramBot>();

function saveTg(): void {
  saveJson("telegramRuang", tgStore);
}

function tgCrewName(accKey: string): string {
  return `${OFFICE_TG_CREW}${accKey}`;
}

function tgBot(token: string): TelegramBot {
  let b = tgBots.get(token);
  if (!b) {
    b = new TelegramBot(token, officeHttp);
    tgBots.set(token, b);
  }
  return b;
}

function tgReaderToken(): string | null {
  if (!vaultUnlocked()) return null;
  const tok = vaultGet(OFFICE_TG_READER);
  return tok && validBotToken(tok) ? tok : null;
}

function tgReaderBot(): TelegramBot | null {
  const tok = tgReaderToken();
  return tok ? tgBot(tok) : null;
}

function tgActive(): boolean {
  return officeServer.telegramEnabled && !!validChatId(officeServer.telegramChatId) && !!tgReaderToken();
}

function tgCrewTokens(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!vaultUnlocked()) return out;
  for (const name of vaultNames()) {
    if (!name.startsWith(OFFICE_TG_CREW)) continue;
    const tok = vaultGet(name);
    if (tok && validBotToken(tok)) out[name.slice(OFFICE_TG_CREW.length)] = tok;
  }
  return out;
}

function tgErrorText(e: unknown): string {
  if (e instanceof TelegramError) {
    const known: Record<string, string> = {
      UNAUTHORIZED: t("Telegram: the bot token was rejected. Check it in BotFather and save it again."),
      FORBIDDEN: t("Telegram: the bot is not in the group or was removed. Add it to the group again."),
      CONFLICT: t("Telegram: this bot has a webhook, so the app cannot fetch messages. Remove the webhook below."),
      NOT_ADMIN: t("Telegram: the bot must be an admin with this right in the group."),
      NOT_FOUND: t("Telegram: group or bot not found. Check the Chat ID."),
    };
    if (e.code === "RATE_LIMITED") return t("Telegram asks to slow down: waiting {0} seconds before trying again.", e.retryAfterSec ?? 30);
    return known[e.code] ?? t("Telegram error (HTTP {0}): {1}", e.status, e.message.slice(0, 160));
  }
  return networkErrorText(e) ?? errText(e);
}

function telegramTopics(): GroupChatRecord[] {
  if (!tgActive()) return [];
  const threads = [{ threadId: TG_GENERAL_THREAD, name: "General" }, ...tgStore.topics];
  return threads.map((tp) => {
    const msgs = messagesToChat(tgStore, tp.threadId);
    const members = new Map<string, AccountKey>();
    for (const m of msgs) if (m.sender) members.set(k(m.sender), m.sender as AccountKey);
    return {
      id: `${TG_ROOM_PREFIX}${tp.threadId}`,
      name: `Telegram · ${tp.threadId === TG_GENERAL_THREAD ? t("General") : tp.name}`,
      members: Array.from(members.values()),
      createdAtMs: 0,
      messages: msgs as unknown as GroupChatMessage[],
      sharedContext: "",
      sharedSkills: [],
      memberRoles: [],
    };
  });
}

function tgWantPoll(): boolean {
  return open && page === "office" && officeTab === "rooms" && !!ruang.open?.startsWith(TG_ROOM_PREFIX) && tgActive() && !tgState.stopped;
}

/** Long polling hanya selama topik Telegram terbuka di layar; 429 menunggu retry_after, galat lain backoff. */
function tgSyncPolling(): void {
  if (!tgWantPoll() || tgState.polling) return;
  tgState.polling = true;
  void (async () => {
    try {
      while (tgWantPoll()) {
        const bot = tgReaderBot();
        if (!bot) break;
        const prevErr = tgState.error;
        const r = await pollOnce(tgStore, bot, { timeoutSec: officeServer.lowEgressPolling ? 25 : 10, failures: tgState.failures });
        tgState.failures = r.error && !r.stop ? tgState.failures + 1 : 0;
        tgState.error = r.error ? tgErrorText(r.error) : "";
        if (r.stop) tgState.stopped = true;
        saveTg();
        if (r.newMessages || r.stop || tgState.error !== prevErr) render();
        if (r.stop) break;
        const wait = r.delayMs || (officeServer.lowEgressPolling ? 3000 : 500);
        await new Promise((res) => window.setTimeout(res, wait));
      }
    } finally {
      tgState.polling = false;
    }
  })();
}

async function tgSend(gid: string, text: string, hasFiles: boolean): Promise<void> {
  const thread = tgThreadOf(gid);
  const reader = tgReaderToken();
  if (thread === null || !reader || !tgActive() || !text) return;
  if (hasFiles) {
    setFlash(t("Attachments are not supported in Telegram topics yet."));
    return;
  }
  if (ruang.topics[gid]?.closed) {
    setFlash(t("This topic is closed"));
    return;
  }
  // Satu kiriman per topik dalam satu waktu: ketukan ganda tidak membuat pesan dobel.
  if (tgState.sending.has(gid)) return;
  // Bot API tidak punya kunci idempoten: bila kiriman sebelumnya putus di tengah jalan, tanya dulu sebelum mengulang.
  if (tgState.uncertain.get(gid) === text && !window.confirm(t("The previous send may already be in the Telegram topic. Send it again?"))) return;
  tgState.sending.add(gid);
  const sendAs = (document.getElementById(`tg-sendas-${gid}`) as HTMLSelectElement | null)?.value ?? "";
  const acc = sendAs ? findAcc(sendAs) : undefined;
  const authorKey = acc ? k(acc) : null;
  const pick = pickBot(authorKey, tgCrewTokens(), reader);
  const label = acc ? accLabel(acc) : null;
  try {
    await sendOnce(tgStore, tgBot(pick.token), {
      clientId: uid("tg-"),
      threadId: thread,
      text,
      senderName: pick.prefixName ? label : null,
      displayName: label ?? undefined,
      authorKey,
      replyTo: tgMessageNumber(ruang.replyTo[gid]),
    });
    saveTg();
    tgState.uncertain.delete(gid);
    delete ruang.replyTo[gid];
    const input = document.getElementById(`room-msg-${gid}`) as HTMLInputElement | null;
    if (input) input.value = "";
    ruangScrollBottom = true;
    render();
  } catch (e) {
    const unsure = e instanceof TelegramError && (e.code === "NETWORK" || e.code === "SERVER" || e.code === "BAD_RESPONSE");
    if (unsure) tgState.uncertain.set(gid, text);
    else tgState.uncertain.delete(gid);
    setFlash(tgErrorText(e));
  } finally {
    tgState.sending.delete(gid);
  }
}

async function tgReact(id: string): Promise<void> {
  const bot = tgReaderBot();
  const msg = tgMessageNumber(id);
  if (!bot || !msg || !tgActive()) return;
  const mine = reactions[id]?.[0];
  try {
    await bot.setReaction(tgStore.chatId, msg, mine ? toTgReaction(mine) : null);
  } catch (e) {
    setFlash(tgErrorText(e));
  }
}

async function tgPin(id: string, wasPinned: boolean): Promise<void> {
  const bot = tgReaderBot();
  const msg = tgMessageNumber(id);
  if (!bot || !msg || !tgActive()) return;
  try {
    if (wasPinned) await bot.unpin(tgStore.chatId, msg);
    else await bot.pin(tgStore.chatId, msg);
  } catch (e) {
    setFlash(`${tgErrorText(e)} ${t("The pin is kept on this device only.")}`);
  }
}

function tgTopicExtras(g: GroupChatRecord): string {
  const gid = escapeHtml(g.id);
  const crew = tgCrewTokens();
  const signed = accounts().filter(isLoggedIn);
  return `<h4 class="sx-sub">${tHtml("Telegram topic")}</h4>
    <p class="sx-muted">${tHtml("Topic number in Telegram:")} <code>${escapeHtml(g.id.slice(TG_ROOM_PREFIX.length))}</code></p>
    <label class="sx-field"><span>${tHtml("Send as")}</span><select id="tg-sendas-${gid}" class="sx-select"><option value="">${tHtml("Me (main bot)")}</option>${signed
      .map((a) => `<option value="${escapeHtml(k(a))}">${escapeHtml(accLabel(a))}${crew[k(a)] ? "" : ` · ${tHtml("main bot + name")}`}</option>`)
      .join("")}</select></label>
    <p class="sx-muted">${tHtml("AI accounts in this app do not answer Telegram topics automatically. Messages sent from this app are kept on this device, because a bot does not receive its own messages or messages from other bots.")}</p>`;
}

function telegramCard(): string {
  const chat = validChatId(officeServer.telegramChatId);
  const reader = tgReaderToken();
  let state: string;
  if (!officeServer.telegramEnabled) state = `<div class="sx-status warn">${tHtml("Off. Telegram is optional; nothing is sent until you turn it on.")}</div>`;
  else if (!chat) state = `<div class="sx-status warn">${tHtml("Group Chat ID not filled in")}</div>`;
  else if (!vaultUnlocked()) state = `<div class="sx-status warn">${tHtml("Unlock the vault in Security to use saved keys.")}</div>`;
  else if (!reader) state = `<div class="sx-status warn">${tHtml("Main bot token not saved in the vault")}</div>`;
  else if (tgState.stopped) state = `<div class="sx-status warn">${tHtml("Stopped because of an error. Fix it, then press Save or Check setup.")}</div>`;
  else state = `<div class="sx-status ok">${tHtml("On. {0} Telegram topics appear in Ruang Sinaps.", tgStore.topics.length + 1)}</div>`;
  const setupLabels: Record<SetupItem["key"], [string, string]> = {
    privacy: [t("Privacy mode is off: the bot can read people's messages"), t("Privacy mode is on: in BotFather run /setprivacy, choose the bot, Disable, then remove and re-add the bot to the group")],
    forum: [t("The group is a supergroup with Topics turned on"), t("Topics are off: in the group settings turn on Topics")],
    admin: [t("The bot is an admin in the group"), t("The bot is not an admin: make it an admin in the group")],
    pin: [t("The bot can pin messages"), t("The bot cannot pin messages: give it the Pin messages right")],
    topics: [t("The bot can create topics"), t("The bot cannot create topics: give it the Manage topics right")],
  };
  const setup = tgState.setup
    ? `<p class="sx-muted">${tHtml("Bot")}: ${escapeHtml(tgState.setup.botName)} · ${tHtml("Group")}: ${escapeHtml(tgState.setup.chatTitle)}</p>${tgState.setup.items
        .map((i) => `<div class="sx-status ${i.ok ? "ok" : "warn"}">${escapeHtml(setupLabels[i.key][i.ok ? 0 : 1])}</div>`)
        .join("")}`
    : "";
  const crew = tgCrewTokens();
  const signed = accounts().filter(isLoggedIn);
  const steps = [
    "In Telegram open @BotFather, send /newbot, pick a name and a username ending in bot, then copy the token.",
    "In BotFather send /setprivacy, choose the bot and pick Disable, so the bot can read people's messages in the group.",
    "Create a Telegram group, open its settings and turn on Topics (the group becomes a supergroup).",
    "Add the bot to the group and make it an admin with the rights Pin messages and Manage topics.",
    "Find the group Chat ID (it starts with -100): for example forward a message from the group to @RawDataBot or @getidsbot and copy chat id.",
    "Here: fill in the Chat ID, turn Telegram on, Save, then Set token for the main bot and press Check setup.",
    "Optional: make one bot per crew member in BotFather (add each to the group) and set its token below, so each crew member shows with their own name and photo.",
  ];
  return card(
    t("Ruang Sinaps over Telegram"),
    `${state}
     ${tgState.error ? `<div class="sx-status warn">${escapeHtml(tgState.error)}</div>` : ""}
     <p class="sx-muted">${tHtml("A third server type next to Supabase and Cloudflare: a Telegram group with Topics. Each Telegram topic becomes a topic in Ruang Sinaps. Only the official Telegram Bot API is used.")}</p>
     ${checkbox("tg-enabled", officeServer.telegramEnabled, t("Use Telegram for Ruang Sinaps"))}
     <label class="sx-field"><span>${tHtml("Group Chat ID")}</span><input id="tg-chat" class="sx-input" value="${escapeHtml(officeServer.telegramChatId)}" placeholder="-1001234567890"/></label>
     <div class="sx-row"><button class="sx-btn sx-primary" data-act="tg-save">${tHtml("Save")}</button></div>
     <div class="sx-row"><span>${tHtml("Main bot token")}: ${officeKeyState(OFFICE_TG_READER)}</span><button class="sx-btn" data-act="tg-key">${tHtml("Set token")}</button></div>
     <div class="sx-row"><button class="sx-btn" data-act="tg-check">${tHtml("Check setup")}</button><button class="sx-btn" data-act="tg-refresh">${tHtml("Fetch new messages now")}</button>${tgState.error && tgState.stopped ? `<button class="sx-btn" data-act="tg-webhook">${tHtml("Remove webhook")}</button>` : ""}</div>
     ${setup}
     <h4 class="sx-sub">${tHtml("Topics")}</h4>
     <div class="sx-row"><input id="tg-topic-name" class="sx-input" maxlength="128" placeholder="${tHtml("New topic name")}"/><button class="sx-btn" data-act="tg-topic-create">${tHtml("Create in Telegram")}</button></div>
     <div class="sx-row"><input id="tg-topic-id" class="sx-input" inputmode="numeric" maxlength="12" placeholder="${tHtml("Topic number")}"/><input id="tg-topic-addname" class="sx-input" maxlength="128" placeholder="${tHtml("Topic name")}"/><button class="sx-btn" data-act="tg-topic-add">${tHtml("Add existing topic")}</button></div>
     <h4 class="sx-sub">${tHtml("Bot per crew member (optional)")}</h4>
     <p class="sx-muted">${tHtml("Without its own bot, a crew member's messages go through the main bot with their name written in front.")}</p>
     ${signed
       .map(
         (a) =>
           `<div class="sx-row"><span>${escapeHtml(accLabel(a))}: ${crew[k(a)] ? tHtml("Saved") : tHtml("Not set up yet")}</span><button class="sx-btn" data-act="tg-key" data-acc="${escapeHtml(k(a))}">${tHtml("Set token")}</button></div>`
       )
       .join("") || `<p class="sx-muted">${tHtml("No logged-in accounts yet")}</p>`}
     <h4 class="sx-sub">${tHtml("Telegram limits")}</h4>
     <ul class="sx-list">
       <li>${tHtml("Telegram keeps messages the bot has not fetched for only 24 hours. Older ones are lost, so open a Telegram topic or press Fetch at least once a day.")}</li>
       <li>${tHtml("The bot must be an admin to pin messages and create topics.")}</li>
       <li>${tHtml("Privacy mode must be turned off in BotFather, or the bot cannot read people's messages in the group.")}</li>
       <li>${tHtml("A bot does not receive messages from other bots. Messages from crew bots on another device do not appear here.")}</li>
       <li>${tHtml("The Bot API has no topic list: topics appear when someone creates them, when the app creates them, or when you add them by number.")}</li>
       <li>${tHtml("Attachments are not supported in Telegram topics yet.")}</li>
     </ul>
     <details><summary>${tHtml("Setup guide, step by step")}</summary><ol class="sx-list">${steps.map((x) => `<li>${tHtml(x)}</li>`).join("")}</ol></details>`
  );
}

function serverTopicExtras(g: GroupChatRecord): string {
  const id = g.id.slice(SERVER_ROOM_PREFIX.length);
  const signed = accounts().filter(isLoggedIn);
  return `<h4 class="sx-sub">${tHtml("Server room")}</h4>
    <p class="sx-muted">${tHtml("Room ID (share it with the join code through a private channel):")} <code>${escapeHtml(id)}</code></p>
    <p class="sx-muted">${tHtml("AI accounts in this app do not answer server rooms automatically yet; messages here are between people and devices that joined.")}</p>
    <div class="sx-row">${accountSelect(`srv-addacc-${escapeHtml(id)}`, signed)}<button class="sx-btn" data-act="srv-add-member" data-room="${escapeHtml(id)}">${tHtml("Add my account to this room")}</button></div>`;
}

function ruangServerCard(): string {
  const c = ruangServerClient();
  let state: string;
  if (!supabaseBase(officeServer.supabaseUrl)) state = `<div class="sx-status warn">${tHtml("Server address not filled in: Ruang Sinaps stays local on this device.")}</div>`;
  else if (!vaultUnlocked()) state = `<div class="sx-status warn">${tHtml("Unlock the vault in Security to use saved keys.")}</div>`;
  else if (!c) state = `<div class="sx-status warn">${tHtml("Supabase publishable key not saved in the vault")}</div>`;
  else if (!c.signedIn) state = `<div class="sx-status warn">${tHtml("Not signed in to the server")}</div>`;
  else state = `<div class="sx-status ok">${tHtml("Signed in. {0} server rooms appear as topics in Ruang Sinaps.", srv.rooms.length)}</div>`;
  const signedIn = !!c?.signedIn;
  return card(
    t("Ruang Sinaps over the server"),
    `${state}
     ${srv.error ? `<div class="sx-status warn">${escapeHtml(srv.error)}</div>` : ""}
     <p class="sx-muted">${tHtml("Uses Supabase anonymous sign-in on your own project. The session is kept only in this device's PIN vault.")}</p>
     <div class="sx-row">
       <button class="sx-btn sx-primary" data-act="srv-open-rooms">${tHtml("Open Ruang Sinaps")}</button>
       ${c && !signedIn ? `<button class="sx-btn" data-act="srv-signin">${tHtml("Sign in to the server")}</button>` : ""}
       ${signedIn ? `<button class="sx-btn" data-act="srv-refresh">${tHtml("Refresh rooms")}</button><button class="sx-btn" data-act="srv-signout">${tHtml("Sign out")}</button>` : ""}
     </div>
     ${signedIn
       ? `<h4 class="sx-sub">${tHtml("New server room")}</h4>
          <div class="sx-row"><input id="srv-room-name" class="sx-input" maxlength="80" placeholder="${tHtml("Topic name, e.g. Content team")}"/><input id="srv-room-code" class="sx-input" maxlength="64" placeholder="${tHtml("Join code (optional)")}"/><button class="sx-btn" data-act="srv-room-create">${tHtml("Create")}</button></div>
          <h4 class="sx-sub">${tHtml("Join a server room")}</h4>
          <div class="sx-row"><input id="srv-join-id" class="sx-input" maxlength="40" placeholder="${tHtml("Room ID")}"/><input id="srv-join-code" class="sx-input" maxlength="64" placeholder="${tHtml("Join code")}"/><input id="srv-join-name" class="sx-input" maxlength="80" placeholder="${tHtml("Your name in the room")}"/><button class="sx-btn" data-act="srv-room-join">${tHtml("Join")}</button></div>`
       : ""}`
  );
}

function topicExtras(g: GroupChatRecord): string {
  if (g.id.startsWith(SERVER_ROOM_PREFIX)) return serverTopicExtras(g);
  if (g.id.startsWith(TG_ROOM_PREFIX)) return tgTopicExtras(g);
  const signed = accounts().filter(isLoggedIn);
  const sum = roomSummaries[g.id];
  const waiting = pendingReplies.some((p) => p.kind === "summary" && p.ref === g.id);
  const gid = escapeHtml(g.id);
  return `<h4 class="sx-sub">${tHtml("Running summary")}</h4>
    <p class="sx-pre">${sum ? escapeHtml(sum.text) : `<span class="sx-muted">${tHtml("No summary yet")}</span>`}</p>
    ${sum ? `<p class="sx-muted">${tHtml("Updated")} ${escapeHtml(fmtTime(sum.at))}</p>` : ""}
    <div class="sx-row">${accountSelect(`room-sumacc-${gid}`, signed)}<button class="sx-btn" data-act="room-summary" data-gid="${gid}" ${waiting ? "disabled" : ""}>${waiting ? tHtml("Waiting for reply…") : tHtml("Update summary")}</button></div>
    <h4 class="sx-sub">${tHtml("Important decisions")}</h4>
    <ul class="sx-list">${decisions
      .filter((d) => d.room === g.id)
      .slice(0, 20)
      .map((d) => `<li><span class="sx-muted">${escapeHtml(new Date(d.at).toLocaleDateString(dateLocale()))}</span> ${escapeHtml(d.text)}</li>`)
      .join("")}</ul>
    <div class="sx-row"><input id="room-dec-${gid}" class="sx-input" maxlength="1000" placeholder="${tHtml("Write a decision to keep")}"/><button class="sx-btn" data-act="room-decision" data-gid="${gid}">${tHtml("Save decision")}</button></div>
    <h4 class="sx-sub">${tHtml("Agent builder")}</h4>
    <div class="sx-row"><input id="room-bell-${gid}" class="sx-input" maxlength="1000" placeholder="${tHtml("What should the agent builder fix or add? (optional)")}"/><button class="sx-btn" data-act="room-bell" data-gid="${gid}">${tHtml("Ring the agent builder")}</button></div>`;
}

function ruangCtx(): RuangCtx {
  return {
    rooms: [...(snap?.groupChats ?? []), ...serverTopics(), ...telegramTopics()],
    findAcc,
    accKey: k,
    accLabel,
    avatarHtml,
    memberStatus,
    mentionName,
    myReactions: (id) => reactions[id] ?? [],
    otherReactions: (id, r) => otherReactionCount(kantorMeta, id, r),
    reactions: REACTIONS,
    topicExtras,
    newTopicCard: () => {
      const configured = !!supabaseBase(officeServer.supabaseUrl);
      const locked = configured && !vaultUnlocked();
      const serverReady = !!ruangServerClient()?.signedIn;
      const note = serverReady
        ? `<p class="sx-muted">${tHtml("Give the group a name and pick at least one member. It is created as a server room right away and opened here; no room ID or join code needed.")}</p>`
        : locked
          ? `<p class="sx-muted">${tHtml("The vault is locked, so the saved server sign-in cannot be read yet. Unlock the vault and the app signs in to the server automatically; your server rooms will appear again.")}</p>
             <div class="sx-row"><button class="sx-btn" data-page="security">${tHtml("Open Security to unlock the vault")}</button></div>`
          : `<p class="sx-muted">${tHtml("The server is not signed in, so this group stays on this device only. Sign in under Server & safeguards to make shared server groups.")}</p>`;
      return `${note}
       ${roomCreateError ? `<div class="sx-status warn" role="alert">${escapeHtml(roomCreateError)}</div>` : ""}
       <input id="room-name" class="sx-input" maxlength="40" placeholder="${tHtml("Group name, e.g. Content team")}"/>
       ${accountPicker("room", new Set())}
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="room-create">${tHtml("Create group")}</button></div>`;
    },
    pendingFiles: (gid) => ruangFiles[gid] ?? [],
  };
}

function officeRooms(): string {
  void srvAutoSignIn();
  const ctx = ruangCtx();
  const g = ruang.open ? ctx.rooms.find((x) => x.id === ruang.open) : undefined;
  if (ruang.open && !g && !ruang.open.startsWith(SERVER_ROOM_PREFIX)) ruang.open = null;
  if (ruang.open && !g)
    return `<section class="rs-wrap rs-topic-view"><header class="rs-head"><button class="sx-icon-btn" data-act="rs-back" aria-label="${tHtml("Back")}">&#x2190;</button><span class="rs-head-text"><b>${tHtml("Loading…")}</b></span></header>${skeletonListHtml(5)}</section>`;
  return g ? renderTopic(ctx, ruang, g, roomSearch[g.id] ?? "") : renderTopicList(ctx, ruang);
}

/** Setelah render: tandai topik terbuka sudah dibaca, gulir ke pesan terbaru bila diminta. */
function afterRuangRender(el: HTMLElement): void {
  srvSyncPolling();
  tgSyncPolling();
  if (page !== "office" || officeTab !== "rooms" || !ruang.open) return;
  const g = [...(snap?.groupChats ?? []), ...serverTopics(), ...telegramTopics()].find((x) => x.id === ruang.open);
  if (!g) return;
  const last = g.messages[g.messages.length - 1]?.createdAtMs ?? 0;
  const m = topicMeta(g.id);
  if ((m.lastReadAt ?? 0) < last) {
    m.lastReadAt = last;
    saveRuang();
  }
  if (ruangScrollBottom) {
    ruangScrollBottom = false;
    const main = el.querySelector<HTMLElement>(".sx-main");
    if (main) main.scrollTop = main.scrollHeight;
  }
}

function memberStatus(a: AccountRecord | undefined): { cls: string; label: string } {
  if (!a || !isLoggedIn(a)) return { cls: "off", label: t("Offline") };
  const warm = snap?.warmAccounts.some((w) => k(w) === k(a));
  return warm ? { cls: "ok", label: t("Online") } : { cls: "idle", label: t("Sleeping") };
}

function mentionName(a: AccountRecord): string {
  return (a.alias || a.uuid.slice(0, 8)).replace(/\s+/g, "_");
}


/** Ambil anggota yang disebut dengan @nama (nama = alias, spasi jadi "_"). */
function parseMentions(g: GroupChatRecord, text: string): AccountKey[] {
  const names = new Set(Array.from(text.matchAll(/@([^\s@,.:;!?]+)/g), (x) => x[1].toLowerCase()));
  if (names.size === 0) return [];
  return g.members.filter((mk) => {
    const a = findAcc(k(mk));
    return a ? names.has(mentionName(a).toLowerCase()) : false;
  });
}

function officeLibrary(): string {
  const q = librarySearch.trim().toLowerCase();
  const items = library.filter((x) => !q || `${x.title} ${x.body} ${x.tags}`.toLowerCase().includes(q));
  const rooms = snap?.groupChats ?? [];
  const roomSel = (id: string) =>
    `<select id="lib-room-${id}" class="sx-select"><option value="">${tHtml("Choose room")}</option>${rooms
      .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`)
      .join("")}</select>`;
  const signed = accounts().filter(isLoggedIn);
  return `
    ${card(
      t("Library"),
      `<p class="sx-muted">${tHtml("Shared references for the office: guides, prompts, links, brand rules. Saved on this device and can be sent to a room.")}</p>
       <p class="sx-muted">${tHtml("Library, reactions, decisions, room summaries and coded tasks also travel inside the encrypted sync bundle (.maam file, LAN QR, relay, WebDAV/cloud). Importing merges them and never deletes data on this device.")}${kantorMeta.lastSyncAt ? ` ${tHtml("Last merged {0}", fmtTime(kantorMeta.lastSyncAt))}` : ""}</p>
       <input id="lib-title" class="sx-input" maxlength="120" placeholder="${tHtml("Title")}"/>
       <textarea id="lib-body" class="sx-textarea" rows="4" maxlength="20000" placeholder="${tHtml("Content or link")}"></textarea>
       <input id="lib-tags" class="sx-input" maxlength="120" placeholder="${tHtml("Tags (comma separated)")}"/>
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="lib-add">${tHtml("Save")}</button></div>`,
    )}
    ${card(
      t("Agent builder"),
      `<p class="sx-muted">${tHtml("The account that is called when someone rings the agent builder bell in a room.")}</p>
       <div class="sx-row">${accountSelect("office-builder", signed, officePrefs.builder)}</div>`,
    )}
    <input class="sx-input" data-lib-search="1" value="${escapeHtml(librarySearch)}" maxlength="80" placeholder="${tHtml("Search the library")}"/>
    ${items
      .map((x) => {
        const id = escapeHtml(x.id);
        return `<article class="sx-note">
          <div class="sx-note-t">${escapeHtml(x.title)} ${x.tags ? `<span class="sx-tag">${escapeHtml(x.tags)}</span>` : ""}</div>
          <div class="sx-pre">${escapeHtml(x.body.slice(0, 2000))}</div>
          <div class="sx-row">${roomSel(id)}<button class="sx-btn" data-act="lib-send" data-id="${id}">${tHtml("Send to room")}</button><button class="sx-btn sx-danger" data-act="lib-del" data-id="${id}">${tHtml("Delete")}</button></div>
        </article>`;
      })
      .join("") || `<div class="sx-empty">${q ? tHtml("Nothing found") : tHtml("The library is empty")}</div>`}`;
}

function officeTasks(): string {
  const employees = accounts().filter((a) => isLoggedIn(a) && meta(a).employee);
  const pool = employees.length ? employees : accounts().filter(isLoggedIn);
  const rows = tasks
    .map((x) => {
      const who = x.assignee ? findAcc(k(x.assignee)) : undefined;
      return `<article class="sx-task is-${x.status}">
        <div class="sx-note-t"><b>${escapeHtml(x.code)}</b> ${escapeHtml(x.title)} <span class="sx-tag">${tHtml(x.status === "done" ? "Done" : x.status === "doing" ? "In progress" : "Queued")}</span></div>
        <div class="sx-muted">${escapeHtml(who ? accLabel(who) : t("Not assigned"))}${x.sentAt ? ` · ${tHtml("sent")} ${escapeHtml(fmtTime(x.sentAt))}` : ""}</div>
        ${x.detail ? `<div class="sx-note-b">${escapeHtml(x.detail)}</div>` : ""}
        ${x.reply ? `<details><summary>${tHtml("Reply")}</summary><div class="sx-pre">${escapeHtml(x.reply)}</div></details>` : ""}
        ${x.error ? `<div class="sx-bad">${escapeHtml(tBackend(x.error))}</div>` : ""}
        <div class="sx-row">
          ${x.status === "queued" && x.assignee ? `<button class="sx-btn sx-primary" data-act="task-send" data-id="${escapeHtml(x.id)}">${tHtml("Send task")}</button>` : ""}
          ${x.status !== "done" ? `<button class="sx-btn" data-act="task-done" data-id="${escapeHtml(x.id)}">${tHtml("Mark done")}</button>` : ""}
          <button class="sx-btn sx-danger" data-act="task-del" data-id="${escapeHtml(x.id)}">${tHtml("Delete")}</button>
        </div>
      </article>`;
    })
    .join("");
  return `
    ${card(
      t("New coded task"),
      `<p class="sx-muted">${tHtml("Each task gets a code like T-001. The task is sent as a chat message, and it is marked done when that account replies.")}</p>
       <input id="task-title" class="sx-input" maxlength="120" placeholder="${tHtml("Task title")}"/>
       <textarea id="task-detail" class="sx-textarea" rows="3" maxlength="8000" placeholder="${tHtml("Details")}"></textarea>
       ${accountSelect("task-acc", pool)}
       ${employees.length === 0 ? `<p class="sx-muted">${tHtml("Tip: turn on Employee mode on an account card to list only employees here.")}</p>` : ""}
       ${checkbox("task-memory", true, t("Add the account's memory at the start"))}
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="task-add">${tHtml("Create and send")}</button></div>`
    )}
    ${rows || `<div class="sx-empty">${tHtml("No tasks yet")}</div>`}`;
}

function officeReview(): string {
  const items = content.filter((c) => c.stage === "review");
  return card(
    t("Review room"),
    items
      .map(
        (c) => `<article class="sx-note">
          <div class="sx-note-t">${escapeHtml(c.title)}</div>
          <div class="sx-pre">${escapeHtml(c.body)}</div>
          ${c.note ? `<div class="sx-muted">${tHtml("Note")}: ${escapeHtml(c.note)}</div>` : ""}
          <input id="rev-note-${escapeHtml(c.id)}" class="sx-input" maxlength="1000" placeholder="${tHtml("Revision note (optional)")}"/>
          <div class="sx-row">
            <button class="sx-btn sx-primary" data-act="rev-ok" data-id="${escapeHtml(c.id)}">${tHtml("Approve")}</button>
            <button class="sx-btn" data-act="rev-back" data-id="${escapeHtml(c.id)}">${tHtml("Ask for revision")}</button>
          </div>
        </article>`
      )
      .join("") || `<div class="sx-empty">${tHtml("Nothing to review. Move an item to Review in Content stock.")}</div>`
  );
}

const OFFICE_SUPA_KEY = "office.supabaseKey";
const OFFICE_CF_TOKEN = "office.cfToken";

function officeKeyState(name: string): string {
  if (!vaultUnlocked()) return tHtml("Vault locked.");
  return vaultGet(name) ? tHtml("Saved") : tHtml("Not set up yet");
}

function officeBase(raw: string, suffix: string): string | null {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || host.length <= suffix.length || !host.endsWith(suffix)) return null;
    return `https://${host}`;
  } catch {
    return null;
  }
}

async function officeHttp(method: string, url: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  const request: Record<string, unknown> = { method, url, headers };
  if (body !== undefined) request.body = body;
  return invoke<{ status: number; body: string }>("sinaps_http_request", { request });
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function testSupabase(): Promise<{ ok: boolean; text: string }> {
  if (!officeServer.supabaseUrl.trim()) return { ok: false, text: t("Supabase: not set up yet") };
  const base = officeBase(officeServer.supabaseUrl, ".supabase.co");
  if (!base) return { ok: false, text: t("Supabase: the address must look like https://xxxx.supabase.co") };
  const key = vaultUnlocked() ? vaultGet(OFFICE_SUPA_KEY) : null;
  if (!key) return { ok: false, text: t("Supabase: publishable key not saved in the vault") };
  try {
    const res = await officeHttp("POST", `${base}/rest/v1/rpc/kantor_ping`, { apikey: key, "content-type": "application/json" }, "{}");
    const body = parseJson(res.body);
    if (res.status === 200 && body && body.service === "sinaps-kantor") return { ok: true, text: t("Supabase: connected, office schema found") };
    if (res.status === 404) return { ok: false, text: t("Supabase: reachable, but schema.sql has not been run yet (HTTP 404)") };
    if (res.status === 401 || res.status === 403) return { ok: false, text: t("Supabase: key rejected (HTTP {0})", res.status) };
    return { ok: false, text: t("Supabase: unexpected answer (HTTP {0})", res.status) };
  } catch (e) {
    return { ok: false, text: networkErrorText(e) ? `${t("Supabase: not reachable")}. ${networkErrorText(e)}` : `${t("Supabase: not reachable")}: ${errText(e)}` };
  }
}

async function testMirror(): Promise<Array<{ ok: boolean; text: string }>> {
  if (!officeServer.cloudflareUrl.trim()) return [{ ok: false, text: t("Cloudflare mirror: not set up yet") }];
  const base = officeBase(officeServer.cloudflareUrl, ".workers.dev");
  if (!base) return [{ ok: false, text: t("Cloudflare mirror: the address must look like https://name.account.workers.dev") }];
  const out: Array<{ ok: boolean; text: string }> = [];
  try {
    const res = await officeHttp("GET", `${base}/health`, {});
    const body = parseJson(res.body);
    if (res.status !== 200 || !body || body.service !== "sinaps-kantor-mirror") {
      return [{ ok: false, text: t("Cloudflare mirror: this address is not the office mirror Worker (HTTP {0})", res.status) }];
    }
    out.push({ ok: true, text: t("Cloudflare mirror: Worker found (version {0})", String(body.version ?? "?")) });
  } catch (e) {
    return [{ ok: false, text: networkErrorText(e) ? `${t("Cloudflare mirror: not reachable")}. ${networkErrorText(e)}` : `${t("Cloudflare mirror: not reachable")}: ${errText(e)}` }];
  }
  const token = vaultUnlocked() ? vaultGet(OFFICE_CF_TOKEN) : null;
  if (!token) {
    out.push({ ok: false, text: t("Cloudflare mirror: device token not saved in the vault") });
    return out;
  }
  try {
    const res = await officeHttp("GET", `${base}/v1/status`, { authorization: `Bearer ${token}` });
    const body = parseJson(res.body);
    if (res.status === 401) {
      out.push({ ok: false, text: t("Cloudflare mirror: device token rejected (HTTP 401)") });
    } else if (res.status === 200 && body) {
      const mode = String(body.mode ?? "");
      const pct = String(body.percent ?? "?");
      const modeText = mode === "normal" ? t("normal") : mode === "save" ? t("brake on (saving mode)") : t("stopped until the daily reset");
      out.push({ ok: mode === "normal", text: t("Cloudflare mirror: token accepted, mode {0}, about {1}% of today's free quota (estimate)", modeText, pct) });
      if (body.supabaseConfigured !== true) out.push({ ok: false, text: t("Cloudflare mirror: Supabase secret not set in the Worker, so reconcile and ping are off") });
    } else {
      out.push({ ok: false, text: t("Cloudflare mirror: unexpected answer (HTTP {0})", res.status) });
    }
  } catch (e) {
    out.push({ ok: false, text: networkErrorText(e) ? `${t("Cloudflare mirror: not reachable")}. ${networkErrorText(e)}` : `${t("Cloudflare mirror: not reachable")}: ${errText(e)}` });
  }
  return out;
}

function officeServerPage(): string {
  const configured = Boolean(officeServer.supabaseUrl.trim() && officeServer.cloudflareUrl.trim());
  const flags: Array<[keyof OfficeServer, string]> = [
    ["runningSummary", "Running summary per room"],
    ["neverAutoDelete", "Never delete messages automatically"],
    ["dailyDriveBackup", "Daily backup to Google Drive"],
    ["importantToIngatan", "Send important decisions to Ingatan"],
    ["dailyPing", "Daily ping so the free Supabase project is not paused"],
    ["dualReconcile", "Reconcile both copies so nothing is doubled or lost"],
    ["lowEgressPolling", "Save bandwidth: slow polling with backoff, keyset pagination, indexes"],
  ];
  return `
    ${card(
      t("Shared chat server (Ruang Sinaps)"),
      `<div class="sx-status ${configured ? "ok" : "warn"}">${configured ? tHtml("Addresses saved. Chat rooms can use the server (see Ruang Sinaps over the server); tasks, summaries and Review still stay on this device.") : tHtml("Not set up yet")}</div>
       <p class="sx-muted">${tHtml("The shared server needs a Supabase account and a separate Cloudflare account. Until they exist, rooms, tasks and summaries stay on this device, and nothing is sent anywhere.")}</p>
       <label class="sx-field"><span>Supabase URL</span><input id="srv-supa" class="sx-input" value="${escapeHtml(officeServer.supabaseUrl)}" placeholder="https://xxxx.supabase.co"/></label>
       <label class="sx-field"><span>Cloudflare Worker URL</span><input id="srv-cf" class="sx-input" value="${escapeHtml(officeServer.cloudflareUrl)}" placeholder="https://xxxx.workers.dev"/></label>
       <label class="sx-field"><span>${tHtml("Automatic brake at % of the free quota")}</span><input id="srv-brake" class="sx-input" type="number" min="10" max="95" value="${officeServer.brakePercent}"/></label>
       ${flags.map(([key, label]) => checkbox(`srv-${key}`, Boolean(officeServer[key]), t(label), `data-srv="${key}"`)).join("")}
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="srv-save">${tHtml("Save settings")}</button></div>`
    )}
    ${ruangServerCard()}
    ${telegramCard()}
    ${card(
      t("Server keys and connection test"),
      `<p class="sx-muted">${tHtml("Keys are stored only in this device's PIN vault. Use the Supabase publishable key (sb_publishable_…), never the secret or service_role key.")}</p>
       ${vaultUnlocked() ? "" : `<p class="sx-muted">${tHtml("Unlock the vault in Security to use saved keys.")}</p>`}
       <div class="sx-row"><span>${tHtml("Supabase publishable key")}: ${officeKeyState(OFFICE_SUPA_KEY)}</span><button class="sx-btn" data-act="srv-key" data-name="${OFFICE_SUPA_KEY}">${tHtml("Set key")}</button></div>
       <div class="sx-row"><span>${tHtml("Cloudflare mirror device token")}: ${officeKeyState(OFFICE_CF_TOKEN)}</span><button class="sx-btn" data-act="srv-key" data-name="${OFFICE_CF_TOKEN}">${tHtml("Set key")}</button></div>
       <div class="sx-row"><button class="sx-btn" data-act="srv-test">${tHtml("Test connection")}</button></div>
       ${officeTestLines.map((l) => `<div class="sx-status ${l.ok ? "ok" : "warn"}">${escapeHtml(l.text)}</div>`).join("")}`
    )}
    ${card(
      t("Backup"),
      `<p class="sx-muted">${tHtml("Exports rooms, tasks, summaries, decisions, content stock and routines from this device as a file.")}</p>
       <div class="sx-row"><button class="sx-btn" data-act="export-backup">${tHtml("Export backup")}</button></div>`
    )}`;
}

const STAGES: Array<[ContentStage, string]> = [
  ["idea", "Idea"],
  ["script", "Script"],
  ["review", "Review"],
  ["ready", "Ready"],
  ["posted", "Posted"],
];

function pageContent(): string {
  const signed = accounts().filter(isLoggedIn);
  const cols = STAGES.map(([stage, label]) => {
    const items = content.filter((c) => c.stage === stage);
    return `<div class="sx-col"><h4 class="sx-sub">${tHtml(label)} <span class="sx-muted">${items.length}</span></h4>${items
      .map((c) => {
        const id = escapeHtml(c.id);
        return `<article class="sx-note">
          <div class="sx-note-t">${escapeHtml(c.title)}</div>
          ${c.tags ? `<div class="sx-muted">${escapeHtml(c.tags)}</div>` : ""}
          <details><summary>${tHtml("Open")}</summary><div class="sx-pre">${escapeHtml(c.body)}</div>
            <div class="sx-row">${accountSelect(`ct-acc-${id}`, signed)}<button class="sx-btn" data-act="ct-ask" data-id="${id}">${tHtml("Ask account to develop")}</button></div>
          </details>
          <div class="sx-row">
            <select class="sx-select" data-ct-stage="${id}">${STAGES.map(([s, l]) => `<option value="${s}" ${s === c.stage ? "selected" : ""}>${tHtml(l)}</option>`).join("")}</select>
            <button class="sx-btn sx-danger" data-act="ct-del" data-id="${id}">${tHtml("Delete")}</button>
          </div>
        </article>`;
      })
      .join("")}</div>`;
  }).join("");
  return `
    ${card(
      t("Add to content stock"),
      `<input id="ct-title" class="sx-input" maxlength="120" placeholder="${tHtml("Title")}"/>
       <textarea id="ct-body" class="sx-textarea" rows="3" maxlength="20000" placeholder="${tHtml("Material: idea, script, caption, links")}"></textarea>
       <input id="ct-tags" class="sx-input" maxlength="120" placeholder="${tHtml("Tags, e.g. reel, tutorial")}"/>
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="ct-add">${tHtml("Save")}</button></div>`
    )}
    <div class="sx-board">${cols}</div>`;
}

function pageTransfer(): string {
  return `
    ${card(
      t("Skills and personas"),
      `<input id="ps-name" class="sx-input" maxlength="60" placeholder="${tHtml("Name, e.g. Caption writer")}"/>
       <textarea id="ps-body" class="sx-textarea" rows="4" maxlength="20000" placeholder="${tHtml("Instructions the account should follow")}"></textarea>
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="ps-add">${tHtml("Save")}</button></div>
       ${personas
         .map(
           (p) => `<div class="sx-note"><div class="sx-note-t">${escapeHtml(p.name)}</div><div class="sx-pre">${escapeHtml(p.content.slice(0, 400))}</div>
            <div class="sx-row"><label class="sx-check"><input type="radio" name="ps-pick" value="${escapeHtml(p.id)}"/> <span>${tHtml("Use")}</span></label><button class="sx-btn sx-danger" data-act="ps-del" data-id="${escapeHtml(p.id)}">${tHtml("Delete")}</button></div></div>`
         )
         .join("")}`
    )}
    ${card(
      t("Send to many accounts"),
      `<p class="sx-muted">${tHtml("The chosen instructions are sent as a chat message to every selected account. Optionally they are also saved into each account's memory.")}</p>
       ${checkbox("ps-to-memory", false, t("Also save into account memory"))}
       ${accountPicker("ps", selectedTransfer)}
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="ps-send" ${broadcastRunning ? "disabled" : ""}>${tHtml("Transfer")}</button></div>`
    )}`;
}

function pageStats(): string {
  const weekAgo = Date.now() - 7 * 86_400_000;
  const rows = accounts()
    .map((a) => {
      const msgs = allMessagesOf(a);
      const sent = msgs.filter((m) => m.role === "user").length;
      const replies = msgs.filter((m) => m.role !== "user" && m.status === "done").length;
      const errors = msgs.filter((m) => m.status === "error").length;
      const week = msgs.filter((m) => m.createdAtMs >= weekAgo).length;
      const doneTasks = tasks.filter((x) => x.assignee && k(x.assignee) === k(a) && x.status === "done").length;
      return { a, sent, replies, errors, week, doneTasks };
    })
    .sort((x, y) => y.week - x.week);
  const max = Math.max(1, ...rows.map((r) => r.week));
  return card(
    t("Activity per account"),
    `<p class="sx-muted">${tHtml("Counted from chat history stored in this app.")}</p>
     <div class="sx-table-wrap"><table class="sx-table"><thead><tr><th>${tHtml("Account")}</th><th>${tHtml("Last 7 days")}</th><th>${tHtml("Sent")}</th><th>${tHtml("Replies")}</th><th>${tHtml("Errors")}</th><th>${tHtml("Tasks done")}</th></tr></thead><tbody>${rows
       .map(
         (r) => `<tr><td>${escapeHtml(accLabel(r.a))}</td><td><div class="sx-bar"><span style="width:${Math.round((r.week / max) * 100)}%"></span></div>${r.week}</td><td>${r.sent}</td><td>${r.replies}</td><td>${r.errors}</td><td>${r.doneTasks}</td></tr>`
       )
       .join("")}</tbody></table></div>`
  );
}

function pageRoutines(): string {
  return `
    ${card(
      t("New routine"),
      `<p class="sx-muted">${tHtml("Routines run only while Sinaps Hub is open on this device. They do not run when the app is closed.")}</p>
       <input id="rt-name" class="sx-input" maxlength="60" placeholder="${tHtml("Name, e.g. Morning trend check")}"/>
       <textarea id="rt-prompt" class="sx-textarea" rows="3" maxlength="8000" placeholder="${tHtml("Message to send")}"></textarea>
       <div class="sx-row">
         <select id="rt-mode" class="sx-select"><option value="daily">${tHtml("Every day at")}</option><option value="interval">${tHtml("Every N minutes")}</option></select>
         <input id="rt-daily" class="sx-input sx-narrow" type="time" value="09:00"/>
         <input id="rt-every" class="sx-input sx-narrow" type="number" min="5" value="60"/>
       </div>
       ${accountPicker("rt", new Set())}
       <div class="sx-row"><button class="sx-btn sx-primary" data-act="rt-add">${tHtml("Save")}</button></div>`
    )}
    ${routines
      .map(
        (r) => `<article class="sx-card"><h3 class="sx-h">${escapeHtml(r.name)}</h3>
          <div class="sx-muted">${r.mode === "daily" ? `${tHtml("Every day at")} ${escapeHtml(r.dailyAt)}` : `${tHtml("Every N minutes")}: ${r.everyMins}`} · ${r.accounts.length} ${tHtml("accounts")} · ${tHtml("Last run")}: ${escapeHtml(fmtTime(r.lastRunMs))}</div>
          ${r.lastResult ? `<div class="sx-note-b">${escapeHtml(r.lastResult)}</div>` : ""}
          <div class="sx-row">
            ${checkbox(`rt-en-${escapeHtml(r.id)}`, r.enabled, t("On"), `data-rt-en="${escapeHtml(r.id)}"`)}
            <button class="sx-btn" data-act="rt-run" data-id="${escapeHtml(r.id)}">${tHtml("Run now")}</button>
            <button class="sx-btn sx-danger" data-act="rt-del" data-id="${escapeHtml(r.id)}">${tHtml("Delete")}</button>
          </div></article>`
      )
      .join("")}`;
}

const CLOUD_SERVICES: Array<{ id: string; name: string; hint: string }> = [
  { id: "instabox", name: "InstaBox", hint: "API key" },
  { id: "e2b", name: "E2B", hint: "API key" },
  { id: "daytona", name: "Daytona", hint: "API key" },
  { id: "freestyle", name: "Freestyle", hint: "API key" },
  { id: "codespaces", name: "GitHub Codespaces", hint: "GitHub token (codespace scope)" },
  { id: "kaggle", name: "Kaggle", hint: "username:key" },
];

function pageDevices(): string {
  if (!runtimeLoaded) {
    runtimeLoaded = true;
    void invoke<{ ready: boolean; agents: string[] }>("sinaps_runtime_status")
      .then((st) => { runtimeState = { ...runtimeState, ready: st.ready, agents: st.agents }; render(); })
      .catch(() => undefined);
  }
  const hosts = snap?.remoteHosts ?? [];
  const cloud = CLOUD_SERVICES.map((c) => {
    const has = vaultUnlocked() && Boolean(vaultGet(`cloud.${c.id}`));
    return `<div class="sx-dev">
      <div class="sx-note-t">${escapeHtml(c.name)} <span class="sx-tag ${has ? "ok" : ""}">${has ? tHtml("Key saved") : tHtml("Not set up yet")}</span></div>
      <div class="sx-row">
        <button class="sx-btn" data-act="cloud-key" data-id="${c.id}" data-hint="${escapeHtml(c.hint)}">${has ? tHtml("Change key") : tHtml("Add key")}</button>
        ${has && c.id !== "freestyle" ? `<button class="sx-btn" data-act="cloud-list" data-id="${c.id}">${tHtml("List machines")}</button>` : ""}
      </div>
      ${c.id === "freestyle" ? `<p class="sx-muted">${tHtml("Listing Freestyle machines is not built yet; only the key is stored.")}</p>` : ""}
      ${deviceStatus[c.id] ? `<div class="sx-pre">${escapeHtml(deviceStatus[c.id])}</div>` : ""}
    </div>`;
  }).join("");
  return `
    ${card(
      t("This device"),
      `<p>${escapeHtml(snap?.localDeviceName ?? snap?.platform ?? "")} <span class="sx-muted">(${escapeHtml(snap?.platform ?? "")})</span></p>
       <div class="sx-row"><button class="sx-btn" data-act="resource">${tHtml("Measure CPU / RAM")}</button></div>
       ${resourceText ? `<p>${escapeHtml(resourceText)}</p>` : ""}`
    )}
    ${card(
      t("{0} as a machine", localMachineName(snap?.platform ?? "")),
      localMachineCardHtml({
        platform: snap?.platform ?? "",
        hasLocal: devices.some((d) => d.kind === "local"),
        hasTermux: devices.some((d) => d.ssh === TERMUX_SSH_ADDR),
        termux: termuxStatus,
        status: deviceStatus["local"] ?? "",
      })
    )}
    ${card(t("Agents on this device"), runtimeCardHtml(runtimeState, tHtml))}
    ${card(
      t("Computers linked by sync"),
      `<p class="sx-muted">${tHtml("Computers signed in to the same cloud sync appear here. Remote control is switched on per computer in Settings > Computer use.")}</p>
       ${hosts
         .map(
           (h) => `<div class="sx-dev"><div class="sx-note-t">${escapeHtml(h.deviceName)} <span class="sx-muted">· ${escapeHtml(h.platform)}</span> ${holderHtml(`host:${h.deviceId}`)}</div>
             <div class="sx-muted">${h.remoteControlEnabled ? tHtml("Remote control allowed") : tHtml("Remote control off")} · ${tHtml("Last seen")} ${escapeHtml(fmtTime(h.lastSeenMs))}</div></div>`
         )
         .join("") || `<div class="sx-empty">${tHtml("No linked computers yet")}</div>`}`
    )}
    ${card(
      t("My devices on Tailscale"),
      `<p class="sx-muted">${tHtml("Save the Tailscale address of the phone server or a laptop (100.x.y.z:port or name.ts.net). The check works only when this phone is connected to Tailscale.")}</p>
       <p class="sx-muted">${tHtml("Machines saved here form the machine pool for accounts (Accounts > Work machines). For a cloud sandbox, pick its type and write the machine name or ID as the address; its key stays in the vault below.")}</p>
       <p class="sx-muted">${tHtml("All accounts and AIs share these machines. While an AI or the terminal works on a machine it is locked for others, who queue or pick a free machine. The lock is released when the task ends, or automatically when no heartbeat arrives within the time below.")}</p>
       <div class="sx-row">
         <label class="sx-muted" for="lease-ttl">${tHtml("Auto release after (minutes)")}</label>
         <input id="lease-ttl" class="sx-input sx-narrow" type="number" min="2" max="120" value="${Math.round((leasesState?.ttlMs ?? 600_000) / 60_000)}"/>
         <button class="sx-btn" data-act="mc-ttl">${tHtml("Save")}</button>
       </div>
       <p class="sx-muted">${tHtml("Fill in a name plus at least one path: HTTP address, ADB, relay ID, or SSH. Relay or ADB alone is enough; the HTTP address is not required then.")}</p>
       ${devAddError ? `<div class="sx-status warn" role="alert">${escapeHtml(devAddError)}</div>` : ""}
       <div class="sx-row">
         <input id="dev-name" class="sx-input" maxlength="40" value="${escapeHtml(devDraft.name ?? "")}" placeholder="${tHtml("Name, e.g. Phone server")}"/>
         <input id="dev-addr" class="sx-input" maxlength="120" value="${escapeHtml(devDraft.address ?? "")}" placeholder="http://100.x.y.z:8080"/>
         <input id="dev-adb" class="sx-input" maxlength="120" value="${escapeHtml(devDraft.adb ?? "")}" placeholder="${tHtml("ADB address (optional), e.g. 100.x.y.z:5555")}"/>
         <input id="dev-relay" class="sx-input" maxlength="32" value="${escapeHtml(devDraft.relay ?? "")}" placeholder="${tHtml("Relay machine ID (optional), e.g. my-server")}"/>
         <input id="dev-ssh" class="sx-input" maxlength="120" value="${escapeHtml(devDraft.ssh ?? "")}" placeholder="${tHtml("SSH address (optional), e.g. 100.x.y.z:22")}"/>
         <input id="dev-ssh-user" class="sx-input" maxlength="32" value="${escapeHtml(devDraft.sshUser ?? "")}" placeholder="${tHtml("SSH user, e.g. ubuntu")}"/>
         <select id="dev-kind" class="sx-select">${MACHINE_KINDS.filter((x) => x.id !== "local").map((x) => `<option value="${x.id}" ${devDraft.kind === x.id ? "selected" : ""}>${tHtml(x.label)}</option>`).join("")}</select>
         <button class="sx-btn sx-primary" data-act="dev-add">${tHtml("Save")}</button>
       </div>
       <p class="sx-muted">${tHtml("Control uses adb over TCP (adb tcpip, usually port 5555). The first time, the device shows \"Allow USB debugging?\": tap Allow and tick Always allow. Wireless debugging ports can be paired with a 6-digit code from Control › Pair with code. ADB over TCP is not encrypted, so use it only through Tailscale.")}</p>
       <p class="sx-muted">${tHtml("Relay control (set a relay machine ID per device) goes through your Cloudflare Worker instead, so it works without Tailscale; the relay agent on the machine must be running. Honest note: Cloudflare could theoretically see the contents of the session (screen and taps) while relaying it; end-to-end encryption is not built yet.")}</p>
       <div class="sx-row"><button class="sx-btn" data-act="adb-key-show">${tHtml("Show ADB key")}</button><button class="sx-btn sx-danger" data-act="adb-key-reset">${tHtml("Reset ADB key")}</button></div>
       ${deviceStatus["adb-key"] ? `<div class="sx-muted">${escapeHtml(deviceStatus["adb-key"])}</div>` : ""}
       <p class="sx-muted">${tHtml("Terminal and AI agents use SSH. The app has its own SSH key (Ed25519); its private part never leaves the app. Paste the public key into ~/.ssh/authorized_keys on the machine (one line). The machine needs an Ed25519 host key (standard on Ubuntu).")}</p>
       <div class="sx-row"><button class="sx-btn" data-act="ssh-key-show">${tHtml("This app's SSH key")}</button><button class="sx-btn" data-act="ssh-key-create">${tHtml("Create SSH key")}</button>${sshPublicKey ? `<button class="sx-btn" data-act="ssh-key-copy">${tHtml("Copy public key")}</button>` : ""}</div>
       ${deviceStatus["ssh-key"] ? `<div class="sx-muted">${escapeHtml(deviceStatus["ssh-key"])}</div>` : ""}
       ${sshPublicKey ? `<pre class="sx-ssh-log">${escapeHtml(sshPublicKey)}</pre><div class="sx-muted">${tHtml("On the machine run: mkdir -p ~/.ssh && chmod 700 ~/.ssh, then add this line to ~/.ssh/authorized_keys and run chmod 600 ~/.ssh/authorized_keys.")}</div>` : ""}
       ${devices
         .map(
           (d) => `<div class="sx-dev"><div class="sx-note-t">${escapeHtml(d.name)} <span class="sx-muted">· ${escapeHtml(kindLabel(d.kind))}${d.address ? ` · ${escapeHtml(d.address)}` : ""}${d.adb ? ` · ADB ${escapeHtml(d.adb)}` : ""}${d.relay ? ` · ${tHtml("Relay {0}", escapeHtml(d.relay))}` : ""}</span> ${holderHtml(`dev:${d.id}`)}</div>
             <div class="sx-row">${d.kind === "local" ? "" : `${d.address ? `<button class="sx-btn" data-act="dev-check" data-id="${escapeHtml(d.id)}">${tHtml("Check connection")}</button>` : ""}${d.adb || d.relay ? `<button class="sx-btn sx-primary" data-act="dev-control" data-id="${escapeHtml(d.id)}">${tHtml("Control")}</button>` : ""}<button class="sx-btn" data-act="dev-adb" data-id="${escapeHtml(d.id)}">${tHtml("Set ADB address")}</button><button class="sx-btn" data-act="dev-relay" data-id="${escapeHtml(d.id)}">${tHtml("Set relay")}</button>`}<button class="sx-btn sx-danger" data-act="dev-del" data-id="${escapeHtml(d.id)}">${tHtml("Delete")}</button></div>
             ${sshDeviceHtml(d)}
             ${deviceStatus[d.id] ? `<div class="sx-muted">${escapeHtml(deviceStatus[d.id])}</div>` : ""}</div>`
         )
         .join("")}`
    )}
    ${card(
      t("Cloud machines (your own keys)"),
      `${vaultUnlocked() ? "" : `<p class="sx-muted">${tHtml("Unlock the vault in Security to use saved keys.")}</p>`}${cloud}`
    )}
    ${phoneCard()}
    ${card(t("Connect CLI agents (MCP)"), mcpmCardBody(isAndroid()))}
    ${card(t("Muse API (OpenAI-compatible)"), museApiCardBody(isAndroid()))}
    ${rumahCard()}
    ${extensionsCard()}
    ${card(
      t("Google Colab"),
      `<p class="sx-muted">${tHtml("Opens Colab as its own isolated site with a separate login.")}</p>
       <div class="sx-row"><button class="sx-btn" data-act="open-site" data-name="Colab" data-url="https://colab.research.google.com/" data-hosts="accounts.google.com">${tHtml("Open Colab")}</button></div>`
    )}`;
}

// ======================= Mesin kerja per akun (Gelombang F) =======================
interface MachineEntry {
  ref: string;
  label: string;
  kind: MachineKind | "host";
  kindLabel: string;
  address: string;
  device?: SavedDevice;
}

function isMuseAcc(a: AccountKey): boolean {
  return a.providerId === "muse";
}

function hasOwnVm(a: AccountKey): boolean {
  return isMuseAcc(a) && metas[k(a)]?.ownVm !== false;
}

function kindLabel(kind: MachineKind | "host"): string {
  if (kind === "host") return t("Synced PC");
  return t(MACHINE_KINDS.find((x) => x.id === kind)?.label ?? "Other");
}

function machinePool(): MachineEntry[] {
  const out: MachineEntry[] = devices.map((d) => ({
    ref: `dev:${d.id}`,
    label: d.name,
    kind: MACHINE_KINDS.some((x) => x.id === d.kind) ? d.kind : "other",
    kindLabel: kindLabel(MACHINE_KINDS.some((x) => x.id === d.kind) ? d.kind : "other"),
    address: d.address,
    device: d,
  }));
  for (const h of snap?.remoteHosts ?? []) {
    out.push({ ref: `host:${h.deviceId}`, label: h.deviceName, kind: "host", kindLabel: kindLabel("host"), address: "" });
  }
  return out;
}

function machineHow(e: MachineEntry | undefined): string {
  if (!e) return t("This machine is no longer in Devices on this phone.");
  if (e.kind === "host") return t("A computer linked by Sinaps Hub sync. It can be controlled only from Sinaps Hub (Settings > Computer use), not from an AI site.");
  if (e.kind === "local") return t("The phone or PC running Sinaps Hub itself (local shell in the app's folder). Only AIs inside Sinaps Hub can use it, through the agent machine tools.");
  if (e.kind === "colab") return t("A Google Colab notebook in my Google account. Open it from Sinaps Hub; an AI site cannot open it by itself.");
  if (CLOUD_KEY_KINDS.has(e.kind)) return t("A cloud sandbox on my own {0} account. Using it needs my API key, which I share separately only after confirming.", e.kindLabel);
  return t("Reach it over Tailscale at the address above (SSH or the service port). I share login details separately.");
}

function guideMachinesOf(acc: AccountKey, withAddress: boolean): GuideMachine[] {
  const pool = machinePool();
  return favoriteRefs(machineLocks, machineFavorites, acc).map((ref) => {
    const e = pool.find((x) => x.ref === ref);
    const label = e?.label ?? machineLocks.find((l) => l.machineRef === ref)?.machineLabel ?? ref;
    return { label, kindLabel: e?.kindLabel ?? t("Other"), address: withAddress ? (e?.address ?? "") : "", how: machineHow(e) };
  });
}

async function loadLeases(): Promise<void> {
  try {
    leasesState = await invoke<LeasesState>("sinaps_leases_list");
    leasesFetchedAt = Date.now();
    leasesError = "";
  } catch (e) {
    // Di luar app Tauri (pratinjau web) perintah ini tidak ada: status kunci ditulis "tidak diketahui".
    leasesError = errText(e);
  }
  await refreshSandboxKeys();
  if (open && (page === "accounts" || page === "devices") && !document.activeElement?.closest("#sinaps-hub input, #sinaps-hub textarea, #sinaps-hub select")) render();
}

/** Status kunci sementara satu mesin: Bebas / Sedang dipakai oleh X + tugas + sejak + antrean. */
function holderHtml(ref: string): string {
  if (!leasesState) {
    return `<span class="sx-tag">${tHtml("Lock status unknown")}</span>${leasesError ? ` <span class="sx-muted">${escapeHtml(leasesError.slice(0, 120))}</span>` : ""}`;
  }
  const now = Date.now();
  const l = liveLease(leasesState, ref, now, leasesFetchedAt);
  const q = queueOf(leasesState, ref);
  const queueHtml = q.length
    ? `<div class="sx-muted">${tHtml("Queue")}: ${q.map((e, i) => escapeHtml(`${i + 1}. ${e.holder.label}${e.task ? ` (${e.task})` : ""}`)).join(" · ")}</div>`
    : "";
  if (!l || !l.holder) return `<span class="sx-tag ok">${tHtml("Free")}</span>${queueHtml}`;
  const rustNow = leasesState.now + Math.max(0, now - leasesFetchedAt);
  const since = fmtSpan(rustNow - l.acquiredAt);
  const left = fmtSpan(l.expiresAt - rustNow);
  return `<span class="sx-tag">${escapeHtml(t("In use by {0}", l.holder.label))}</span>
    <div class="sx-muted">${l.task ? `${escapeHtml(t("Task: {0}", l.task))} · ` : ""}${escapeHtml(t("for {0}", since))} · ${escapeHtml(t("auto release in {0} without heartbeat", left))}${l.remote ? ` · ${tHtml("locked on another device")}` : ""}</div>
    ${queueHtml}
    <button class="sx-link" data-act="mc-force" data-ref="${escapeHtml(ref)}">${tHtml("Force release")}</button>`;
}

/** Akun hilang dari daftar (dihapus di perangkat ini / lewat sinkron akun) → lepas mesinnya. */
function releaseMachinesOfVanished(prev: ManagerSnapshot | null, next: ManagerSnapshot): void {
  if (!prev || prev.accounts.length === 0 || next.accounts.length === 0) return;
  const now = new Set(next.accounts.map((a) => k(a)));
  for (const a of prev.accounts) if (!now.has(k(a))) forgetAccountMachines(a);
}

function forgetAccountMachines(acc: AccountKey): void {
  const key = k(acc);
  const released = releaseAllOf(machineLocks, acc, Date.now()) + (machineFavorites[key] ? 1 : 0);
  delete machineFavorites[key];
  const rep = machineReporters[key];
  if (rep) {
    void revokeReporterOnServer(rep.id).catch(() => undefined);
    delete machineReporters[key];
    delete reporterReports[rep.id];
    if (vaultUnlocked() && vaultGet(`reporter.${key}`)) void vaultSet(`reporter.${key}`, null).catch(() => undefined);
  }
  if (released || rep) persist();
}

function mirrorBase(): string | null {
  return officeServer.cloudflareUrl.trim() ? officeBase(officeServer.cloudflareUrl, ".workers.dev") : null;
}

function mirrorAppToken(): string | null {
  return vaultUnlocked() ? vaultGet(OFFICE_CF_TOKEN) : null;
}

async function revokeReporterOnServer(id: string): Promise<void> {
  const base = mirrorBase();
  const tok = mirrorAppToken();
  if (!base || !tok) throw new Error(t("Cloudflare mirror or its device token is not set up, so the token could not be revoked on the server."));
  const res = await officeHttp("POST", `${base}/v1/machines/reporters/revoke`, { authorization: `Bearer ${tok}`, "content-type": "application/json" }, JSON.stringify({ id }));
  if (res.status !== 200) throw new Error(t("Server answered HTTP {0}", res.status));
}

async function fetchReports(force: boolean): Promise<void> {
  if (Object.keys(machineReporters).length === 0) return;
  if (!force && Date.now() - reportsFetchedAt < 60_000) return;
  const base = mirrorBase();
  const tok = mirrorAppToken();
  reportsFetchedAt = Date.now();
  if (!base || !tok) {
    reportsError = vaultUnlocked() ? t("Cloudflare mirror or its device token is not set up.") : t("Unlock the vault to read reporter numbers.");
    render();
    return;
  }
  try {
    const res = await officeHttp("GET", `${base}/v1/machines/reports`, { authorization: `Bearer ${tok}` });
    const body = parseJson(res.body);
    if (res.status !== 200 || !body || !Array.isArray(body.reports)) throw new Error(t("Server answered HTTP {0}", res.status));
    for (const id of Object.keys(reporterReports)) delete reporterReports[id];
    for (const r of body.reports as MachineReport[]) if (r && typeof r.id === "string") reporterReports[r.id] = r;
    reportsError = "";
  } catch (e) {
    reportsError = errText(e);
  }
  render();
}

function reporterHtml(key: string): string {
  const rep = machineReporters[key];
  const intro = `<p class="sx-muted">${tHtml("The app cannot read a Muse VM directly. Numbers appear only after this Muse installs the capacity reporter, which sends CPU, RAM and disk every 5 minutes.")}</p>`;
  if (!rep) {
    return `${intro}<div class="sx-row"><button class="sx-btn" data-act="rep-create" data-key="${escapeHtml(key)}">${tHtml("Create reporter token")}</button></div>`;
  }
  const r = reporterReports[rep.id];
  const f = freshness(r?.received_at, Date.now());
  let line: string;
  if (!r || !f) line = escapeHtml(t("No report yet"));
  else if (f.stale) line = `<span class="sx-tag bad">${tHtml("Stale")}</span> ${escapeHtml(t("last update {0} minutes ago; these are old numbers, not live", f.minutes))}<br/><span class="sx-muted">${escapeHtml(reportSummary(r))}</span>`;
  else line = `${escapeHtml(reportSummary(r))}<br/><span class="sx-muted">${escapeHtml(t("last update {0} minutes ago", f.minutes))}</span>`;
  return `${intro}<div class="sx-mc-stat">${line}</div>
    ${reportsError ? `<div class="sx-muted">${escapeHtml(reportsError)}</div>` : ""}
    <div class="sx-row">
      <button class="sx-btn" data-act="rep-refresh" data-key="${escapeHtml(key)}">${tHtml("Refresh numbers")}</button>
      <button class="sx-btn" data-act="rep-copy" data-key="${escapeHtml(key)}">${tHtml("Copy reporter command")}</button>
      <button class="sx-btn sx-danger" data-act="rep-revoke" data-key="${escapeHtml(key)}">${tHtml("Revoke reporter token")}</button>
    </div>`;
}

function accountMachinesHtml(a: AccountRecord, key: string): string {
  const pool = machinePool();
  const favs = favoriteRefs(machineLocks, machineFavorites, a);
  const muse = isMuseAcc(a);
  const own = hasOwnVm(a);
  const head = muse
    ? `${checkbox(`ownvm-${key}`, own, t("This account has its own Muse VM"), `data-meta="ownVm" data-key="${key}"`)}
       ${own ? `<div><span class="sx-tag ok">${tHtml("Own Muse VM")}</span> <span class="sx-muted">${tHtml("Only this Muse account uses it; it is not in the shared pool.")}</span></div>${reporterHtml(k(a))}` : ""}`
    : "";
  const list = favs
    .map((ref) => {
      const e = pool.find((x) => x.ref === ref);
      const label = e?.label ?? machineLocks.find((l) => l.machineRef === ref)?.machineLabel ?? ref;
      const cloudKey = e && e.kind !== "host" && CLOUD_KEY_KINDS.has(e.kind);
      return `<div class="sx-dev"><div class="sx-note-t">${escapeHtml(label)} <span class="sx-muted">· ${escapeHtml(e?.kindLabel ?? t("not on this phone"))}</span> ${holderHtml(ref)}</div>
        ${machineStats[ref] ? `<div class="sx-mc-stat">${escapeHtml(machineStats[ref])}</div>` : ""}
        <div class="sx-row">
          <button class="sx-btn" data-act="mc-measure" data-ref="${escapeHtml(ref)}">${tHtml("Measure")}</button>
          ${cloudKey ? `<button class="sx-btn" data-act="mc-key-copy" data-ref="${escapeHtml(ref)}" data-key="${key}">${tHtml("Copy service key")}</button>` : ""}
          <button class="sx-btn" data-act="mc-unfav" data-ref="${escapeHtml(ref)}" data-key="${key}">${tHtml("Remove from favorites")}</button>
        </div></div>`;
    })
    .join("");
  const empty = !favs.length && !own ? `<p class="sx-muted">${tHtml("No favorite machine yet")}</p>` : "";
  const options = pool
    .filter((e) => !favs.includes(e.ref))
    .map((e) => `<option value="${escapeHtml(e.ref)}">${escapeHtml(`${e.label} (${e.kindLabel})`)}</option>`)
    .join("");
  const picker = `<div class="sx-row">
      ${options ? `<select class="sx-select" data-mc-select="1">${options}</select><button class="sx-btn" data-act="mc-link" data-key="${key}">${tHtml("Add to favorites")}</button>` : `<span class="sx-muted">${tHtml("No other machines in Devices.")}</span>`}
      <button class="sx-btn" data-page="devices">${tHtml("Add new machine")}</button>
    </div>
    <p class="sx-muted">${tHtml("Machines in Devices are shared by all accounts and AIs. A machine is locked only while an AI or the terminal is using it; others wait in the queue or pick a free machine. Favorites are only suggestions for this account.")}</p>`;
  const share = favs.length
    ? `${checkbox(`mcctx-${key}`, Boolean(meta(a).machineContext), t("Include the machine list (names only) when sending tasks with account memory"), `data-meta="machineContext" data-key="${key}"`)}
       <div class="sx-row">
         <button class="sx-btn" data-act="mc-guide-copy" data-key="${key}">${tHtml("Copy connection guide")}</button>
         <button class="sx-btn" data-act="mc-guide-send" data-key="${key}">${tHtml("Send guide to this account")}</button>
       </div>
       <p class="sx-muted">${tHtml("The guide has no keys or passwords. Keys stay in the vault; the app never sends them to AI sites by itself.")}</p>`
    : "";
  return `<details class="sx-mc" open><summary>${tHtml("Favorite machines")}</summary>${head}${empty}${list}${picker}${share}</details>`;
}

async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    setFlash(done);
  } catch (e) {
    setFlash(`${t("Could not copy to the clipboard")}: ${errText(e)}`);
  }
}

function fmtDeviceStats(st: { memTotalKb: number | null; memAvailableKb: number | null; load1: number | null; cores: number | null; diskTotalKb: number | null; diskUsedKb: number | null; diskAvailableKb: number | null }): string {
  const used = st.memTotalKb !== null && st.memAvailableKb !== null ? st.memTotalKb - st.memAvailableKb : null;
  return `${t("Whole device")}: ${t("CPU")} ${st.cores ?? "—"} ${t("cores")}${st.load1 !== null ? `, load ${st.load1}` : ""} · ${t("RAM")} ${fmtKb(used)} / ${fmtKb(st.memTotalKb)} (${t("free {0}", fmtKb(st.memAvailableKb))}) · ${t("Disk")} ${fmtKb(st.diskUsedKb)} / ${fmtKb(st.diskTotalKb)} (${t("free {0}", fmtKb(st.diskAvailableKb))}) · ${new Date().toLocaleTimeString(dateLocale())}`;
}

async function measureMachine(ref: string): Promise<void> {
  const e = machinePool().find((x) => x.ref === ref);
  if (!e) {
    machineStats[ref] = t("Not available: this machine is not in Devices on this phone.");
    return render();
  }
  if (e.kind === "host") {
    machineStats[ref] = t("Not available: the app cannot read another computer's CPU/RAM yet.");
    return render();
  }
  const d = e.device;
  if (!d?.adb) {
    machineStats[ref] = CLOUD_KEY_KINDS.has(e.kind as MachineKind) || e.kind === "colab"
      ? t("Not available: measuring {0} needs its own API, which is not built yet.", e.kindLabel)
      : t("Not available: set an ADB address for this device in Devices to measure it.");
    return render();
  }
  if (!d.adbConfirmed) {
    if (!window.confirm(t("Measure {0} over ADB? The app connects to it the same way as Control. The first time, the device asks you to allow this app's ADB key.", d.name))) return;
    if (!(await askPin(t("Connecting to a device")))) return;
    d.adbConfirmed = true;
    persist();
  }
  if (!(await ensureAdbUnlocked(t("Connecting to a device"), setFlash))) return;
  machineStats[ref] = t("Measuring…");
  render();
  type Stats = Parameters<typeof fmtDeviceStats>[0];
  try {
    let st: Stats;
    try {
      st = await invoke<Stats>("sinaps_adb_stats", { address: d.adb });
    } catch (err) {
      if (!errText(err).startsWith("ADB_NOT_CONNECTED")) throw err;
      await invoke("sinaps_adb_connect", { address: d.adb });
      st = await invoke<Stats>("sinaps_adb_stats", { address: d.adb });
    }
    machineStats[ref] = fmtDeviceStats(st);
  } catch (err) {
    machineStats[ref] = `${t("Not available")}: ${adbErrorText(err, d.adb)}`;
  }
  render();
}

async function onMachineAction(act: string, btn: HTMLElement, key: string): Promise<void> {
  const ref = btn.dataset.ref ?? "";
  const acc = key ? findAcc(key) : undefined;
  switch (act) {
    case "mc-link": {
      if (!acc) return;
      const sel = btn.closest(".sx-row")?.querySelector<HTMLSelectElement>("select[data-mc-select]");
      const e = machinePool().find((x) => x.ref === sel?.value);
      if (!e) return;
      const list = (machineFavorites[key] ??= []);
      if (!list.includes(e.ref)) list.push(e.ref);
      persist();
      setFlash(t("{0} added to favorites of {1}", e.label, accLabel(acc)));
      return;
    }
    case "mc-unfav": {
      if (!acc) return;
      machineFavorites[key] = (machineFavorites[key] ?? []).filter((x) => x !== ref);
      if (!machineFavorites[key].length) delete machineFavorites[key];
      // Tautan lama Gelombang F untuk akun ini ditandai dilepas (ikut sinkron, data tidak dihapus).
      const legacy = activeLock(machineLocks, ref);
      if (legacy?.owner && k(legacy.owner) === key) releaseMachine(machineLocks, ref, Date.now());
      persist();
      render();
      return;
    }
    case "mc-force": {
      const l = liveLease(leasesState, ref, Date.now(), leasesFetchedAt);
      if (!l?.holder) return void loadLeases();
      if (!window.confirm(t("Force release {0} from {1}? Its current task loses the machine and stops at the next command.", l.machineLabel || ref, l.holder.label))) return;
      await guard("lease", async () => {
        await invoke("sinaps_leases_force_release", { machineRef: ref });
        flash = t("{0} released", l.machineLabel || ref);
      });
      await loadLeases();
      return;
    }
    case "mc-ttl": {
      const inp = document.querySelector<HTMLInputElement>("#lease-ttl");
      const min = Number(inp?.value ?? "");
      if (!Number.isFinite(min) || min <= 0) return setFlash(t("Write the minutes as a number"));
      await guard("lease", async () => {
        const ms = await invoke<number>("sinaps_leases_set_ttl", { ttlMs: Math.round(min * 60_000) });
        flash = t("Auto release after {0} without heartbeat", fmtSpan(ms));
      });
      await loadLeases();
      return;
    }
    case "mc-measure":
      await measureMachine(ref);
      return;
    case "mc-guide-copy":
    case "mc-guide-send": {
      if (!acc) return;
      const text = connectionGuide(accLabel(acc), guideMachinesOf(acc, true));
      if (act === "mc-guide-copy") {
        if (!window.confirm(`${t("Copy this text? It has no keys or passwords.")}\n\n${text}`)) return;
        await copyText(text, t("Connection guide copied"));
        return;
      }
      if (!window.confirm(`${t("Send this text to {0}? It has no keys or passwords.", accLabel(acc))}\n\n${text}`)) return;
      await guard("send", async () => {
        await sendTo(acc, text);
        flash = t("Sent to {0}", accLabel(acc));
      });
      return;
    }
    case "mc-key-copy": {
      const e = machinePool().find((x) => x.ref === ref);
      if (!e || e.kind === "host" || !CLOUD_KEY_KINDS.has(e.kind)) return;
      if (!vaultUnlocked()) return setFlash(t("Unlock the vault first"));
      const secret = vaultGet(`cloud.${e.kind}`);
      if (!secret) return setFlash(t("No {0} key in the vault yet. Add it in Devices.", e.kindLabel));
      if (!window.confirm(t("Copy the {0} key to the clipboard? Paste it only where you trust. The app never sends keys to AI sites by itself.", e.kindLabel))) return;
      if (!(await askPin(t("Copying a service key")))) return;
      await copyText(secret, t("Key copied. Clear the clipboard after use."));
      return;
    }
    case "rep-create": {
      if (!acc) return;
      const base = mirrorBase();
      if (!base) return setFlash(t("Set up the Cloudflare mirror first (Office > Server & safeguards)."));
      if (!vaultUnlocked()) return setFlash(t("Unlock the vault first"));
      const appTok = mirrorAppToken();
      if (!appTok) return setFlash(t("Cloudflare mirror: device token not saved in the vault"));
      await guard("reporter", async () => {
        const { token, hash } = await newReporterToken();
        const res = await officeHttp("POST", `${base}/v1/machines/reporters`, { authorization: `Bearer ${appTok}`, "content-type": "application/json" }, JSON.stringify({ label: accLabel(acc).slice(0, 60), token_hash: hash }));
        const body = parseJson(res.body);
        if (res.status !== 200 || !body || typeof body.id !== "string") {
          throw new Error(res.status === 404 ? t("The mirror Worker is older than 1.1.0; paste the new worker.js first.") : t("Server answered HTTP {0}", res.status));
        }
        await vaultSet(`reporter.${key}`, token);
        machineReporters[key] = { id: body.id, createdAt: Date.now() };
        persist();
        flash = t("Reporter token created and saved in the vault. Next: Copy reporter command.");
      });
      return;
    }
    case "rep-copy": {
      const rep = machineReporters[key];
      const base = mirrorBase();
      if (!rep || !base) return;
      if (!vaultUnlocked()) return setFlash(t("Unlock the vault first"));
      const token = vaultGet(`reporter.${key}`);
      if (!token) return setFlash(t("The reporter token is not in this phone's vault. Revoke it and create a new one."));
      if (!window.confirm(t("Copy the reporter command? It contains this account's reporter token. Paste it yourself into this Muse account's chat; the app does not send it anywhere."))) return;
      if (!(await askPin(t("Copying a reporter token")))) return;
      await copyText(reporterInstallText(`${base}/v1/machines/report`, token), t("Reporter command copied. Paste it into the Muse chat."));
      return;
    }
    case "rep-revoke": {
      const rep = machineReporters[key];
      if (!rep) return;
      if (!window.confirm(t("Revoke this reporter token? The script on the Muse VM stops sending."))) return;
      try {
        await revokeReporterOnServer(rep.id);
      } catch (e) {
        if (!window.confirm(`${errText(e)}\n${t("Forget the token on this phone anyway? It stays valid on the server until revoked there.")}`)) return;
      }
      delete machineReporters[key];
      delete reporterReports[rep.id];
      if (vaultUnlocked()) await vaultSet(`reporter.${key}`, null).catch(() => undefined);
      persist();
      setFlash(t("Reporter token revoked"));
      return;
    }
    case "rep-refresh":
      await fetchReports(true);
      return;
  }
}

function pageSecurity(): string {
  const mcp = localMcp;
  return `
    ${card(
      t("PIN and vault"),
      `<p class="sx-muted">${tHtml("The 6-digit PIN protects sensitive approvals and unlocks the vault. Vault entries are encrypted on this device with a key made from your PIN.")}</p>
       <p>${hasPin() ? tHtml("PIN is set.") : tHtml("No PIN yet.")} ${vaultUnlocked() ? tHtml("Vault unlocked.") : tHtml("Vault locked.")}</p>
       <div class="sx-row">
         ${hasPin() ? `<input id="pin-old" class="sx-input sx-narrow" type="password" inputmode="numeric" maxlength="6" placeholder="${tHtml("Current PIN")}"/>` : ""}
         <input id="pin-new" class="sx-input sx-narrow" type="password" inputmode="numeric" maxlength="6" placeholder="${tHtml("New PIN")}"/>
         <button class="sx-btn sx-primary" data-act="pin-set">${hasPin() ? tHtml("Change PIN") : tHtml("Set PIN")}</button>
       </div>
       ${hasPin()
         ? vaultUnlocked()
           ? `<div class="sx-row"><button class="sx-btn" data-act="vault-lock">${tHtml("Lock vault")}</button></div>`
           : `<div class="sx-row"><input id="pin-unlock" class="sx-input sx-narrow" type="password" inputmode="numeric" maxlength="6" placeholder="PIN"/><button class="sx-btn" data-act="vault-unlock">${tHtml("Unlock vault")}</button></div>`
         : ""}
       ${vaultUnlocked()
         ? `<ul class="sx-list">${vaultNames()
             .map((n) => `<li>${escapeHtml(n)} <button class="sx-link" data-act="vault-del" data-name="${escapeHtml(n)}">${tHtml("Delete")}</button></li>`)
             .join("") || `<li class="sx-muted">${tHtml("Vault is empty")}</li>`}</ul>`
         : ""}`
    )}
    ${card(
      t("AI API keys"),
      `<p class="sx-muted">${tHtml("Keys for API presets (Settings > External agents) are stored encrypted in the app's data file with a separate key file on this device.")}</p>`
    )}
    ${card(
      t("Local MCP"),
      `${mcp
        ? `<p>${mcp.supported ? (mcp.running ? tHtml("Running on port {0}", mcp.port) : tHtml("Not running")) : tHtml("Not supported on this device")}</p>${mcp.lastError ? `<p class="sx-bad">${escapeHtml(tBackend(mcp.lastError))}</p>` : ""}`
        : `<div class="sx-row"><button class="sx-btn" data-act="mcp-status">${tHtml("Check status")}</button></div>`}
       ${mcpPairingHtml()}`
    )}
    ${card(t("Signed updater"), updaterSignatureHtml())}`;
}

// ======================= Editor avatar & import cookie =======================
function renderAvatarEditor(): string {
  const ed = avatarEditor;
  if (!ed) return "";
  const acc = findAcc(ed.key);
  const tabs: Array<[NonNullable<typeof avatarEditor>["tab"], string]> = [
    ["account", "From account"],
    ["upload", "Upload"],
    ["gallery", "Gallery"],
    ["ai", "Made by AI"],
  ];
  let body = "";
  if (ed.tab === "account") {
    body = `<p class="sx-muted">${tHtml("Uses the picture the platform shows for this account.")}</p>
      ${acc?.avatarUrl ? `<img class="sx-av-big" src="${escapeHtml(acc.avatarUrl)}" alt=""/>` : `<p class="sx-muted">${tHtml("This account has no picture yet.")}</p>`}`;
  } else if (ed.tab === "upload") {
    body = `<input id="av-file" type="file" accept="image/*,video/mp4,video/webm,image/gif"/>
      ${ed.srcUrl
        ? `<div class="sx-crop"><div class="sx-crop-frame">${ed.isVideo ? `<video src="${escapeHtml(ed.srcUrl)}" muted loop autoplay playsinline style="transform:translate(${ed.offX}px,${ed.offY}px) scale(${ed.zoom})"></video>` : `<img src="${escapeHtml(ed.srcUrl)}" alt="" style="transform:translate(${ed.offX}px,${ed.offY}px) scale(${ed.zoom})"/>`}</div>
          <label class="sx-field"><span>${tHtml("Zoom")}</span><input id="av-zoom" type="range" min="1" max="3" step="0.05" value="${ed.zoom}"/></label>
          <label class="sx-field"><span>${tHtml("Left / right")}</span><input id="av-x" type="range" min="-120" max="120" step="1" value="${ed.offX}"/></label>
          <label class="sx-field"><span>${tHtml("Up / down")}</span><input id="av-y" type="range" min="-120" max="120" step="1" value="${ed.offY}"/></label></div>`
        : ""}
      ${ed.isVideo ? `<p class="sx-muted">${tHtml("Videos play only while the avatar is visible on screen.")}</p>` : ""}`;
  } else if (ed.tab === "gallery") {
    body = `<div class="sx-gallery">${Array.from({ length: GALLERY_COUNT }, (_, i) => {
      const url = galleryAvatar(i);
      return `<button class="sx-gal ${ed.preview === url ? "is-active" : ""}" data-act="av-gal" data-idx="${i}"><img src="${url}" alt=""/></button>`;
    }).join("")}</div>`;
  } else {
    body = `<p class="sx-muted">${tHtml("Uses your own image API key from the vault (OpenAI or xAI). Each picture costs a little on your account.")}</p>
      <select id="av-ai-prov" class="sx-select"><option value="openai">OpenAI (gpt-image-1)</option><option value="xai">xAI (grok-2-image)</option></select>
      <textarea id="av-ai-prompt" class="sx-textarea" rows="2" maxlength="1000" placeholder="${tHtml("Describe the avatar")}"></textarea>
      <div class="sx-row"><button class="sx-btn" data-act="av-ai" ${busy === "ai" ? "disabled" : ""}>${busy === "ai" ? tHtml("Making…") : tHtml("Make picture")}</button></div>
      ${ed.preview ? `<img class="sx-av-big" src="${escapeHtml(ed.preview)}" alt=""/>` : ""}`;
  }
  return `<div class="sx-modal" role="dialog" aria-modal="true"><div class="sx-modal-card">
    <h3 class="sx-h">${tHtml("Avatar")} · ${escapeHtml(acc ? accLabel(acc) : "")}</h3>
    <div class="sx-tabs">${tabs.map(([id, label]) => `<button class="sx-tab ${ed.tab === id ? "is-active" : ""}" data-av-tab="${id}">${tHtml(label)}</button>`).join("")}</div>
    ${body}
    ${checkbox("av-motion", ed.motion, t("Gentle motion (still pictures)"))}
    <div class="sx-row sx-end"><button class="sx-btn" data-act="av-cancel">${tHtml("Cancel")}</button><button class="sx-btn sx-primary" data-act="av-save" ${busy === "av-save" ? "disabled" : ""}>${tHtml("Save")}</button></div>
  </div></div>`;
}

function renderCookieImport(): string {
  const acc = cookieImportKey ? findAcc(cookieImportKey) : undefined;
  return `<div class="sx-modal" role="dialog" aria-modal="true"><div class="sx-modal-card">
    <h3 class="sx-h">${tHtml("Import cookie")} · ${escapeHtml(acc ? accLabel(acc) : "")}</h3>
    <p class="sx-muted">${tHtml("Paste cookies as JSON (browser extension export) or as a Cookie header. They go straight into this account's own isolated browser profile.")}</p>
    <p class="sx-muted">${tHtml("An encrypted copy is kept as this account's session backup so you can restore the session later. The text you paste is not saved anywhere else.")}</p>
    <textarea id="ck-raw" class="sx-textarea" rows="6" maxlength="200000"></textarea>
    <div class="sx-row sx-end"><button class="sx-btn" data-act="ck-cancel">${tHtml("Cancel")}</button><button class="sx-btn sx-primary" data-act="ck-save">${tHtml("Import")}</button></div>
  </div></div>`;
}

async function readFileAsUrl(file: File): Promise<string> {
  return URL.createObjectURL(file);
}

async function saveAvatar(): Promise<void> {
  const ed = avatarEditor;
  if (!ed) return;
  const [providerId, ...rest] = ed.key.split(":");
  const acc = { providerId, uuid: rest.join(":") };
  if (ed.tab === "account") {
    await setAvatarOverride(acc, { source: "account", motion: ed.motion });
  } else if (ed.tab === "upload") {
    if (!ed.srcUrl) throw new Error(t("Choose a file first"));
    if (ed.isVideo) {
      const v = await loadVideo(ed.srcUrl);
      const poster = await cropToDataUrl(v, v.videoWidth, v.videoHeight, ed.zoom, ed.offX, ed.offY);
      const key = await storeVideoBlob(ed.videoBlob as Blob);
      await setAvatarOverride(acc, { source: "upload", dataUrl: poster, videoKey: key, videoMime: ed.videoMime, motion: ed.motion });
    } else {
      const img = await loadImage(ed.srcUrl);
      const dataUrl = await cropToDataUrl(img, img.naturalWidth, img.naturalHeight, ed.zoom, ed.offX, ed.offY);
      if (ed.videoMime === "image/gif" && ed.videoBlob) {
        const key = await storeVideoBlob(ed.videoBlob);
        await setAvatarOverride(acc, { source: "upload", dataUrl, videoKey: key, videoMime: "image/gif", motion: ed.motion });
      } else {
        await setAvatarOverride(acc, { source: "upload", dataUrl, motion: ed.motion });
      }
    }
  } else {
    if (!ed.preview) throw new Error(t("Choose a picture first"));
    let dataUrl = ed.preview;
    if (ed.tab === "gallery") {
      const img = await loadImage(ed.preview);
      dataUrl = await cropToDataUrl(img, 256, 256, 1, 0, 0);
    }
    await setAvatarOverride(acc, { source: ed.tab, dataUrl, motion: ed.motion });
  }
  avatarEditor = null;
  snapshotSink?.(snap as ManagerSnapshot);
}

// ======================= Aksi =======================
function accFromKey(key: string): AccountKey {
  const [providerId, ...rest] = key.split(":");
  return { providerId, uuid: rest.join(":") };
}

async function wakeAll(): Promise<void> {
  const list = accounts().filter(isLoggedIn);
  let ok = 0;
  wakeStatus = t("Waking {0} accounts…", list.length);
  render();
  for (const a of list) {
    try {
      await invoke("prewarm_account", { providerId: a.providerId, uuid: a.uuid });
      ok += 1;
    } catch {}
  }
  wakeStatus = t("Woke {0} of {1} accounts. The app keeps only a limited number warm at once (Settings > warm slots).", ok, list.length);
  render();
}

async function broadcast(text: string, targets: AccountKey[], useMemory: boolean, statusMap: Record<string, string>): Promise<void> {
  broadcastRunning = true;
  for (const acc of targets) statusMap[k(acc)] = t("waiting");
  render();
  for (const acc of targets) {
    if (settings.emergencyStop) {
      statusMap[k(acc)] = t("stopped");
      continue;
    }
    statusMap[k(acc)] = t("sending");
    render();
    try {
      await sendTo(acc, withMemory(acc, text, useMemory));
      statusMap[k(acc)] = t("sent");
    } catch (e) {
      statusMap[k(acc)] = `${t("failed")}: ${errText(e)}`;
    }
    render();
  }
  broadcastRunning = false;
  render();
}

async function openRumah(): Promise<void> {
  const url = memoryServerUrl();
  if (!url) throw new Error(t("Memory server is not set up yet"));
  await openSite(t("Memory server"), url, "");
}

async function openSite(name: string, url: string, hosts: string): Promise<void> {
  let cp = (snap?.customProviders ?? []).find((c) => c.entryUrl.replace(/\/$/, "") === url.replace(/\/$/, ""));
  if (!cp) {
    const res = await invoke<ManagerSnapshot>("add_custom_provider", {
      name,
      shortName: name.slice(0, 12),
      entryUrl: url,
      allowedHosts: hosts ? hosts.split(",").map((h) => h.trim()).filter(Boolean) : [],
    });
    applySnapshot(res);
    cp = (res.customProviders ?? []).find((c) => c.entryUrl.replace(/\/$/, "") === url.replace(/\/$/, ""));
  }
  if (!cp) throw new Error(t("Could not create the site"));
  let acc = (snap?.accounts ?? []).find((a) => a.providerId === cp?.id);
  if (!acc) {
    const res = await invoke<ManagerSnapshot>("add_account", { providerId: cp.id, alias: name, proxyUrl: "", timezone: "" });
    applySnapshot(res);
    acc = res.accounts.find((a) => a.providerId === cp?.id);
  }
  if (!acc) throw new Error(t("Could not create the site"));
  close();
  applySnapshot(await invoke("switch_account", { providerId: acc.providerId, uuid: acc.uuid }));
}

async function openAccount(key: string): Promise<void> {
  const acc = accFromKey(key);
  close();
  lastActive[key] = Date.now();
  saveJson("lastActive", lastActive);
  applySnapshot(await invoke("switch_account", { providerId: acc.providerId, uuid: acc.uuid }));
}

async function cloudList(id: string): Promise<void> {
  const key = vaultGet(`cloud.${id}`) ?? "";
  let req: { method: string; url: string; headers: Record<string, string> };
  if (id === "instabox") req = { method: "GET", url: "https://api.instabox.sh/v1/machines", headers: { "X-API-Key": key } };
  else if (id === "e2b") req = { method: "GET", url: "https://api.e2b.dev/sandboxes", headers: { "X-API-Key": key } };
  else if (id === "daytona") req = { method: "GET", url: "https://app.daytona.io/api/sandbox", headers: { Authorization: `Bearer ${key}` } };
  else if (id === "codespaces")
    req = {
      method: "GET",
      url: "https://api.github.com/user/codespaces",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/vnd.github+json", "User-Agent": "SinapsHub" },
    };
  else if (id === "kaggle") {
    const user = key.split(":")[0] ?? "";
    req = {
      method: "GET",
      url: `https://www.kaggle.com/api/v1/kernels/list?user=${encodeURIComponent(user)}&pageSize=20`,
      headers: { Authorization: `Basic ${btoa(key)}` },
    };
  } else return;
  deviceStatus[id] = t("Checking…");
  render();
  try {
    const res = await invoke<{ status: number; body: string }>("sinaps_http_request", { request: req });
    if (res.status < 200 || res.status >= 300) {
      deviceStatus[id] = `HTTP ${res.status}: ${res.body.slice(0, 300)}`;
    } else {
      deviceStatus[id] = summarizeMachines(id, res.body);
      cloudIds[id] = sandboxIdsFromList(id, res.body);
    }
  } catch (e) {
    deviceStatus[id] = errText(e);
  }
  render();
}

function summarizeMachines(id: string, body: string): string {
  try {
    const data = JSON.parse(body) as unknown;
    const arr: Array<Record<string, unknown>> = Array.isArray(data)
      ? (data as Array<Record<string, unknown>>)
      : ((data as Record<string, unknown>).machines ??
          (data as Record<string, unknown>).codespaces ??
          (data as Record<string, unknown>).items ??
          []) as Array<Record<string, unknown>>;
    if (arr.length === 0) return t("No machines");
    return arr
      .slice(0, 20)
      .map((m) => {
        const name = String(m.name ?? m.ref ?? m.title ?? m.sandboxID ?? m.id ?? "?");
        const state = String(m.state ?? m.status ?? m.lastRunTime ?? "");
        return id === "kaggle" ? `${name}` : `${name} — ${state}`;
      })
      .join("\n");
  } catch {
    return body.slice(0, 400);
  }
}

async function exportBackup(): Promise<void> {
  const data = {
    exportedAt: new Date().toISOString(),
    rooms: (snap?.groupChats ?? []).map((g) => ({ id: g.id, name: g.name, members: g.members, messages: g.messages })),
    roomSummaries,
    decisions,
    tasks,
    content,
    routines,
    personas,
    accountMeta: metas,
    officeServer,
  };
  const stamp = new Date().toISOString().slice(0, 10);
  const md = `# Sinaps Hub backup ${stamp}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n`;
  const res = await invoke<{ filename: string; savedPath?: string | null }>("export_chat_markdown", {
    filename: `sinaps-backup-${stamp}.md`,
    content: md,
  });
  setFlash(t("Backup saved: {0}", res.savedPath ?? res.filename));
}

function nextTaskCode(): string {
  const n = tasks.reduce((m, x) => Math.max(m, Number(x.code.replace(/\D/g, "")) || 0), 0) + 1;
  return `T-${String(n).padStart(3, "0")}`;
}

async function sendTask(task: TaskItem, useMemory: boolean): Promise<void> {
  if (!task.assignee) return;
  const text = `[${task.code}] ${task.title}\n\n${task.detail}\n\n${t("When finished, reply starting with {0}.", task.code)}`;
  try {
    await sendTo(task.assignee, withMemory(task.assignee, text, useMemory));
    task.status = "doing";
    task.sentAt = Date.now();
    task.error = undefined;
    pendingReplies.push({ kind: "task", ref: task.id, acc: task.assignee, sentAt: task.sentAt - 1000 });
    saveJson("pendingReplies", pendingReplies);
  } catch (e) {
    task.error = errText(e);
  }
  persist();
}


async function guard(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    busy = label;
    await fn();
  } catch (e) {
    flash = errText(e);
  } finally {
    busy = "";
    render();
  }
}


// Pasang agent runtime dengan progres tahap nyata (poll status backend),
// lalu daftarkan sebagai AI external agar muncul di Rumah/Obrolan/Master.
async function installRuntimeAgent(id: string, spec: string, name: string): Promise<void> {
  runtimeState = { ...runtimeState, busy: true, status: "", stage: "download-alpine", percent: null, detail: name };
  render();
  const poll = window.setInterval(() => {
    void invoke<{ ready: boolean; agents: string[]; progress?: { stage: string; detail: string; percent: number | null } | null }>("sinaps_runtime_status")
      .then((st) => {
        if (st.progress) runtimeState = { ...runtimeState, ready: st.ready, agents: st.agents, stage: st.progress.stage, detail: st.progress.detail, percent: st.progress.percent };
        render();
      })
      .catch(() => undefined);
  }, 800);
  try {
    const log = await invoke<string>("sinaps_runtime_install", { id, spec });
    const st = await invoke<{ ready: boolean; agents: string[] }>("sinaps_runtime_status");
    // Agent jangan dipisah dari AI lain: sesudah terpasang ia AI external CLI.
    await invoke("upsert_external_agent", {
      id: `runtime-${id}`, kind: "local_cli", name, baseUrl: "", apiKey: "", model: "",
      command: id, args: [], workdir: null, providerPreset: null,
      supportsVision: false, enableComputerUse: false, enableMachineTools: false, cliMachineRef: null,
    }).catch(() => undefined);
    runtimeState = { ready: st.ready, agents: st.agents, status: log, busy: false, stage: "done", percent: 100, detail: name };
  } catch (e) {
    runtimeState = { ...runtimeState, busy: false, stage: "error", percent: null, detail: errText(e), status: errText(e) };
  } finally {
    window.clearInterval(poll);
    render();
  }
}

async function onClick(ev: Event): Promise<void> {
  const target = ev.target as HTMLElement;
  const pageBtn = target.closest<HTMLElement>("[data-page]");
  if (pageBtn) {
    page = pageBtn.dataset.page as Page;
    if (page === "accounts") void fetchReports(false);
    if (page === "master") void loadMaster().then(render);
    if (page === "devices") void loadMuseApiStatus().then(render);
    if (page === "notify") {
      notifications.forEach((n) => (n.read = true));
      saveJson("notifications", notifications);
      updateBadge();
    }
    render();
    return;
  }
  const officeBtn = target.closest<HTMLElement>("[data-office]");
  if (officeBtn) {
    officeTab = officeBtn.dataset.office as typeof officeTab;
    render();
    return;
  }
  const avTab = target.closest<HTMLElement>("[data-av-tab]");
  if (avTab && avatarEditor) {
    avatarEditor.tab = avTab.dataset.avTab as NonNullable<typeof avatarEditor>["tab"];
    avatarEditor.preview = undefined;
    render();
    return;
  }
  const btn = target.closest<HTMLElement>("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act ?? "";
  const key = btn.dataset.key ?? "";
  const id = btn.dataset.id ?? "";
  if (act.startsWith("mc-") || act.startsWith("rep-")) {
    await onMachineAction(act, btn, key);
    return;
  }
  if (act.startsWith("mcpm-")) {
    await guard("mcpm", () => onMcpmAction(act, btn));
    return;
  }
  if (act.startsWith("museapi-")) {
    await guard("museapi", () => onMuseApiAction(act, btn));
    return;
  }
  if (act === "master-send") {
    // Tanpa guard: jawaban bisa lama, layar lain tetap bisa dipakai.
    await onMasterAction(act, btn);
    render();
    return;
  }
  if (act.startsWith("master-")) {
    await guard("master", () => onMasterAction(act, btn));
    return;
  }
  switch (act) {
    case "close":
      close();
      return;
    case "flash-x":
      flash = "";
      render();
      return;
    case "emergency":
      await guard("emergency", emergencyStop);
      return;
    case "resume-auto":
      settings.emergencyStop = false;
      persist();
      setFlash(t("Automation resumed"));
      return;
    case "wake-all":
      await guard("wake", wakeAll);
      return;
    case "quota-sync":
      await guard("quota", async () => applySnapshot(await invoke("trigger_quota_sync")));
      return;
    case "open-rumah":
      await guard("rumah", openRumah);
      return;
    case "open-site":
      await guard("site", () => openSite(btn.dataset.name ?? "", btn.dataset.url ?? "", btn.dataset.hosts ?? ""));
      return;
    case "open-acc":
      await guard("open", () => openAccount(key));
      return;
    case "rename": {
      const acc = findAcc(key);
      if (!acc) return;
      const alias = window.prompt(t("New name"), acc.alias)?.trim();
      if (!alias) return;
      await guard("rename", async () =>
        applySnapshot(
          await invoke("rename_account", {
            providerId: acc.providerId,
            uuid: acc.uuid,
            alias,
            proxyUrl: acc.proxyUrl ?? "",
            timezone: acc.timezone ?? "",
            proxyPoolId: acc.proxyPoolId ?? "",
            proxyPoolNodeId: acc.proxyPoolNodeId ?? "",
            proxyViaRelay: Boolean(acc.proxyViaRelay),
          })
        )
      );
      return;
    }
    case "session-check":
    case "session-wake":
      await runSessionCheck(key, act === "session-wake");
      return;
    case "reload-acc":
      await guard("reload", async () => applySnapshot(await invoke("reload_account", { ...accFromKey(key) })));
      return;
    case "logout-acc":
      if (!window.confirm(t("Sign out this account? Its cookies and site data on this device are cleared."))) return;
      await guard("logout", async () => applySnapshot(await invoke("clear_account_data", { ...accFromKey(key) })));
      void loadVaultStatus();
      return;
    case "remove-acc":
      if (!window.confirm(t("Delete this account from the app?"))) return;
      if (!(await askPin(t("Deleting an account")))) return;
      await guard("remove", async () => {
        applySnapshot(await invoke("remove_account", { ...accFromKey(key) }));
        forgetAccountMachines(accFromKey(key));
      });
      void loadVaultStatus();
      return;
    case "avatar": {
      const o = getAvatarOverride(accFromKey(key));
      avatarEditor = { key, tab: o?.source ?? "account", preview: o?.dataUrl, zoom: 1, offX: 0, offY: 0, motion: o?.motion ?? false };
      render();
      return;
    }
    case "av-cancel":
      avatarEditor = null;
      render();
      return;
    case "av-gal":
      if (avatarEditor) avatarEditor.preview = galleryAvatar(Number(btn.dataset.idx));
      render();
      return;
    case "av-ai": {
      if (!avatarEditor) return;
      const prov = val("av-ai-prov") === "xai" ? "xai" : "openai";
      const apiKey = vaultUnlocked() ? vaultGet(`image.${prov}`) : null;
      if (!apiKey) {
        setFlash(t("Add an image API key named image.{0} in the vault first (Security).", prov));
        return;
      }
      const prompt = val("av-ai-prompt").trim() || t("A friendly portrait avatar, plain background");
      await guard("ai", async () => {
        const url = await generateAiAvatar(prov, apiKey, prompt);
        if (avatarEditor) avatarEditor.preview = url;
      });
      return;
    }
    case "av-save":
      if (avatarEditor) avatarEditor.motion = checked("av-motion");
      await guard("av-save", saveAvatar);
      return;
    case "cookie":
      cookieImportKey = key;
      render();
      return;
    case "vault-restore": {
      const acc = accFromKey(key);
      if (!window.confirm(t("Restore this account's session from the encrypted backup? Cookies in the in-app browser are overwritten with the saved ones."))) return;
      await guard("vault", async () => {
        try {
          const r = await invoke<{ snapshot: ManagerSnapshot; restored: number; expired: number }>("restore_account_session", { ...acc });
          applySnapshot(r.snapshot);
          flash = r.expired
            ? t("Session restored: {0} cookies written back, {1} expired ones skipped.", r.restored, r.expired)
            : t("Session restored: {0} cookies written back.", r.restored);
        } catch (e) {
          throw new Error(t(errText(e)));
        }
      });
      void loadVaultStatus();
      return;
    }
    case "vault-backup": {
      const acc = accFromKey(key);
      await guard("vault", async () => {
        try {
          const n = await invoke<number>("backup_account_session", { ...acc });
          flash = isAndroid()
            ? t("Session backup saved ({0} cookies). On Android the system only hands over cookie names and values, so restored cookies get a 7-day lifetime and lose HttpOnly.", n)
            : t("Session backup saved ({0} cookies).", n);
        } catch (e) {
          throw new Error(t(errText(e)));
        }
      });
      void loadVaultStatus();
      return;
    }
    case "vault-delete": {
      const acc = accFromKey(key);
      if (!window.confirm(t("Delete this account's encrypted session backup? The login in the in-app browser is not touched."))) return;
      await guard("vault", async () => {
        try {
          await invoke("delete_account_session_backup", { ...acc });
          flash = t("Session backup deleted");
        } catch (e) {
          throw new Error(t(errText(e)));
        }
      });
      void loadVaultStatus();
      return;
    }
    case "ck-cancel":
      cookieImportKey = null;
      render();
      return;
    case "ck-save": {
      const raw = val("ck-raw").trim();
      if (!raw || !cookieImportKey) return;
      const acc = accFromKey(cookieImportKey);
      await guard("cookie", async () => {
        applySnapshot(await invoke("import_account_cookies", { ...acc, rawCookies: raw }));
        cookieImportKey = null;
        flash = t("Cookies imported");
      });
      void loadVaultStatus();
      return;
    }
    case "proxy-check": {
      const pid = btn.dataset.pid ?? "";
      await guard("proxy", async () => {
        const res = await invoke<Array<{ uuid: string; configured: boolean; ok: boolean; latencyMs?: number | null; message: string }>>(
          "check_accounts_proxy_health",
          { providerId: pid }
        );
        wakeStatus = res
          .map((r) => {
            const a = findAcc(`${pid}:${r.uuid}`);
            const name = a?.alias ?? r.uuid.slice(0, 6);
            if (!r.configured) return `${name}: ${t("no proxy")}`;
            return `${name}: ${r.ok ? `OK ${r.latencyMs ?? "?"} ms` : r.message}`;
          })
          .join(" · ");
      });
      return;
    }
    case "phone-status":
      await guard("phone", refreshPhoneStatus);
      return;
    case "phone-overlay":
      await guard("phone", async () => {
        phoneStatus = await invoke<PhoneStatus>("sinaps_phone_control", { op: "openOverlaySettings" });
      });
      return;
    case "phone-a11y":
      await guard("phone", async () => {
        phoneStatus = await invoke<PhoneStatus>("sinaps_phone_control", { op: "openAccessibilitySettings" });
      });
      return;
    case "phone-bubble-on":
      await guard("phone", async () => {
        lastBubbleBadge = -1;
        phoneStatus = await invoke<PhoneStatus>("sinaps_phone_control", {
          op: "bubbleStart",
          badge: unreadCount() + pendingApprovals().length + phoneRequests.length,
        });
      });
      return;
    case "phone-bubble-off":
      await guard("phone", async () => {
        phoneStatus = await invoke<PhoneStatus>("sinaps_phone_control", { op: "bubbleStop" });
      });
      return;
    case "phone-approve": {
      const r = phoneRequests.find((x) => x.id === id);
      if (!r) return;
      if (!(await askPin(phoneActionLabel(r)))) return;
      await guard("phone", () => decidePhoneRequest(id, true));
      return;
    }
    case "phone-deny":
      await guard("phone", () => decidePhoneRequest(id, false));
      return;
    case "mcp-pair-start":
      await guard("mcp-pair", async () => {
        mcpPairing = await invoke<{ code: string; expiresAtMs: number; pairUrl: string; endpoint: string }>("sinaps_mcp_pairing", { op: "start" });
      });
      return;
    case "mcp-pair-cancel":
      await guard("mcp-pair", async () => {
        await invoke("sinaps_mcp_pairing", { op: "cancel" });
        mcpPairing = null;
      });
      return;
    case "runtime-install": {
      const agent = AGENT_CATALOG.find((a) => a.id === id);
      await installRuntimeAgent(id, "", agent?.name ?? id);
      return;
    }
    case "runtime-custom-add": {
      const plan = customAgentPlan(val("runtime-custom-name"), val("runtime-custom-spec"));
      if (!plan) { setFlash(t("Fill in a name plus npm:package, pip:package, apk:package, or an https link")); return; }
      await installRuntimeAgent(plan.name.toLowerCase().replace(/[^a-z0-9-_]+/g, "-"), `${plan.kind === "url" ? "" : plan.kind + ":"}${plan.spec}`, plan.name);
      return;
    }
    case "runtime-run": {
      const prompt = window.prompt(t("What should the agent do?"))?.trim();
      if (!prompt) return;
      runtimeState = { ...runtimeState, busy: true, status: t("Agent is working…") };
      render();
      await guard("runtime", async () => {
        const out = await invoke<string>("sinaps_runtime_run", { id, prompt });
        runtimeState = { ...runtimeState, status: out, busy: false };
      });
      runtimeState = { ...runtimeState, busy: false };
      render();
      return;
    }
    case "memory-server-guide": {
      deviceStatus["memory-guide"] = t("Deploy your own memory server: 1) Create a free Cloudflare account. 2) Deploy the memory server template from the Sinaps Hub repository (server folder) to your own Cloudflare. 3) Paste its https URL in the empty field here and save your AI key in the vault. Your data stays in your account; there is no Sinaps Hub login server.");
      render();
      return;
    }
    case "memory-server-save": {
      const saved = setMemoryServerUrl(val("memory-server-url"));
      setFlash(saved ? t("Memory server saved") : t("Enter a valid https URL"));
      render();
      return;
    }
    case "memory-server-remove":
      setMemoryServerUrl("");
      setFlash(t("Memory server removed"));
      render();
      return;
    case "rumah-key": {
      if (!vaultUnlocked()) {
        page = "security";
        setFlash(t("Unlock the vault first"));
        return;
      }
      const value = window.prompt(t("Paste your memory server AI key"))?.trim();
      if (value === undefined) return;
      await guard("vault", () => vaultSet("rumah.key", value || null));
      return;
    }
    case "rumah-ask": {
      const q = val("rumah-q").trim();
      if (!q) return;
      await guard("rumah-ask", () => rumahAsk(q, val("rumah-acc")));
      return;
    }
    case "ext-load":
      await guard("ext", async () => {
        extStatus = await invoke<ExtStatus>("sinaps_extensions_status");
      });
      return;
    case "ext-add":
      await guard("ext", async () => {
        const res = await invoke<ExtStatus | null>("sinaps_extensions_install");
        if (res) {
          extStatus = res;
          setFlash(t("Extension added. Reopen Sinaps Hub to load it."));
        }
      });
      return;
    case "ext-del":
      if (!window.confirm(t("Delete this extension?"))) return;
      await guard("ext", async () => {
        extStatus = await invoke<ExtStatus>("sinaps_extensions_remove", { folder: id });
      });
      return;
    case "resource":
      await guard("res", async () => {
        const r = await invoke<{
          supported: boolean;
          appRssKb?: number | null;
          deviceTotalKb?: number | null;
          deviceAvailableKb?: number | null;
          appCpuPercent?: number | null;
        }>("sinaps_resource_usage");
        const mb = (v?: number | null) => (v == null ? "?" : Math.round(v / 1024));
        resourceText = r.supported
          ? t(
              "App RAM {0} MB · device free {1} of {2} MB · app CPU {3}%",
              mb(r.appRssKb),
              mb(r.deviceAvailableKb),
              mb(r.deviceTotalKb),
              r.appCpuPercent == null ? "?" : r.appCpuPercent.toFixed(1)
            )
          : t("Not supported on this device");
      });
      return;
    case "bc-all":
      selectedBroadcast = new Set(accounts().filter(isLoggedIn).map(k));
      render();
      return;
    case "bc-none":
      selectedBroadcast = new Set();
      render();
      return;
    case "bc-send": {
      const text = val("bc-text").trim();
      const targets = pickedKeys("bc");
      selectedBroadcast = new Set(targets.map(k));
      if (!text || targets.length === 0) {
        setFlash(t("Write a message and choose at least one account"));
        return;
      }
      broadcastStatus = {};
      await broadcast(text, targets, checked("bc-memory"), broadcastStatus);
      return;
    }
    case "notify-read":
      notifications.forEach((n) => (n.read = true));
      saveJson("notifications", notifications);
      updateBadge();
      render();
      return;
    case "notify-clear":
      notifications = [];
      saveJson("notifications", notifications);
      updateBadge();
      render();
      return;
    case "approve": {
      const p = pendingApprovals()[Number(btn.dataset.idx)];
      if (!p) return;
      const isComputer = p.req.provider === "desktop";
      if (isComputer && !hasPin()) {
        setFlash(t("Set a 6-digit PIN in Security first: computer actions always need the PIN."));
        return;
      }
      const decisionV = btn.dataset.decision ?? "";
      // Perintah mesin berbahaya: PIN diperiksa backend (Gelombang I); yang lain tetap seperti dulu.
      const gated = decisionV.startsWith("allow")
        ? await invoke<boolean>("sinaps_approval_pin_required", { approvalId: p.req.approvalId }).catch(() => false)
        : false;
      if (gated) {
        if (!(await confirmApprovalPin(p.req.approvalId, p.req.summary, setFlash))) return;
      } else if (btn.dataset.sensitive === "1" && (settings.pinForSensitive || isComputer) && !(await askPin(p.req.summary))) return;
      await guard("approve", () => resolveApproval(p, decisionV, false));
      return;
    }
    case "rs-new-group":
      ruang.showNewGroup = !ruang.showNewGroup;
      newGroupOrigin = ruang.showNewGroup ? "office" : null;
      roomCreateError = "";
      render();
      if (ruang.showNewGroup) document.getElementById("room-name")?.focus();
      return;
    case "room-create": {
      const name = val("room-name").trim();
      const members = pickedKeys("room");
      if (!name || members.length === 0) {
        roomCreateError = !name
          ? t("Give the group a name and pick at least one member.")
          : accounts().filter(isLoggedIn).length === 0
            ? t("Pick at least one member. No AI account is signed in yet: add an account in Contacts first, then create the group.")
            : t("Pick at least one member for the group.");
        render();
        document.getElementById("room-name")?.focus();
        return;
      }
      roomCreateError = "";
      await srvAutoSignIn(true);
      const c = ruangServerClient();
      if (c?.signedIn) {
        try {
          const room = await c.createRoom(name);
          const failed: string[] = [];
          for (const m of members) {
            const a = findAcc(k(m));
            if (!a) {
              failed.push(m.uuid);
              continue;
            }
            try {
              await c.addOwnMember(room.id, k(a), accLabel(a), a.providerId);
            } catch {
              failed.push(accLabel(a));
            }
          }
          ruang.showNewGroup = false;
          await openServerRoom(room, newGroupOrigin ?? "office");
          newGroupOrigin = null;
          setFlash(
            failed.length
              ? t("Group created, but these members could not be added: {0}. You can add them later from the topic info.", failed.join(", "))
              : t("Group created.")
          );
        } catch (e) {
          roomCreateError = srvErrorText(e);
          render();
        }
        return;
      }
      const before = new Set((snap?.groupChats ?? []).map((g) => g.id));
      await guard("room", async () => {
        applySnapshot(await invoke("create_group_chat", { name, members }));
        const created = (snap?.groupChats ?? []).find((g) => !before.has(g.id));
        if (created) {
          roomOrigin = newGroupOrigin ?? "office";
          ruang.open = created.id;
          ruang.showInfo = false;
          ruangScrollBottom = true;
        }
        ruang.showNewGroup = false;
        newGroupOrigin = null;
        flash = t("Group created on this device only (the server is not signed in).");
      });
      return;
    }
    case "rs-open": {
      roomOrigin = "office";
      ruang.open = btn.dataset.gid ?? null;
      ruang.showInfo = false;
      ruangScrollBottom = true;
      render();
      if (ruang.open?.startsWith(SERVER_ROOM_PREFIX)) {
        await srvRefresh(ruang.open.slice(SERVER_ROOM_PREFIX.length));
        ruangScrollBottom = true;
        render();
      }
      return;
    }
    case "srv-open-rooms": {
      page = "office";
      officeTab = "rooms";
      ruang.open = null;
      roomOrigin = null;
      ruang.showInfo = false;
      render();
      if (ruangServerClient()?.signedIn) {
        srv.loadedAt = 0;
        await srvRefresh();
        render();
      }
      return;
    }
    case "srv-signin": {
      const c = ruangServerClient();
      if (!c) return;
      try {
        await c.signInAnonymous();
        await srvRefresh();
        setFlash(t("Signed in to the Ruang Sinaps server."));
      } catch (e) {
        setFlash(srvErrorText(e));
      }
      return;
    }
    case "srv-signout":
      ruangServerClient()?.signOut();
      srv.rooms = [];
      srv.members = {};
      srv.msgs = {};
      srv.latest = {};
      if (ruang.open?.startsWith(SERVER_ROOM_PREFIX)) {
        ruang.open = null;
        roomOrigin = null;
      }
      render();
      return;
    case "srv-refresh":
      srv.loadedAt = 0;
      await srvRefresh();
      render();
      return;
    case "srv-room-create": {
      const c = ruangServerClient();
      const name = val("srv-room-name").trim();
      if (!c || !name) return;
      try {
        const room = await c.createRoom(name, val("srv-room-code").trim() || undefined);
        await openServerRoom(room);
        setFlash(t("Server room created."));
      } catch (e) {
        setFlash(srvErrorText(e));
      }
      return;
    }
    case "srv-room-join": {
      const c = ruangServerClient();
      const roomId = val("srv-join-id").trim();
      const code = val("srv-join-code").trim();
      const name = val("srv-join-name").trim() || t("Owner");
      if (!c?.userKey || !roomId || !code) return;
      try {
        const ok = await c.joinRoom(roomId, code, c.userKey, name, "human");
        if (ok) {
          await openServerRoom({ id: roomId, slug: "", name: roomId, kind: "division" });
          setFlash(t("Joined the server room."));
        } else {
          setFlash(t("Room ID or join code is wrong."));
        }
      } catch (e) {
        setFlash(srvErrorText(e));
      }
      return;
    }
    case "srv-add-member": {
      const c = ruangServerClient();
      const roomId = btn.dataset.room ?? "";
      const accKeyStr = val(`srv-addacc-${roomId}`);
      const a = accKeyStr ? findAcc(accKeyStr) : undefined;
      if (!c || !roomId || !a) return;
      try {
        await c.addOwnMember(roomId, k(a), accLabel(a), a.providerId);
        await srvRefresh(roomId);
        setFlash(t("Account added to the server room."));
      } catch (e) {
        setFlash(srvErrorText(e));
      }
      return;
    }
    case "rs-back":
      goBackFromRoom();
      return;
    case "rs-filter":
      ruang.filter = (btn.dataset.f as TopicFilter) || "all";
      render();
      return;
    case "rs-member":
      ruang.memberFilter = ruang.memberFilter === key ? null : key || null;
      render();
      return;
    case "rs-info":
      ruang.showInfo = !ruang.showInfo;
      render();
      return;
    case "rs-pin-topic": {
      const m = topicMeta(btn.dataset.gid ?? "");
      m.pinned = !m.pinned;
      saveRuang();
      render();
      await pushServerTopic(btn.dataset.gid ?? "");
      return;
    }
    case "rs-close-topic": {
      const m = topicMeta(btn.dataset.gid ?? "");
      m.closed = !m.closed;
      saveRuang();
      render();
      await pushServerTopic(btn.dataset.gid ?? "");
      return;
    }
    case "rs-icon": {
      topicMeta(btn.dataset.gid ?? "").icon = (btn.dataset.icon ?? "#").slice(0, 2);
      saveRuang();
      render();
      await pushServerTopic(btn.dataset.gid ?? "");
      return;
    }
    case "rs-reply": {
      const gid = btn.dataset.gid ?? "";
      if (!gid || !id) return;
      ruang.replyTo[gid] = id;
      render();
      (document.getElementById(`room-msg-${gid}`) as HTMLInputElement | null)?.focus();
      return;
    }
    case "rs-reply-cancel":
      delete ruang.replyTo[btn.dataset.gid ?? ""];
      render();
      return;
    case "rs-attach-clear":
      delete ruangFiles[btn.dataset.gid ?? ""];
      render();
      return;
    case "rs-pin-msg": {
      const m = topicMeta(btn.dataset.gid ?? "");
      const wasPinned = m.pinnedMsgId === id;
      m.pinnedMsgId = wasPinned ? undefined : id;
      saveRuang();
      render();
      await pushServerTopic(btn.dataset.gid ?? "");
      if ((btn.dataset.gid ?? "").startsWith(TG_ROOM_PREFIX)) await tgPin(id, wasPinned);
      return;
    }
    case "rs-goto": {
      const el = document.getElementById(`rs-m-${id}`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      el?.classList.add("is-flash");
      window.setTimeout(() => el?.classList.remove("is-flash"), 1200);
      return;
    }
    case "rs-jump": {
      const main = root().querySelector<HTMLElement>(".sx-main");
      if (main) main.scrollTo({ top: main.scrollHeight, behavior: "smooth" });
      return;
    }
    case "room-send": {
      const gid = btn.dataset.gid ?? "";
      const text = val(`room-msg-${gid}`).trim();
      const files = ruangFiles[gid] ?? [];
      if (gid.startsWith(TG_ROOM_PREFIX)) {
        await tgSend(gid, text, files.length > 0);
        return;
      }
      if (gid.startsWith(SERVER_ROOM_PREFIX)) {
        const c = ruangServerClient();
        const roomId = gid.slice(SERVER_ROOM_PREFIX.length);
        if (!c || !text) return;
        if (files.length) {
          setFlash(t("Attachments are not supported in server rooms yet."));
          return;
        }
        if (ruang.topics[gid]?.closed) {
          setFlash(t("This topic is closed"));
          return;
        }
        const g = serverTopics().find((x) => x.id === gid);
        const mentions = g ? parseMentions(g, text).map((m) => k(m)) : [];
        try {
          await c.sendMessage({ roomId, body: text, replyTo: serverMessageNumber(ruang.replyTo[gid]), mentions, clientId: uid("c-") });
          delete ruang.replyTo[gid];
          await srvRefresh(roomId);
          ruangScrollBottom = true;
          render();
        } catch (e) {
          setFlash(srvErrorText(e));
        }
        return;
      }
      if (!text && files.length === 0) return;
      if (ruang.topics[gid]?.closed) {
        setFlash(t("This topic is closed"));
        return;
      }
      const g = snap?.groupChats.find((x) => x.id === gid);
      const targets = g ? parseMentions(g, text) : [];
      const replyToId = ruang.replyTo[gid] ?? null;
      await guard("room-send", async () => {
        applySnapshot(
          await invoke("send_group_message", {
            groupId: gid,
            content: text,
            targetMembers: targets.length ? targets : null,
            autoChannels: null,
            attachments: files.length ? files : null,
            replyToId,
          })
        );
        delete ruang.replyTo[gid];
        delete ruangFiles[gid];
        ruangScrollBottom = true;
      });
      return;
    }
    case "room-mention": {
      const gid = btn.dataset.gid ?? "";
      const input = document.getElementById(`room-msg-${gid}`) as HTMLInputElement | null;
      if (input) {
        const add = `@${btn.dataset.name ?? ""} `;
        input.value = input.value && !input.value.endsWith(" ") ? `${input.value} ${add}` : `${input.value}${add}`;
        input.focus();
      }
      return;
    }
    case "react": {
      const r = btn.dataset.r ?? "";
      if (!id || !r) return;
      const cur = reactions[id] ?? [];
      // Telegram: bot hanya bisa memberi satu reaksi per pesan, jadi pilihan baru menggantikan yang lama.
      if (id.startsWith(TG_MSG_PREFIX)) reactions[id] = cur.includes(r) ? [] : [r];
      else reactions[id] = cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r];
      if (reactions[id].length === 0) delete reactions[id];
      saveJson("reactions", reactions);
      render();
      if (id.startsWith(TG_MSG_PREFIX)) await tgReact(id);
      return;
    }
    case "room-bell": {
      const gid = btn.dataset.gid ?? "";
      const g = snap?.groupChats.find((x) => x.id === gid);
      if (!g) return;
      if (!officePrefs.builder) {
        officeTab = "library";
        setFlash(t("Choose the agent builder account in Office › Library first"));
        return;
      }
      const builder = accFromKey(officePrefs.builder);
      const note = val(`room-bell-${gid}`).trim();
      const members = g.members.map((mk) => { const a = findAcc(k(mk)); return a ? `${accLabel(a)} (${providerName(a.providerId)})` : mk.uuid; }).join(", ");
      const transcript = g.messages.slice(-15).map((m) => `${m.senderName || m.role}: ${m.content.slice(0, 600)}`).join("\n");
      const prompt = `${t("Agent builder bell from the room \"{0}\".", g.name)}\n${t("Members")}: ${members}\n${note ? `${t("Request")}: ${note}\n` : ""}\n${t("Recent messages:")}\n${transcript || t("(none)")}\n\n${t("Suggest which agent to add or fix, with its role, instructions and the steps to build it.")}`;
      await guard("bell", async () => {
        await sendTo(builder, prompt);
        setFlash(t("The agent builder was called. The reply appears in that account's chat."));
      });
      return;
    }
    case "lib-add": {
      const title = val("lib-title").trim();
      const body = val("lib-body").trim();
      if (!title || !body) {
        setFlash(t("Fill in the title and content"));
        return;
      }
      library.unshift({ id: `lib-${Date.now().toString(36)}`, title, body, tags: val("lib-tags").trim(), at: Date.now() });
      saveJson("library", library);
      render();
      return;
    }
    case "lib-del":
      if (!window.confirm(t("Delete this item?"))) return;
      library = library.filter((x) => x.id !== id);
      saveJson("library", library);
      render();
      return;
    case "lib-send": {
      const item = library.find((x) => x.id === id);
      const gid = val(`lib-room-${id}`);
      if (!item || !gid) {
        setFlash(t("Choose room"));
        return;
      }
      await guard("lib-send", async () => {
        applySnapshot(
          await invoke("send_group_message", {
            groupId: gid,
            content: `[${t("Library")}] ${item.title}\n\n${item.body}`,
            targetMembers: null,
            autoChannels: null,
            replyToId: null,
          })
        );
      });
      return;
    }
    case "room-summary": {
      const gid = btn.dataset.gid ?? "";
      const accKeyStr = val(`room-sumacc-${gid}`);
      const g = snap?.groupChats.find((x) => x.id === gid);
      if (!g || !accKeyStr) {
        setFlash(t("Choose the account that writes the summary"));
        return;
      }
      const prev = roomSummaries[gid];
      const fresh = g.messages.filter((m) => !prev || m.createdAtMs > prev.at).slice(-80);
      const transcript = fresh.map((m) => `${m.senderName || m.role}: ${m.content.slice(0, 1200)}`).join("\n");
      const prompt = `${t("Update the running summary of the room \"{0}\". Keep decisions, open tasks and who does what. Reply with the summary only.", g.name)}\n\n${prev ? `${t("Previous summary:")}\n${prev.text}\n\n` : ""}${t("New messages:")}\n${transcript || t("(none)")}`;
      const acc = accFromKey(accKeyStr);
      await guard("summary", async () => {
        const sentAt = Date.now() - 1000;
        await sendTo(acc, prompt);
        pendingReplies.push({ kind: "summary", ref: gid, acc, sentAt });
        saveJson("pendingReplies", pendingReplies);
      });
      return;
    }
    case "room-decision": {
      const gid = btn.dataset.gid ?? "";
      const text = val(`room-dec-${gid}`).trim();
      if (!text) return;
      const g = snap?.groupChats.find((x) => x.id === gid);
      decisions.unshift({ id: uid("d-"), at: Date.now(), room: gid, text });
      persist();
      await guard("decision", async () => {
        applySnapshot(
          await invoke("upsert_note", {
            id: null,
            title: `${t("Decision")} · ${g?.name ?? ""}`,
            content: text,
            tags: ["keputusan", "sinaps-hub"],
            pinned: false,
            sourceLabel: "Sinaps Hub",
          })
        );
        flash = t("Decision saved to Notes. Sending to Ingatan needs the server to be set up.");
      });
      return;
    }
    case "task-add": {
      const title = val("task-title").trim();
      if (!title) {
        setFlash(t("Write a task title"));
        return;
      }
      const accStr = val("task-acc");
      const task: TaskItem = {
        id: uid("t-"),
        code: nextTaskCode(),
        title,
        detail: val("task-detail").trim(),
        assignee: accStr ? accFromKey(accStr) : null,
        status: "queued",
        createdAt: Date.now(),
      };
      tasks.unshift(task);
      persist();
      await guard("task", () => sendTask(task, checked("task-memory")));
      return;
    }
    case "updater-status": {
      updaterStatus = null;
      updaterStatusError = "";
      await loadUpdaterStatus();
      return;
    }
    case "task-send": {
      const task = tasks.find((x) => x.id === id);
      if (task) await guard("task", () => sendTask(task, true));
      return;
    }
    case "task-done": {
      const task = tasks.find((x) => x.id === id);
      if (task) {
        task.status = "done";
        task.doneAt = Date.now();
        pendingReplies = pendingReplies.filter((p) => p.ref !== id);
        saveJson("pendingReplies", pendingReplies);
        persist();
      }
      render();
      return;
    }
    case "task-del":
      tasks = tasks.filter((x) => x.id !== id);
      pendingReplies = pendingReplies.filter((p) => p.ref !== id);
      saveJson("pendingReplies", pendingReplies);
      persist();
      render();
      return;
    case "rev-ok":
    case "rev-back": {
      const c = content.find((x) => x.id === id);
      if (!c) return;
      c.stage = act === "rev-ok" ? "ready" : "script";
      const note = val(`rev-note-${id}`).trim();
      if (note) c.note = note;
      c.updatedAt = Date.now();
      persist();
      render();
      return;
    }
    case "srv-save":
      officeServer.supabaseUrl = val("srv-supa").trim();
      officeServer.cloudflareUrl = val("srv-cf").trim();
      officeServer.brakePercent = Math.min(95, Math.max(10, Number(val("srv-brake")) || 70));
      document.querySelectorAll<HTMLInputElement>("#sinaps-hub [data-srv]").forEach((el) => {
        (officeServer as unknown as Record<string, boolean>)[el.dataset.srv as string] = el.checked;
      });
      persist();
      setFlash(t("Saved"));
      return;
    case "srv-key": {
      const name = btn.dataset.name;
      if (name !== OFFICE_SUPA_KEY && name !== OFFICE_CF_TOKEN) return;
      if (!vaultUnlocked()) {
        page = "security";
        setFlash(t("Unlock the vault first"));
        return;
      }
      const value = window.prompt(t("Paste the key"))?.trim();
      if (value === undefined) return;
      const isSecret = value.startsWith("sb_secret_") || /"role"\s*:\s*"service_role"/.test(atobSafe(value.split(".")[1] ?? ""));
      if (name === OFFICE_SUPA_KEY && isSecret) {
        setFlash(t("That is a secret key. Do not put it in the app; use the publishable key."));
        return;
      }
      await guard("vault", () => vaultSet(name, value || null));
      render();
      return;
    }
    case "tg-save": {
      const raw = val("tg-chat").trim();
      const chat = raw ? validChatId(raw) : "";
      if (chat === null) {
        setFlash(t("Telegram: the group Chat ID must look like -100xxxxxxxxxx (a supergroup with Topics)."));
        return;
      }
      officeServer.telegramEnabled = (document.getElementById("tg-enabled") as HTMLInputElement | null)?.checked ?? false;
      if (chat !== officeServer.telegramChatId) {
        officeServer.telegramChatId = chat;
        tgStore = emptyStore(chat);
        saveTg();
      }
      tgState.stopped = false;
      tgState.error = "";
      persist();
      setFlash(t("Saved"));
      return;
    }
    case "tg-key": {
      const acc = btn.dataset.acc ?? "";
      const name = acc ? tgCrewName(acc) : OFFICE_TG_READER;
      if (acc && !findAcc(acc)) return;
      if (!vaultUnlocked()) {
        page = "security";
        setFlash(t("Unlock the vault first"));
        return;
      }
      const value = window.prompt(t("Paste the bot token from BotFather (leave empty to remove)"))?.trim();
      if (value === undefined) return;
      if (value && !validBotToken(value)) {
        setFlash(t("Telegram: that does not look like a bot token (format 123456789:AA…)."));
        return;
      }
      await guard("vault", () => vaultSet(name, value || null));
      tgBots.clear();
      tgState.stopped = false;
      render();
      return;
    }
    case "tg-check": {
      const bot = tgReaderBot();
      const chat = validChatId(officeServer.telegramChatId);
      if (!bot || !chat) {
        setFlash(t("Telegram: fill in the group Chat ID and the main bot token first."));
        return;
      }
      tgState.setup = null;
      tgState.error = "";
      render();
      try {
        tgState.setup = await checkSetup(bot, chat);
        tgState.stopped = false;
      } catch (e) {
        tgState.error = tgErrorText(e);
      }
      render();
      return;
    }
    case "tg-refresh": {
      const bot = tgReaderBot();
      if (!bot || !tgActive()) {
        setFlash(t("Telegram: turn it on and fill in the Chat ID and the main bot token first."));
        return;
      }
      const r = await pollOnce(tgStore, bot, { timeoutSec: 0, failures: 0 });
      tgState.error = r.error ? tgErrorText(r.error) : "";
      if (r.stop) tgState.stopped = true;
      saveTg();
      setFlash(r.error ? tgState.error : t("Telegram: {0} new messages.", r.newMessages));
      return;
    }
    case "tg-webhook": {
      const bot = tgReaderBot();
      if (!bot) return;
      try {
        await bot.deleteWebhook();
        tgState.stopped = false;
        tgState.error = "";
        setFlash(t("Telegram: webhook removed. Messages are fetched by the app again."));
      } catch (e) {
        setFlash(tgErrorText(e));
      }
      return;
    }
    case "tg-topic-create": {
      const name = val("tg-topic-name").trim();
      const bot = tgReaderBot();
      if (!name || !bot || !tgActive()) return;
      try {
        const r = await bot.createTopic(tgStore.chatId, name);
        addTopic(tgStore, r.message_thread_id, r.name);
        saveTg();
        setFlash(t("Telegram topic created: {0}", r.name));
      } catch (e) {
        setFlash(tgErrorText(e));
      }
      return;
    }
    case "tg-topic-add": {
      const thread = Number(val("tg-topic-id").trim());
      const name = val("tg-topic-addname").trim();
      if (!tgActive() || !addTopic(tgStore, thread, name)) {
        setFlash(t("Telegram: fill in the topic number and name."));
        return;
      }
      saveTg();
      render();
      return;
    }
    case "srv-test": {
      officeTestLines = [{ ok: false, text: t("Checking…") }];
      render();
      const supa = await testSupabase();
      const mirror = await testMirror();
      officeTestLines = [supa, ...mirror];
      render();
      return;
    }
    case "export-backup":
      await guard("backup", exportBackup);
      return;
    case "ct-add": {
      const title = val("ct-title").trim();
      if (!title) return;
      content.unshift({ id: uid("c-"), title, body: val("ct-body").trim(), tags: val("ct-tags").trim(), stage: "idea", updatedAt: Date.now() });
      persist();
      render();
      return;
    }
    case "ct-del":
      if (!window.confirm(t("Delete this item?"))) return;
      content = content.filter((x) => x.id !== id);
      persist();
      render();
      return;
    case "ct-ask": {
      const c = content.find((x) => x.id === id);
      const accStr = val(`ct-acc-${id}`);
      if (!c || !accStr) {
        setFlash(t("Choose an account"));
        return;
      }
      const acc = accFromKey(accStr);
      await guard("ct", async () => {
        await sendTo(acc, withMemory(acc, `${t("Develop this content material (stage: {0}).", c.stage)}\n\n${c.title}\n\n${c.body}`, true));
        flash = t("Sent. The reply appears in that account's chat.");
      });
      return;
    }
    case "ps-add": {
      const name = val("ps-name").trim();
      const body = val("ps-body").trim();
      if (!name || !body) return;
      personas.unshift({ id: uid("p-"), name, content: body });
      persist();
      render();
      return;
    }
    case "ps-del":
      personas = personas.filter((x) => x.id !== id);
      persist();
      render();
      return;
    case "ps-send": {
      const picked = document.querySelector<HTMLInputElement>('#sinaps-hub input[name="ps-pick"]:checked')?.value;
      const persona = personas.find((x) => x.id === picked);
      const targets = pickedKeys("ps");
      selectedTransfer = new Set(targets.map(k));
      if (!persona || targets.length === 0) {
        setFlash(t("Choose instructions and at least one account"));
        return;
      }
      if (checked("ps-to-memory")) {
        for (const acc of targets) {
          const m = meta(acc);
          m.memory = `${m.memory ? `${m.memory}\n\n` : ""}[${persona.name}]\n${persona.content}`.slice(0, 4000);
        }
        persist();
      }
      broadcastStatus = {};
      page = "broadcast";
      await broadcast(`${t("From now on, follow these instructions:")}\n\n${persona.content}`, targets, false, broadcastStatus);
      return;
    }
    case "rt-add": {
      const name = val("rt-name").trim();
      const prompt = val("rt-prompt").trim();
      const accs = pickedKeys("rt");
      if (!name || !prompt || accs.length === 0) {
        setFlash(t("Fill in the name, message and accounts"));
        return;
      }
      routines.unshift({
        id: uid("r-"),
        name,
        prompt,
        accounts: accs,
        mode: val("rt-mode") === "interval" ? "interval" : "daily",
        everyMins: Math.max(5, Number(val("rt-every")) || 60),
        dailyAt: val("rt-daily") || "09:00",
        enabled: true,
        lastRunMs: val("rt-mode") === "interval" ? Date.now() : undefined,
      });
      persist();
      render();
      return;
    }
    case "rt-run": {
      const r = routines.find((x) => x.id === id);
      if (r) await guard("rt", () => runRoutine(r));
      return;
    }
    case "rt-del":
      routines = routines.filter((x) => x.id !== id);
      persist();
      render();
      return;
    case "dev-add": {
      const address = val("dev-addr").trim();
      const adb = val("dev-adb").trim();
      const relay = val("dev-relay").trim();
      const ssh = val("dev-ssh").trim();
      const sshUser = val("dev-ssh-user").trim();
      devDraft = { name: val("dev-name"), address, adb, relay, ssh, sshUser, kind: val("dev-kind") };
      if (!address && !adb && !relay && !ssh) {
        devAddError = t("Not saved yet: fill in at least one path besides the name — HTTP address, ADB address, relay ID (e.g. my-server), or SSH address. Relay or ADB alone is enough.");
        render();
        document.getElementById("dev-relay")?.focus();
        return;
      }
      if (relay && !validRelayId(relay)) {
        devAddError = t("The relay machine ID is not valid. Use lowercase letters, numbers or dash, starting with a letter or number (max 32), e.g. my-server.");
        render();
        return;
      }
      if (ssh && (!splitHostPort(ssh, 22) || (sshUser && !/^[A-Za-z0-9._-]{1,32}$/.test(sshUser)))) {
        devAddError = t("The SSH address or user is not valid. Use host:port, for example 100.x.y.z:22, and a user like ubuntu.");
        render();
        return;
      }
      devAddError = "";
      devDraft = {};
      devices.push({
        id: uid("dv-"),
        name: val("dev-name").trim() || address || relay || adb,
        kind: val("dev-kind") as SavedDevice["kind"],
        address,
        ...(adb ? { adb } : {}),
        ...(relay ? { relay } : {}),
        ...(ssh ? { ssh, ...(sshUser ? { sshUser } : {}) } : {}),
      });
      persist();
      render();
      return;
    }
    case "dev-adb": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      const value = window.prompt(t("ADB address (IP:5555 or name.ts.net:5555). Leave empty to remove."), d.adb ?? "");
      if (value === null) return;
      const adb = value.trim();
      if (adb && !/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(:\d{1,5})?$/.test(adb)) {
        setFlash(adbErrorText("ADB_BAD_ADDRESS"));
        return;
      }
      if (adb !== (d.adb ?? "")) d.adbConfirmed = false;
      d.adb = adb || undefined;
      persist();
      render();
      return;
    }
    case "dev-relay": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      const value = window.prompt(t("Relay machine ID (lowercase letters, numbers or dash, e.g. my-server). Leave empty to remove."), d.relay ?? "");
      if (value === null) return;
      const relay = value.trim();
      if (relay && !validRelayId(relay)) {
        setFlash(t("The relay machine ID is not valid. Use lowercase letters, numbers or dash, starting with a letter or number (max 32), e.g. my-server."));
        return;
      }
      if (relay !== (d.relay ?? "")) d.adbConfirmed = false;
      d.relay = relay || undefined;
      persist();
      render();
      return;
    }
    case "dev-control": {
      const d = devices.find((x) => x.id === id);
      if (!d || (!d.adb && !d.relay)) return;
      // Gelombang O: relay terisi = jalur relay dipakai. Worker URL dari pengaturan server kantor,
      // token perangkat dari brankas PIN; kekurangan apa pun ditampilkan jelas sebelum konfirmasi/PIN.
      let relayTarget: { workerUrl: string; token: string } | null = null;
      if (d.relay) {
        const workerUrl = mirrorBase();
        const token = mirrorAppToken();
        const problem = relaySetupProblem(workerUrl, vaultUnlocked(), token);
        if (problem === "no-worker") {
          setFlash(t("Relay is set for {0}, but the Cloudflare Worker URL is not set up yet. Fill it in under Office > Server & safeguards first.", d.name));
          return;
        }
        if (problem === "vault-locked") {
          setFlash(t("Unlock the vault first so the relay device token can be used."));
          return;
        }
        if (problem === "no-token" || !workerUrl || !token) {
          setFlash(t("Relay is set for {0}, but the Cloudflare device token is not saved in the vault yet. Save it under Office > Server & safeguards first.", d.name));
          return;
        }
        relayTarget = { workerUrl, token };
      }
      if (!d.adbConfirmed) {
        if (!window.confirm(t("Control {0} from this app? You will see its screen and can tap, swipe and type on it. The first time, the device asks you to allow this app's ADB key.", d.name))) return;
        if (!(await askPin(t("Controlling a device")))) return;
        d.adbConfirmed = true;
        persist();
      }
      if (d.relay && relayTarget) openAdbControl(d.name, relayAddress(d.relay), `dev:${d.id}`, relayTarget);
      else if (d.adb) openAdbControl(d.name, d.adb, `dev:${d.id}`);
      return;
    }
    case "ssh-key-show":
    case "ssh-key-create":
      try {
        if (act === "ssh-key-create") {
          const st0 = await invoke<{ exists: boolean }>("sinaps_ssh_key_status");
          if (st0.exists && !window.confirm(t("Replace this app's SSH key? Machines that trust the old key must get the new public key."))) return;
          if (!(await askPin(t("Creating an SSH key")))) return;
          await invoke("sinaps_ssh_key_create");
        }
        const st = await invoke<{ exists: boolean; publicKey: string | null; fingerprint: string | null; error: string | null }>("sinaps_ssh_key_status");
        sshPublicKey = st.publicKey ?? "";
        deviceStatus["ssh-key"] = st.error
          ? sshErrorText(st.error)
          : st.exists && st.fingerprint
            ? t("This app's SSH key: {0}", st.fingerprint)
            : t("No SSH key yet. Press Create SSH key.");
      } catch (e) {
        deviceStatus["ssh-key"] = sshErrorText(e);
      }
      render();
      return;
    case "ssh-key-copy":
      if (sshPublicKey) await copyText(sshPublicKey, t("Public key copied"));
      return;
    case "dev-ssh": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      const addr = window.prompt(t("SSH address (host:port, e.g. 100.x.y.z:22). Leave empty to remove."), d.ssh ?? "");
      if (addr === null) return;
      const ssh = addr.trim();
      if (ssh && !splitHostPort(ssh, 22)) return setFlash(t("The SSH address or user is not valid. Use host:port, for example 100.x.y.z:22, and a user like ubuntu."));
      let user = d.sshUser ?? "";
      if (ssh) {
        const u = window.prompt(t("SSH user (e.g. ubuntu)"), user || "ubuntu");
        if (u === null) return;
        user = u.trim();
        if (!/^[A-Za-z0-9._-]{1,32}$/.test(user)) return setFlash(t("The SSH address or user is not valid. Use host:port, for example 100.x.y.z:22, and a user like ubuntu."));
      }
      d.ssh = ssh || undefined;
      d.sshUser = ssh ? user : undefined;
      persist();
      render();
      return;
    }
    case "dev-ssh-auth": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      d.sshAuth = (d.sshAuth ?? "appKey") === "appKey" ? "password" : "appKey";
      persist();
      render();
      return;
    }
    case "dev-ssh-pw": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      if (!vaultUnlocked()) return setFlash(t("Unlock the vault first"));
      const pw = window.prompt(t("SSH password for {0} (stored in the PIN vault, empty = delete)", d.name), "");
      if (pw === null) return;
      if (!(await askPin(t("Saving an SSH password")))) return;
      await guard(d.id, async () => {
        await vaultSet(`ssh.${d.id}`, pw || null);
        deviceStatus[d.id] = pw ? t("SSH password saved in the vault") : t("SSH password deleted");
      });
      return;
    }
    case "local-add": {
      if (devices.some((d) => d.kind === "local")) return;
      devices.push({ id: uid("dv-"), name: localMachineName(snap?.platform ?? ""), kind: "local", address: "local", agentAllowed: false });
      persist();
      render();
      return;
    }
    case "termux-add": {
      if (devices.some((d) => d.ssh === TERMUX_SSH_ADDR)) return;
      devices.push({ id: uid("dv-"), name: t("Termux on this phone"), kind: "other", address: TERMUX_SSH_ADDR, ssh: TERMUX_SSH_ADDR, sshUser: TERMUX_SSH_USER, sshAuth: "appKey", agentAllowed: false });
      persist();
      render();
      return;
    }
    case "termux-guide-copy": {
      if (!sshPublicKey) {
        const st = await invoke<{ publicKey: string | null }>("sinaps_ssh_key_status").catch(() => ({ publicKey: null }));
        sshPublicKey = st.publicKey ?? "";
      }
      await copyText(termuxGuideText(sshPublicKey), sshPublicKey ? t("Termux steps copied") : t("Termux steps copied. Create this app's SSH key first, then copy again so the key is included."));
      return;
    }
    case "termux-status":
    case "termux-perm":
    case "termux-sshd":
      await guard("termux", async () => {
        const op = act === "termux-status" ? "termuxStatus" : act === "termux-perm" ? "termuxRequestPermission" : "termuxStartSshd";
        try {
          termuxStatus = await invoke<TermuxStatus>("sinaps_phone_control", { op });
          deviceStatus["local"] =
            act === "termux-sshd"
              ? t("sshd command sent to Termux. Check with Test SSH on the Termux machine.")
              : act === "termux-perm"
                ? t("If no dialog appeared, allow it in App info > Permissions > Additional permissions, then press Check Termux.")
                : "";
        } catch (e) {
          deviceStatus["local"] = String(e instanceof Error ? e.message : e);
        }
      });
      return;
    case "dev-local-terminal": {
      const d = devices.find((x) => x.id === id);
      if (d?.kind !== "local") return;
      if (!(await askPin(t("Opening a terminal")))) return;
      await openSshTerminal({ name: d.name, machineRef: `dev:${d.id}`, local: true });
      return;
    }
    case "dev-terminal": {
      const d = devices.find((x) => x.id === id);
      if (!d?.ssh) return;
      if (!(await askPin(t("Opening a terminal")))) return;
      const conn = await sshConnOf(d);
      if (!conn) return;
      await openSshTerminal({ name: d.name, machineRef: `dev:${d.id}`, conn });
      return;
    }
    case "dev-ssh-test": {
      const d = devices.find((x) => x.id === id);
      if (!d?.ssh) return;
      const conn = await sshConnOf(d);
      if (!conn) return;
      deviceStatus[d.id] = t("Checking…");
      render();
      try {
        const hk = await invoke<{ status: string; fingerprint: string }>("sinaps_ssh_hostkey_check", { host: conn.host, port: conn.port });
        if (hk.status !== "trusted") {
          deviceStatus[d.id] = hk.status === "changed" ? sshErrorText("SSH_HOSTKEY_CHANGED") : t("Host key not trusted yet ({0}). Open Terminal to check and trust it.", hk.fingerprint);
        } else {
          const r = await invoke<{ exitCode: number | null; stdout: string; stderr: string }>("sinaps_ssh_exec_once", { conn });
          deviceStatus[d.id] = r.exitCode === 0 ? t("SSH works: {0}", r.stdout.replace(/\s+/g, " ").trim()) : t("SSH command failed (exit {0}): {1}", r.exitCode ?? "?", r.stderr.trim());
        }
      } catch (e) {
        deviceStatus[d.id] = sshErrorText(e);
      }
      render();
      return;
    }
    case "dev-exec-log": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      if (deviceLog[d.id]) {
        delete deviceLog[d.id];
        render();
        return;
      }
      try {
        const rows = await invoke<Array<{ at: number; holder: string; command: string; exitCode: number | null; durationMs: number; approval: string; note: string; output: string }>>("sinaps_exec_log_read", { machineRef: `dev:${d.id}`, limit: 50 });
        deviceLog[d.id] = rows.length
          ? rows
              .map((r) => `${fmtTime(r.at)} · ${r.holder} · ${r.approval}${r.exitCode !== null ? ` · exit ${r.exitCode}` : ""} · ${Math.round(r.durationMs / 100) / 10}s${r.note ? ` · ${r.note}` : ""}\n$ ${r.command}${r.output ? `\n${r.output}` : ""}`)
              .join("\n\n")
          : t("No agent commands on this machine yet.");
      } catch (e) {
        deviceLog[d.id] = errText(e);
      }
      render();
      return;
    }
    case "dev-sbx-id": {
      const d = devices.find((x) => x.id === id);
      if (!d || !isSandboxAgentKind(d.kind)) return;
      const known = cloudIds[d.kind] ?? [];
      const hint = known.length ? `\n${t("From the last machine list: {0}", known.slice(0, 10).join(", "))}` : `\n${t("Tip: press List machines for this service under Cloud machines to see the IDs.")}`;
      const value = window.prompt(`${t("Sandbox ID for {0}", d.name)}${hint}`, d.sandboxId ?? (validSandboxId(d.kind, d.address.trim()) ? d.address.trim() : known[0] ?? ""))?.trim();
      if (value === undefined) return;
      if (value && !validSandboxId(d.kind, value)) return setFlash(t("Invalid sandbox ID."));
      d.sandboxId = value || undefined;
      if (!value) d.agentAllowed = false;
      persist();
      render();
      return;
    }
    case "dev-sbx-key": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      await sandboxKeyActivate(d);
      render();
      return;
    }
    case "dev-sbx-key-off": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      await sandboxKeyClear(d.kind);
      flash = t("Sandbox key turned off. Agents can no longer use {0} sandboxes.", kindLabel(d.kind));
      render();
      return;
    }
    case "dev-exec-stop": {
      try {
        const stopped = await invoke<boolean>("sinaps_exec_stop", { machineRef: `dev:${id}` });
        deviceStatus[id] = stopped ? t("Stop sent. Stopped in the app; the process on the machine may still be running.") : t("No agent command is running on this machine.");
      } catch (e) {
        deviceStatus[id] = errText(e);
      }
      render();
      return;
    }
    case "adb-key-show":
      try {
        const st = await invoke<AdbKeyStatus>("sinaps_adb_key_status");
        deviceStatus["adb-key"] = st.error
          ? t("ADB key cannot be opened: {0}", adbErrorText(st.error))
          : st.exists && st.fingerprint
            ? `${t("This app's ADB key: {0}", st.fingerprint)} · ${
                st.locked
                  ? st.legacy
                    ? t("Locked. It moves into the PIN vault the first time you unlock it (same key, devices do not ask again).")
                    : t("Locked in the PIN vault")
                  : t("Unlocked until the vault is locked or the app is closed")
              }`
            : t("No ADB key yet. It is created on the first Control.");
      } catch (e) {
        deviceStatus["adb-key"] = errText(e);
      }
      render();
      return;
    case "adb-key-reset":
      if (!window.confirm(t("Delete this app's ADB key? Every device will ask you to allow the new key again."))) return;
      if (!(await askPin(t("Resetting the ADB key")))) return;
      await guard("adb-key", async () => {
        await invoke("sinaps_adb_key_reset");
        devices.forEach((x) => (x.adbConfirmed = false));
        persist();
        deviceStatus["adb-key"] = t("ADB key deleted");
      });
      return;
    case "dev-del": {
      const d = devices.find((x) => x.id === id);
      const ref = `dev:${id}`;
      const live = liveLease(leasesState, ref, Date.now(), leasesFetchedAt);
      if (live?.holder) {
        if (!window.confirm(t("{0} is in use by {1}. Force release it and delete it?", d?.name ?? id, live.holder.label))) return;
        await invoke("sinaps_leases_force_release", { machineRef: ref }).catch(() => undefined);
      }
      releaseMachine(machineLocks, ref, Date.now());
      for (const key of Object.keys(machineFavorites)) {
        machineFavorites[key] = machineFavorites[key].filter((x) => x !== ref);
        if (!machineFavorites[key].length) delete machineFavorites[key];
      }
      devices = devices.filter((x) => x.id !== id);
      persist();
      render();
      return;
    }
    case "dev-check": {
      const d = devices.find((x) => x.id === id);
      if (!d) return;
      const url = /^https?:\/\//.test(d.address) ? d.address : `http://${d.address}`;
      deviceStatus[id] = t("Checking…");
      render();
      try {
        const res = await invoke<{ status: number }>("sinaps_http_request", { request: { method: "GET", url, headers: {} } });
        deviceStatus[id] = t("Reachable (HTTP {0})", res.status);
      } catch (e) {
        const hint = machineHintKind(d.address);
        deviceStatus[id] =
          hint === "tailnet-no-port"
            ? t("Not reachable. Check Tailscale is on on this phone and on the machine, and add the service port to the address, e.g. http://100.x.y.z:8000. Without a port the app tries port 80, which usually has no service.")
            : hint === "tailnet"
              ? t("Not reachable. Check Tailscale is on on this phone and on the machine, the machine and its service are running, and the port in the address is the service port (e.g. :8000).")
              : hint === "no-port"
                ? t("Not reachable. Check the address and add the service port, e.g. http://192.168.1.10:8000. Without a port the app tries port 80. The machine must be on and reachable from this phone (same network or VPN/Tailscale).")
                : isNetworkErrorText(errText(e))
                  ? t("Not reachable. Check the address and port, that the machine and its service are running, and that this phone can reach it (same network or VPN/Tailscale), then try again.")
                  : `${t("Not reachable")}: ${errText(e)}`;
      }
      render();
      return;
    }
    case "cloud-key": {
      if (!vaultUnlocked()) {
        page = "security";
        setFlash(t("Unlock the vault first"));
        return;
      }
      const value = window.prompt(`${t("Paste the key")} (${btn.dataset.hint ?? ""})`)?.trim();
      if (value === undefined) return;
      await guard("vault", () => vaultSet(`cloud.${id}`, value || null));
      return;
    }
    case "cloud-list":
      await cloudList(id);
      return;
    case "pin-set": {
      const next = val("pin-new");
      if (!isValidPinFormat(next)) {
        setFlash(t("The PIN must be 6 digits and not too easy (no 111111 or 123456)."));
        return;
      }
      await guard("pin", async () => {
        try {
          const ok = await changePin(val("pin-old"), next);
          flash = ok ? t("PIN saved") : t("Wrong PIN");
        } catch (e) {
          flash = String(e).includes("PIN_BACKEND_SYNC_FAILED")
            ? t("PIN saved, but syncing it to the backend failed. Control and dangerous commands may reject this PIN until you change the PIN again in Security.")
            : errText(e);
        }
      });
      return;
    }
    case "vault-unlock": {
      let unlocked = false;
      await guard("vault", async () => {
        unlocked = await unlockVault(val("pin-unlock"));
        flash = unlocked ? t("Vault unlocked") : t("Wrong PIN");
      });
      if (unlocked) await srvAutoSignIn(true);
      return;
    }
    case "vault-lock":
      lockVault();
      void invoke("sinaps_adb_lock").catch(() => undefined);
      await sandboxKeyClear(null);
      render();
      return;
    case "vault-del": {
      const name = btn.dataset.name ?? "";
      if (!window.confirm(t("Delete {0} from the vault?", name))) return;
      await guard("vault", () => vaultSet(name, null));
      return;
    }
    case "mcp-status":
      await guard("mcp", async () => {
        localMcp = await invoke<LocalMcpStatus>("get_local_mcp_status");
      });
      return;
  }
}

async function onChange(ev: Event): Promise<void> {
  const el = ev.target as HTMLInputElement;
  if (el.id === "master-mode" || el.dataset.masterMember !== undefined) {
    try {
      if (await onMasterChange(el)) render();
    } catch (e) {
      flash = errText(e);
      render();
    }
    return;
  }
  const key = el.dataset.key ?? "";
  if (el.dataset.meta && key) {
    const m = meta(accFromKey(key));
    if (el.dataset.meta === "role") m.role = el.value.trim().slice(0, 40) || undefined;
    if (el.dataset.meta === "memory") m.memory = el.value.slice(0, 4000) || undefined;
    if (el.dataset.meta === "employee") m.employee = el.checked;
    if (el.dataset.meta === "ownVm") {
      m.ownVm = el.checked;
      persist();
      render();
      return;
    }
    if (el.dataset.meta === "machineContext") m.machineContext = el.checked;
    persist();
    return;
  }
  if (el.dataset.devAgent) {
    const d = devices.find((x) => x.id === el.dataset.devAgent);
    if (!d) return;
    if (el.checked && !window.confirm(t("Allow AI agents to run commands on {0}? Safe commands may run automatically in Auto mode; dangerous ones always ask you first.", d.name))) {
      el.checked = false;
      return;
    }
    d.agentAllowed = el.checked;
    persist();
    if (isSandboxAgentKind(d.kind)) {
      if (el.checked && !sandboxKeysActive.has(d.kind)) await sandboxKeyActivate(d);
      else if (!el.checked && !devices.some((x) => x.kind === d.kind && x.agentAllowed)) await sandboxKeyClear(d.kind);
    }
    render();
    return;
  }
  if (el.dataset.rsFile) {
    const gid = el.dataset.rsFile;
    const picked = Array.from(el.files ?? []);
    const list = (ruangFiles[gid] ??= []);
    for (const f of picked.slice(0, 10)) {
      if (f.size > RUANG_MAX_FILE) {
        setFlash(t("{0} is larger than 8 MB and was not attached.", f.name));
        continue;
      }
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      list.push({ name: f.name.slice(0, 120), mimeType: f.type || "application/octet-stream", dataBase64: btoa(bin), size: f.size });
    }
    if (!list.length) delete ruangFiles[gid];
    render();
    return;
  }
  if (el.dataset.rsSearch) {
    ruang.search = el.value.slice(0, 80);
    render();
    return;
  }
  if (el.dataset.roomSearch) {
    roomSearch[el.dataset.roomSearch] = el.value.slice(0, 80);
    render();
    return;
  }
  if (el.dataset.libSearch) {
    librarySearch = el.value.slice(0, 80);
    render();
    return;
  }
  if (el.id === "office-builder") {
    officePrefs.builder = el.value;
    saveJson("officePrefs", officePrefs);
    return;
  }
  if (el.dataset.desk) {
    const acc = accFromKey(el.dataset.desk);
    const mode = el.value === "on" || el.value === "off" ? el.value : "default";
    await setDesktopMode(acc.providerId, acc.uuid, mode).catch((e) => setFlash(errText(e)));
    return;
  }
  if (el.dataset.cookieGuardGlobal !== undefined) {
    try {
      sessionStore = await invoke<SessionStore>("sinaps_session_set_guard", { on: el.checked });
    } catch (e) {
      setFlash(errText(e));
      el.checked = !el.checked;
    }
    return;
  }
  if (el.dataset.sessionKeepalive) {
    const acc = accFromKey(el.dataset.sessionKeepalive);
    try {
      sessionStore = await invoke<SessionStore>("sinaps_session_set_keepalive", { providerId: acc.providerId, uuid: acc.uuid, on: el.checked });
    } catch (e) {
      setFlash(errText(e));
      el.checked = !el.checked;
    }
    return;
  }
  if (el.dataset.desksite) {
    await setDesktopMode(el.dataset.desksite, null, el.checked ? "on" : "off").catch((e) => setFlash(errText(e)));
    return;
  }
  if (el.dataset.aa && key) {
    const m = meta(accFromKey(key));
    const rule = m.autoApprove ?? { enabled: false, read: true, write: false, run: false };
    (rule as unknown as Record<string, boolean>)[el.dataset.aa] = el.checked;
    m.autoApprove = rule;
    persist();
    runAutoApprove();
    return;
  }
  if (el.dataset.rtEn) {
    const r = routines.find((x) => x.id === el.dataset.rtEn);
    if (r) r.enabled = el.checked;
    persist();
    return;
  }
  if (el.dataset.ctStage) {
    const c = content.find((x) => x.id === el.dataset.ctStage);
    if (c) {
      c.stage = el.value as ContentStage;
      c.updatedAt = Date.now();
      persist();
      render();
    }
    return;
  }
  if (el.dataset.phoneAllow) {
    const key = el.dataset.phoneAllow;
    if (el.checked) phonePrefs.allowed[key] = Date.now();
    else delete phonePrefs.allowed[key];
    saveJson("phonePrefs", phonePrefs);
    render();
    return;
  }
  switch (el.id) {
    case "ext-enabled":
      await guard("ext", async () => {
        extStatus = await invoke<ExtStatus>("sinaps_extensions_set_enabled", { enabled: el.checked });
      });
      return;
    case "set-autoswitch":
      settings.autoSwitchOnQuota = el.checked;
      persist();
      runAutoSwitch();
      return;
    case "set-tokenrefresh":
      settings.tokenRefresh = el.checked;
      persist();
      return;
    case "set-pin-sensitive":
      settings.pinForSensitive = el.checked;
      persist();
      return;
    case "av-file": {
      const file = el.files?.[0];
      if (!file || !avatarEditor) return;
      if (file.size > 15 * 1024 * 1024) {
        setFlash(t("File is too big (max 15 MB)"));
        return;
      }
      avatarEditor.srcUrl = await readFileAsUrl(file);
      avatarEditor.isVideo = file.type.startsWith("video/");
      avatarEditor.videoBlob = file.type.startsWith("video/") || file.type === "image/gif" ? file : undefined;
      avatarEditor.videoMime = file.type;
      avatarEditor.zoom = 1;
      avatarEditor.offX = 0;
      avatarEditor.offY = 0;
      render();
      return;
    }
    case "av-zoom":
    case "av-x":
    case "av-y":
      if (!avatarEditor) return;
      if (el.id === "av-zoom") avatarEditor.zoom = Number(el.value);
      if (el.id === "av-x") avatarEditor.offX = Number(el.value);
      if (el.id === "av-y") avatarEditor.offY = Number(el.value);
      render();
      return;
  }
}

// ======================= Ekstensi Chrome (PC Windows) =======================
type ExtStatus = {
  supported: boolean;
  enabledNow: boolean;
  enabledNextStart: boolean;
  restartNeeded: boolean;
  dir: string;
  extensions: Array<{ folder: string; name: string; version: string; manifestVersion: number }>;
};
let extStatus: ExtStatus | null = null;

function extensionsCard(): string {
  const plat = snap?.platform ?? "";
  if (plat === "android" || plat === "ios") return "";
  if (plat !== "windows") {
    return card(t("Chrome extensions"), `<p class="sx-muted">${tHtml("Chrome extensions only work in the Windows (PC) version, through WebView2.")}</p>`);
  }
  if (!extStatus) {
    return card(
      t("Chrome extensions"),
      `<div class="sx-row"><button class="sx-btn" data-act="ext-load">${tHtml("Show extensions")}</button></div>`,
    );
  }
  const st = extStatus;
  const list = st.extensions.length
    ? `<ul class="sx-list">${st.extensions
        .map(
          (e) =>
            `<li>${escapeHtml(e.name)} <span class="sx-muted">${escapeHtml(e.version)} · MV${e.manifestVersion}</span> <button class="sx-link" data-act="ext-del" data-id="${escapeHtml(e.folder)}">${tHtml("Delete")}</button></li>`,
        )
        .join("")}</ul>`
    : `<div class="sx-empty">${tHtml("No extensions yet.")}</div>`;
  return card(
    t("Chrome extensions"),
    `<p class="sx-muted">${tHtml("Unpacked Chrome extensions (a folder with manifest.json) for every account page. Changes apply after the app is reopened.")}</p>
     ${checkbox("ext-enabled", st.enabledNextStart, t("Turn on Chrome extensions"))}
     ${st.restartNeeded ? `<p class="sx-warn-text">${tHtml("Reopen Sinaps Hub to apply this change.")}</p>` : ""}
     ${list}
     <div class="sx-row"><button class="sx-btn" data-act="ext-add" ${busy === "ext" ? "disabled" : ""}>${tHtml("Add extension folder")}</button></div>
     <p class="sx-muted">${tHtml("Folder")}: <code>${escapeHtml(st.dir)}</code></p>`,
  );
}

// ======================= Mode desktop (Android) =======================
// Disimpan di sisi Kotlin (SharedPreferences "sinaps_desktop_mode") agar WebView akun bisa
// membacanya saat dibuka. Kunci: "acc:<providerId>:<uuid>" dan "site:<providerId>".
let desktopModes: Record<string, boolean> | null = null;
let avatarVideos: Record<string, string> = {};

function isAndroid(): boolean {
  return snap?.platform === "android";
}

let desktopModesLoading = false;
async function loadVaultStatus(): Promise<void> {
  if (vaultLoading) return;
  vaultLoading = true;
  try {
    const list = await invoke<Array<{ uuid: string; savedAtMs: number; backend: string }>>("cookie_vault_status");
    const next: Record<string, number> = {};
    for (const it of list) next[it.uuid] = it.savedAtMs;
    vaultStatus = next;
    vaultBackend = list[0]?.backend ?? (isAndroid() ? "android-keystore" : "app-key-file");
    if (open) render();
  } catch {
    vaultStatus = {};
  } finally {
    vaultLoading = false;
  }
}

function vaultLabel(a: AccountRecord): string {
  const at = vaultStatus[a.uuid];
  if (at === undefined) return t("none");
  return t("saved {0}", at ? fmtTime(at) : "");
}

function vaultButtonsHtml(a: AccountRecord, key: string): string {
  const has = vaultStatus[a.uuid] !== undefined;
  return `${has ? `<button class="sx-btn" data-act="vault-restore" data-key="${key}">${tHtml("Restore session")}</button>` : ""}
          <button class="sx-btn" data-act="vault-backup" data-key="${key}">${tHtml("Save session backup")}</button>
          ${has ? `<button class="sx-btn" data-act="vault-delete" data-key="${key}">${tHtml("Delete backup")}</button>` : ""}`;
}

async function loadDesktopModes(): Promise<void> {
  if (!isAndroid() || desktopModesLoading) return;
  desktopModesLoading = true;
  try {
    const res = await invoke<{ modes: Record<string, boolean>; avatarVideos?: Record<string, string> }>("sinaps_get_desktop_modes");
    desktopModes = res.modes ?? {};
    avatarVideos = res.avatarVideos ?? {};
    if (open) render();
  } catch {
    desktopModes = {};
  } finally {
    desktopModesLoading = false;
  }
}

function desktopControlsHtml(a: AccountRecord, key: string): string {
  if (!isAndroid()) return "";
  const modes = desktopModes ?? {};
  const accKey = `acc:${a.providerId}:${a.uuid}`;
  const siteOn = Boolean(modes[`site:${a.providerId}`]);
  const cur = accKey in modes ? (modes[accKey] ? "on" : "off") : "default";
  const opt = (v: string, label: string) => `<option value="${v}" ${cur === v ? "selected" : ""}>${escapeHtml(label)}</option>`;
  return `<label class="sx-field"><span>${tHtml("Site view")}</span><select class="sx-input" data-desk="${key}">
      ${opt("default", `${t("Follow site default")} (${siteOn ? t("Desktop") : t("Mobile")})`)}
      ${opt("on", t("Desktop"))}
      ${opt("off", t("Mobile"))}
    </select></label>
    ${checkbox(`desksite-${key}`, siteOn, t("Desktop view by default for every account of this site"), `data-desksite="${escapeHtml(a.providerId)}"`)}`;
}

async function setDesktopMode(providerId: string, uuid: string | null, mode: "on" | "off" | "default"): Promise<void> {
  const res = await invoke<{ modes: Record<string, boolean> }>("sinaps_set_desktop_mode", { providerId, uuid, mode });
  desktopModes = res.modes ?? {};
  render();
}


// ======================= Gelembung mengambang & ambil alih HP (Android) =======================
// Agen yang DIIZINKAN boleh meminta aksi HP dengan blok ```sinaps-phone {"action":"tap","x":540,"y":1200}```
// di balasannya. Hub mengubahnya jadi kartu persetujuan; aksi baru jalan setelah pengguna setuju (+PIN
// kalau sudah dipasang). Hasil (termasuk teks layar untuk "read") dikirim balik ke akun itu.
interface PhoneStatus {
  overlayAllowed: boolean;
  bubbleRunning: boolean;
  accessibilityOn: boolean;
}
interface PhoneRequest {
  id: string;
  acc: AccountKey;
  action: string;
  x: number;
  y: number;
  text: string;
  msgId: string;
  at: number;
}
const PHONE_ACTIONS = ["back", "home", "recents", "notifications", "tap", "type", "read"];
let phoneStatus: PhoneStatus | null = null;
let phonePrefs: { allowed: Record<string, number> } = loadJson("phonePrefs", { allowed: {} });
let phoneRequests: PhoneRequest[] = loadJson("phoneRequests", []);
let phoneSeen: string[] = loadJson("phoneSeen", []);
let lastBubbleBadge = -1;

function phoneActionLabel(r: PhoneRequest): string {
  switch (r.action) {
    case "tap":
      return t("Tap the screen at {0}, {1}", Math.round(r.x), Math.round(r.y));
    case "type":
      return t("Type into the focused field: \"{0}\"", r.text.slice(0, 200));
    case "read":
      return t("Read the text on the screen and send it to this account");
    case "back":
      return t("Press Back");
    case "home":
      return t("Go to the home screen");
    case "recents":
      return t("Open recent apps");
    default:
      return t("Open the notification shade");
  }
}

function scanPhoneRequests(): void {
  if (!isAndroid()) return;
  const seen = new Set(phoneSeen);
  let changed = false;
  for (const [key, since] of Object.entries(phonePrefs.allowed)) {
    const acc = findAcc(key);
    if (!acc) continue;
    for (const m of directChat(acc)?.messages ?? []) {
      if (m.role === "user" || m.status !== "done" || m.createdAtMs < since || seen.has(m.id)) continue;
      seen.add(m.id);
      changed = true;
      const re = /```sinaps-phone\s*([\s\S]*?)```/g;
      let match: RegExpExecArray | null;
      let count = 0;
      while ((match = re.exec(m.content)) && count < 5) {
        count += 1;
        try {
          const obj = JSON.parse(match[1]) as { action?: unknown; x?: unknown; y?: unknown; text?: unknown };
          const action = String(obj.action ?? "");
          if (!PHONE_ACTIONS.includes(action)) continue;
          phoneRequests.push({
            id: uid("ph-"),
            acc: { providerId: acc.providerId, uuid: acc.uuid },
            action,
            x: Number(obj.x) || 0,
            y: Number(obj.y) || 0,
            text: typeof obj.text === "string" ? obj.text.slice(0, 4000) : "",
            msgId: m.id,
            at: Date.now(),
          });
          pushNotify({ kind: "approval", title: t("Phone control request"), body: accLabel(acc), providerId: acc.providerId, uuid: acc.uuid });
        } catch {
          /* blok tidak valid diabaikan */
        }
      }
    }
  }
  if (changed) {
    phoneSeen = [...seen].slice(-500);
    saveJson("phoneSeen", phoneSeen);
    if (phoneRequests.length > 50) phoneRequests = phoneRequests.slice(-50);
    saveJson("phoneRequests", phoneRequests);
  }
}

async function refreshPhoneStatus(): Promise<void> {
  phoneStatus = await invoke<PhoneStatus>("sinaps_phone_control", { op: "bubbleStatus" });
}

function syncBubbleBadge(count: number): void {
  if (!isAndroid() || !phoneStatus?.bubbleRunning || count === lastBubbleBadge) return;
  lastBubbleBadge = count;
  void invoke("sinaps_phone_control", { op: "bubbleBadge", badge: count }).catch(() => undefined);
}

async function decidePhoneRequest(id: string, approve: boolean): Promise<void> {
  const r = phoneRequests.find((x) => x.id === id);
  if (!r) return;
  phoneRequests = phoneRequests.filter((x) => x.id !== id);
  saveJson("phoneRequests", phoneRequests);
  const acc = findAcc(k(r.acc));
  if (!approve) {
    approvalLog.unshift({ at: Date.now(), account: acc ? accLabel(acc) : "", summary: phoneActionLabel(r), decision: "deny", auto: false });
    persist();
    return;
  }
  const res = await invoke<{ ok: boolean; result: string }>("sinaps_phone_control", {
    op: "phoneAction",
    action: r.action,
    x: r.x,
    y: r.y,
    text: r.text || null,
  });
  approvalLog.unshift({ at: Date.now(), account: acc ? accLabel(acc) : "", summary: phoneActionLabel(r), decision: res.ok ? "allow" : "failed", auto: false });
  persist();
  if (acc) {
    await sendTo(r.acc, `${t("Phone action result")} (${r.action}): ${res.ok ? "OK" : t("failed")}\n${res.result}`.slice(0, 7000));
  }
}

function phoneRequestCards(): string {
  if (!phoneRequests.length) return "";
  return phoneRequests
    .map((r) => {
      const acc = findAcc(k(r.acc));
      return `<div class="sx-approval">
        <div class="sx-note-t">${escapeHtml(acc ? accLabel(acc) : "?")} <span class="sx-tag bad">${tHtml("Phone control")}</span></div>
        <div class="sx-note-b">${escapeHtml(phoneActionLabel(r))}</div>
        ${r.action === "read" ? `<p class="sx-warn-text">${tHtml("The visible screen text (except password fields) will be sent to this account.")}</p>` : ""}
        <div class="sx-row">
          <button class="sx-btn sx-primary" data-act="phone-approve" data-id="${escapeHtml(r.id)}">${tHtml("Allow once")}</button>
          <button class="sx-btn sx-danger" data-act="phone-deny" data-id="${escapeHtml(r.id)}">${tHtml("Deny")}</button>
        </div>
      </div>`;
    })
    .join("");
}

function phoneCard(): string {
  if (!isAndroid()) return "";
  const st = phoneStatus;
  const statusHtml = st
    ? `<ul class="sx-list">
        <li>${tHtml("Display over other apps")}: <b>${st.overlayAllowed ? tHtml("allowed") : tHtml("not allowed")}</b></li>
        <li>${tHtml("Floating bubble")}: <b>${st.bubbleRunning ? tHtml("on") : tHtml("off")}</b></li>
        <li>${tHtml("Accessibility service")}: <b>${st.accessibilityOn ? tHtml("on") : tHtml("off")}</b></li>
      </ul>`
    : `<p class="sx-muted">${tHtml("Status not checked yet.")}</p>`;
  const accs = accounts()
    .filter(isLoggedIn)
    .map((a) => {
      const key = k(a);
      return checkbox(`phone-allow-${escapeHtml(key)}`, key in phonePrefs.allowed, accLabel(a), `data-phone-allow="${escapeHtml(key)}"`);
    })
    .join("");
  return card(
    t("Floating bubble & phone control"),
    `<p class="sx-muted">${tHtml("The bubble floats over other apps: tap to open Sinaps Hub, drag to move, long-press to close. The number shows waiting approvals and notifications.")}</p>
     ${statusHtml}
     <div class="sx-row">
       <button class="sx-btn" data-act="phone-status">${tHtml("Check status")}</button>
       ${st && !st.overlayAllowed ? `<button class="sx-btn" data-act="phone-overlay">${tHtml("Allow display over other apps")}</button>` : ""}
       ${st?.bubbleRunning ? `<button class="sx-btn" data-act="phone-bubble-off">${tHtml("Turn bubble off")}</button>` : `<button class="sx-btn sx-primary" data-act="phone-bubble-on">${tHtml("Turn bubble on")}</button>`}
     </div>
     <p class="sx-muted">${tHtml("Phone control uses Android's accessibility service. Turn on \"Sinaps Hub – ambil alih HP\" in Accessibility settings. An agent can only ask; every action waits for your approval card (and your PIN if one is set).")}</p>
     <div class="sx-row"><button class="sx-btn" data-act="phone-a11y">${tHtml("Open accessibility settings")}</button></div>
     <p class="sx-note-t">${tHtml("Accounts allowed to ask for phone control")}</p>
     ${accs || `<div class="sx-empty">${tHtml("No signed-in accounts")}</div>`}
     <p class="sx-muted">${tHtml("Tell the agent to answer with a block like:")} <code>\`\`\`sinaps-phone {"action":"read"} \`\`\`</code> · ${tHtml("actions")}: ${PHONE_ACTIONS.join(", ")}</p>`,
  );
}

// ======================= Pairing MCP 6 digit (desktop) =======================
let mcpPairing: { code: string; expiresAtMs: number; pairUrl: string; endpoint: string } | null = null;

function mcpPairingHtml(): string {
  const plat = snap?.platform ?? "";
  if (plat === "android" || plat === "ios") {
    return `<p class="sx-muted">${tHtml("The local MCP server and pairing only run in the PC version.")}</p>`;
  }
  const p = mcpPairing && mcpPairing.expiresAtMs > Date.now() ? mcpPairing : null;
  return `<p class="sx-muted">${tHtml("Pair an MCP client on this computer with a 6-digit code instead of copying the long token. The code works once, for 5 minutes, with at most 5 wrong tries.")}</p>
    ${p
      ? `<p class="sx-pin-code"><b>${escapeHtml(p.code)}</b> <span class="sx-muted">${tHtml("valid until")} ${escapeHtml(fmtTime(p.expiresAtMs))}</span></p>
         <div class="sx-pre">curl -X POST ${escapeHtml(p.pairUrl)} -H "Content-Type: application/json" -d '{"code":"${escapeHtml(p.code)}"}'</div>
         <p class="sx-muted">${tHtml("The answer contains the Bearer token for")} <code>${escapeHtml(p.endpoint)}</code>.</p>
         <div class="sx-row"><button class="sx-btn" data-act="mcp-pair-cancel">${tHtml("Cancel code")}</button></div>`
      : `<div class="sx-row"><button class="sx-btn" data-act="mcp-pair-start">${tHtml("Create pairing code")}</button></div>`}`;
}

// ======================= Server memori opsional =======================
// Server Ingatan/Pustaka milik pengguna sendiri, dikonfigurasi lewat kartu ini.
// Tanpa URL yang dipasang pengguna, fitur ini mati dan tidak ada server bawaan.
let rumahResult = "";

function rumahConfigured(): boolean {
  return Boolean(memoryServerUrl()) && vaultUnlocked() && Boolean(vaultGet("rumah.key"));
}

function rumahCard(): string {
  const opts = accounts()
    .filter(isLoggedIn)
    .map((a) => `<option value="${escapeHtml(k(a))}">${escapeHtml(accLabel(a))}</option>`)
    .join("");
  const ready = rumahConfigured();
  return card(
    t("Memory server (optional)"),
    `<p>${memoryServerUrl() ? `<span class="sx-tag ok">${escapeHtml(memoryServerUrl() ?? "")}</span>` : `<span class="sx-tag">${tHtml("Not set up yet")}</span>`}</p>
     <p class="sx-muted">${tHtml("Optional: connect your own memory/library server. Nothing is built in; fill in your own server URL to use it. Agents can search it with your AI key (saved in the vault) and send results to the account you pick.")}</p>
     <div class="sx-row"><input id="memory-server-url" class="sx-input" placeholder="https://memory.example.com/" value="${escapeHtml(memoryServerUrl() ?? "")}"/><button class="sx-btn" data-act="memory-server-save">${tHtml("Save")}</button><button class="sx-btn" data-act="memory-server-guide">${tHtml("Deploy guide")}</button>${memoryServerUrl() ? `<button class="sx-btn sx-danger" data-act="memory-server-remove">${tHtml("Remove")}</button><button class="sx-btn" data-act="open-rumah">${tHtml("Open memory server")}</button>` : ""}</div>
     ${vaultUnlocked()
       ? `<div class="sx-row"><button class="sx-btn" data-act="rumah-key">${ready ? tHtml("Change key") : tHtml("Add key")}</button></div>`
       : `<p class="sx-muted">${tHtml("Unlock the vault in Security to use saved keys.")}</p>`}
     ${ready
       ? `<div class="sx-row"><input id="rumah-q" class="sx-input" placeholder="${tHtml("What should the agent look up?")}"/>
          <select id="rumah-acc" class="sx-input">${opts}</select>
          <button class="sx-btn sx-primary" data-act="rumah-ask" ${busy === "rumah-ask" ? "disabled" : ""}>${tHtml("Search and send")}</button></div>`
       : ""}
     ${deviceStatus["memory-guide"] ? `<div class="sx-pre">${escapeHtml(deviceStatus["memory-guide"])}</div>` : ""}
     ${rumahResult ? `<div class="sx-pre">${escapeHtml(rumahResult)}</div>` : ""}`,
  );
}

async function rumahAsk(q: string, accKey: string): Promise<void> {
  const key = vaultGet("rumah.key");
  const acc = findAcc(accKey);
  if (!key) throw new Error(t("Not set up yet"));
  if (!acc) throw new Error(t("Choose an account"));
  const base = memoryServerUrl();
  if (!base) throw new Error(t("Memory server is not set up yet"));
  const url = recallUrl(base, q);
  const res = await invoke<{ status: number; body: string }>("sinaps_http_request", {
    request: { method: "GET", url, headers: { Authorization: `Bearer ${key}` } },
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 200)}`);
  const body = res.body.slice(0, 6000);
  rumahResult = body;
  await sendTo(acc, `${t("Notes from memory server for")} "${q}":\n${body}`);
  setFlash(t("Sent to {0}", accLabel(acc)));
}

// ======================= Sinkron data Kantor =======================
function roomOfMessage(messageId: string): string {
  for (const g of snap?.groupChats ?? []) if (g.messages.some((m) => m.id === messageId)) return g.id;
  return "";
}

function kantorLocalState() {
  return { reactions, library, decisions, roomSummaries, tasks, machineLocks, machineFavorites };
}

let kantorTimer: number | null = null;
let kantorBusy = false;
function scheduleKantorSync(delayMs = 1500): void {
  if (kantorTimer !== null) window.clearTimeout(kantorTimer);
  kantorTimer = window.setTimeout(() => {
    kantorTimer = null;
    void runKantorSync();
  }, delayMs);
}

async function runKantorSync(): Promise<void> {
  if (kantorBusy) {
    scheduleKantorSync();
    return;
  }
  kantorBusy = true;
  try {
    const before = kantorFingerprint(kantorLocalState());
    const part = buildKantorPart(kantorLocalState(), kantorMeta, Date.now(), roomOfMessage);
    saveJson("kantorSyncMeta", kantorMeta);
    const merged = await invoke<KantorSyncPart>("sinaps_kantor_exchange", { local: part });
    if (kantorFingerprint(kantorLocalState()) !== before) {
      // Pengguna mengubah sesuatu selama exchange: ulangi supaya perubahan itu ikut.
      scheduleKantorSync(300);
      return;
    }
    const next = applyKantorMerged(merged, kantorMeta, roomOfMessage);
    const changed = kantorFingerprint(next) !== before;
    for (const key of Object.keys(reactions)) delete reactions[key];
    Object.assign(reactions, next.reactions);
    library = next.library;
    decisions = next.decisions;
    for (const key of Object.keys(roomSummaries)) delete roomSummaries[key];
    Object.assign(roomSummaries, next.roomSummaries);
    tasks = next.tasks as TaskItem[];
    const lost = lostLinks(machineLocks, sanitizeLocks(next.machineLocks));
    machineLocks = sanitizeLocks(next.machineLocks);
    // Gelombang I: favorit mesin per akun ikut sinkron (hapus favorit juga tersinkron).
    const favs = sanitizeFavorites(next.machineFavorites ?? {});
    for (const key of Object.keys(machineFavorites)) delete machineFavorites[key];
    Object.assign(machineFavorites, favs);
    for (const x of lost) {
      const body = t("{0} was linked to {1} first on another device, so the link to {2} on this device was cancelled.", x.machineLabel, x.winnerLabel, x.lostOwnerLabel);
      pushNotify({ kind: "machine", title: t("Machine link cancelled"), body });
      flash = body;
    }
    kantorMeta.lastSyncAt = Date.now();
    kantorMeta.lastError = undefined;
    saveJson("kantorSyncMeta", kantorMeta);
    if (changed) {
      saveJson("reactions", reactions);
      saveJson("library", library);
      saveJson("decisions", decisions);
      saveJson("roomSummaries", roomSummaries);
      saveJson("tasks", tasks);
      saveJson("machineLocks", machineLocks);
      saveJson("machineFavorites", machineFavorites);
      if (open && (page === "accounts" || page === "devices") && !document.activeElement?.closest("#sinaps-hub input, #sinaps-hub textarea, #sinaps-hub select")) render();
      if (open && page === "office" && !document.activeElement?.closest("#sinaps-hub input, #sinaps-hub textarea")) render();
    }
  } catch (err) {
    // Di luar app Tauri (mis. pratinjau web) perintah ini tidak ada; data lokal tetap utuh.
    kantorMeta.lastError = String(err).slice(0, 300);
    saveJson("kantorSyncMeta", kantorMeta);
  } finally {
    kantorBusy = false;
  }
}

// ======================= Updater bertanda tangan =======================
// Kunci publik ditanam saat build (env SINAPS_UPDATE_PUBKEY). Ada kunci → app wajib menemukan
// `<aset>.minisig` yang cocok sebelum memasang. Tidak ada kunci → hanya SHA-256 (jujur "Belum diatur").
interface UpdateSigningStatus {
  configured: boolean;
  pubkeyValid: boolean;
  keyId: string | null;
  last: { atMs: number; ok: boolean; filename: string; message: string; keyId: string | null } | null;
}
let updaterStatus: UpdateSigningStatus | null = null;
let updaterStatusError = "";
let updaterStatusLoading = false;

async function loadUpdaterStatus(): Promise<void> {
  if (updaterStatusLoading) return;
  updaterStatusLoading = true;
  try {
    updaterStatus = await invoke<UpdateSigningStatus>("sinaps_update_signing_status");
    updaterStatusError = "";
  } catch (err) {
    updaterStatusError = String(err).slice(0, 300);
  } finally {
    updaterStatusLoading = false;
    if (open && page === "security") render();
  }
}

function updaterSignatureHtml(): string {
  if (!updaterStatus && !updaterStatusError) {
    void loadUpdaterStatus();
    return `<p class="sx-muted">${tHtml("Checking…")}</p>`;
  }
  const st = updaterStatus;
  const refresh = `<div class="sx-row"><button class="sx-btn" data-act="updater-status">${tHtml("Check status")}</button></div>`;
  if (!st) return `<p class="sx-bad">${escapeHtml(updaterStatusError)}</p>${refresh}`;
  const last = st.last
    ? `<p>${tHtml("Last check")}: <span class="sx-tag ${st.last.ok ? "ok" : ""}">${st.last.ok ? tHtml("Signature valid") : tHtml("Rejected")}</span> ${escapeHtml(st.last.filename)} · ${escapeHtml(fmtTime(st.last.atMs))}</p>
       ${st.last.ok ? "" : `<p class="sx-bad">${escapeHtml(tBackend(st.last.message))}</p>`}`
    : `<p class="sx-muted">${tHtml("No update has been checked with a signature on this device yet.")}</p>`;
  if (!st.configured) {
    return `<p><span class="sx-tag">${tHtml("Not set up yet")}</span></p>
      <p class="sx-muted">${tHtml("This build has no update public key (SINAPS_UPDATE_PUBKEY was not set when the app was built). Updates are checked only with the SHA-256 listed in the GitHub release, which comes from the same place as the download, so this app does not claim signed updates. The setup guide is PANDUAN-UPDATER-BERTANDA-TANGAN.md.")}</p>
      ${last}${refresh}`;
  }
  if (!st.pubkeyValid) {
    return `<p><span class="sx-tag">${tHtml("Key invalid")}</span></p>
      <p class="sx-bad">${tHtml("The update public key built into this app is not a valid minisign public key, so every update will be rejected. Rebuild the app with the correct SINAPS_UPDATE_PUBKEY value.")}</p>
      ${last}${refresh}`;
  }
  return `<p><span class="sx-tag ok">${tHtml("Set up")}</span> ${tHtml("Key ID")}: <code>${escapeHtml(st.keyId ?? "")}</code></p>
    <p class="sx-muted">${tHtml("Every update file must come with a matching .minisig signature from the release. A missing or wrong signature stops the update before anything is installed. iOS updates only open the download page, so they are not checked here.")}</p>
    ${last}${refresh}`;
}

// ======================= Buka/tutup & inisialisasi =======================
export function openHub(target: Page = "home"): void {
  open = true;
  page = target;
  document.documentElement.classList.add("sx-open");
  render();
  void loadVaultStatus();
  void loadDesktopModes(); // segarkan mode desktop + URL video avatar tiap Hub dibuka (Android saja)
  if (!snap) void invoke<ManagerSnapshot>("get_manager_state").then((s) => onSnapshot(s, true)).catch(() => undefined);
}

/**
 * Pintu utama buat grup (tombol "+ Grup chat baru" di layar Pesan, Gelombang N lanjutan):
 * buka panel "Grup baru" Ruang Sinaps yang sudah ada — satu jalur saja. Panel itu yang
 * memilih AI anggota lalu membuat ruang server (bila server sudah masuk) atau grup lokal
 * secara jujur (bila belum), dan langsung membukanya. Grup lokal lama tidak diubah.
 */
/** Chat Master di tab Obrolan (Gelombang Z): kartu Master di Rumah membuka ini. */
export function masterChatHtml(): string { return masterPage(); }
export function bindMasterChat(root: ParentNode): void { bindMasterStage(root); }
export async function onMasterChatAction(act: string, btn: HTMLElement): Promise<void> { await onMasterAction(act, btn); }
export async function onMasterChatChange(el: HTMLElement): Promise<boolean> { return onMasterChange(el); }
export async function loadMasterChat(id?: string | null): Promise<void> { if (id !== undefined) setMasterId(id); await loadMaster(); }
export async function setMasterMembers(selected: string[], all: string[], id?: string | null): Promise<void> { if (id !== undefined) setMasterId(id); await setMasterMembersSelection(selected, all); }

export function openNewGroup(): void {
  officeTab = "rooms";
  ruang.open = null;
  roomOrigin = null;
  newGroupOrigin = "messages";
  ruang.showInfo = false;
  ruang.showNewGroup = true;
  openHub("office");
  document.getElementById("room-name")?.focus();
}

/**
 * Baris ruang server untuk daftar Pesan utama (layar utama, bukan Hub): satu sumber
 * data dengan tab Ruang Sinaps (srv.rooms/msgs/members/latest). Server belum masuk
 * (belum diatur / brankas terkunci / belum sign-in) = daftar kosong, tidak ada baris
 * menyesatkan. Memicu masuk-otomatis yang sama seperti tab Ruang Sinaps; bila datanya
 * berubah sesudah itu, onLoaded dipanggil sekali supaya daftar utama menggambar ulang.
 */
export function serverRoomRows(onLoaded?: () => void): ServerRoomListRow[] {
  if (onLoaded) {
    void srvAutoSignIn().then(() => {
      const sig = srvRowsSignature();
      if (sig !== srvRowsSig) {
        srvRowsSig = sig;
        onLoaded();
      }
    });
  }
  const c = ruangClient;
  if (!c?.signedIn) return [];
  return buildServerRoomRows(
    srv.rooms,
    srv.latest,
    srv.msgs,
    srv.members,
    c.userKey,
    (roomId) => ruang.topics[`${SERVER_ROOM_PREFIX}${roomId}`]?.lastReadAt ?? 0
  );
}

/** Ketuk baris ruang server di daftar Pesan utama → layar chat penuh, back pulang ke Pesan. */
export function openServerRoomById(roomId: string): void {
  const room = srv.rooms.find((r) => r.id === roomId);
  if (room) {
    void openServerRoom(room, "messages");
    return;
  }
  officeTab = "rooms";
  roomOrigin = "messages";
  ruang.open = `${SERVER_ROOM_PREFIX}${roomId}`;
  ruang.showInfo = false;
  ruang.showNewGroup = false;
  openHub("office");
  void srvAutoSignIn(true);
}

export function close(): void {
  open = false;
  avatarEditor = null;
  cookieImportKey = null;
  // Overlay tertutup = tidak ada layar chat/panel yang hidup; membuka Hub lagi
  // harus masuk manajemen, bukan menghidupkan ruang lama.
  ruang.open = null;
  ruang.showInfo = false;
  ruang.showNewGroup = false;
  roomOrigin = null;
  newGroupOrigin = null;
  document.documentElement.classList.remove("sx-open");
  document.getElementById("sinaps-hub")?.remove();
  // Layar utama di belakang Hub bisa basi (mis. daftar Pesan digambar sebelum
  // brankas dibuka/ruang server termuat): gambar ulang dengan data terkini.
  srvRowsSig = srvRowsSignature();
  if (snap) snapshotSink?.(snap);
}

export function openAgentInstall(): void {
  openHub("devices");
}

export function openMemoryServer(): void {
  if (!memoryServerUrl()) {
    openHub("devices");
    setFlash(t("Add your own memory server URL to enable this feature (optional)"));
    return;
  }
  void openRumah().catch((e) => {
    openHub("devices");
    setFlash(errText(e));
  });
}

/** Avatar override untuk resolveAccountAvatarUrl() di main.ts. */
export { avatarOverrideUrl };

/** URL video avatar bergerak asli akun (mis. Muse), kosong bila tidak ada/override sendiri. */
export function accountAvatarVideoUrl(providerId: string, uuid: string): string {
  return avatarVideos[`acc:${providerId}:${uuid}`] ?? "";
}

let started = false;
export async function initHub(opts: { onSnapshot: (s: ManagerSnapshot) => void }): Promise<void> {
  if (started) return;
  started = true;
  snapshotSink = opts.onSnapshot;
  startAvatarObserver();
  // Gelombang G: registry mesin agen di Rust ikut daftar perangkat terkini (tanpa rahasia).
  syncExecMachines(true);
  const app = document.querySelector("#app");
  if (app) {
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        updateBadge();
      });
    }).observe(app, { childList: true, subtree: true });
  }
  await listen<ManagerSnapshot>("manager-state-changed", (event) => onSnapshot(event.payload, true));
  // Impor bundel (file, LAN, relay, WebDAV/cloud, termasuk tarik otomatis) menggabung data Kantor
  // di Rust lalu memancarkan event ini; ambil hasil gabungannya.
  await listen<number>("sinaps-kantor-changed", () => scheduleKantorSync(0));
  await listen("sinaps-leases-changed", () => void loadLeases());
  await listen<{ key: string; status: SessionStatus }>("sinaps-session-status", (event) => {
    const { key, status } = event.payload;
    const prev = sessionStore.accounts[key]?.last?.state;
    if ((status.state === "loggedOut" || status.state === "denied") && prev !== status.state) {
      pushNotify({ kind: "session", title: t("Session needs sign-in again"), body: t("A Muse account session has ended. Open the account and sign in again so the cookie guard can keep it alive.") });
    }
    const e = sessionStore.accounts[key] ?? { keepalive: true };
    sessionStore.accounts[key] = { ...e, last: status };
    void loadSessionStatus().then(() => {
      if (open && page === "accounts" && !document.activeElement?.closest("#sinaps-hub input, #sinaps-hub textarea, #sinaps-hub select")) render();
    });
  });
  void loadSessionStatus();
  await listen<string[]>("sinaps-leases-lost", (event) => {
    for (const label of event.payload ?? []) {
      const body = t("{0} lost a machine lock: another device took the same machine earlier, or released it by force.", label);
      pushNotify({ kind: "machine", title: t("Machine lock lost"), body });
      flash = body;
    }
    void loadLeases();
  });
  void loadLeases();
  scheduleKantorSync(0);
  void initMcpmApprovals({ setFlash, render, notify: (title, body) => pushNotify({ kind: "machine", title, body }) });
  void loadMcpmStatus();
  initMuseApi({ setFlash, render });
  void loadMuseApiStatus();
  void initMaster({
    setFlash,
    render,
    privacyMode: () => {
      try { return localStorage.getItem("sinaps.companion.privacy") === "1"; } catch { return false; }
    },
    agentAvatar: (memberId) => {
      if (!memberId.startsWith("muse:")) return null;
      const uuid = memberId.slice("muse:".length);
      const acc = accounts().find((a) => a.providerId === "muse" && a.uuid === uuid);
      if (!acc) return null;
      const override = avatarOverrideUrl(acc);
      const url = override ?? acc.avatarUrl ?? "";
      if (!url) return null;
      const ov = getAvatarOverride(acc);
      const video = override ? "" : (avatarVideos[`acc:${acc.providerId}:${acc.uuid}`] ?? "");
      return { url, video, moving: Boolean(video || ov?.videoKey || ov?.motion) };
    },
  });
  void loadMaster();
  await listen<AiReplyNotificationPayload>("ai-reply-notify", (event) => {
    const p = event.payload;
    if (p.kind === "test") return;
    pushNotify({
      kind: p.kind,
      title: p.title,
      body: p.body,
      providerId: p.providerId,
      uuid: p.accountUuid,
      groupId: p.groupId,
    });
    if (p.providerId && p.accountUuid) {
      lastActive[`${p.providerId}:${p.accountUuid}`] = Date.now();
      saveJson("lastActive", lastActive);
    }
    if (open && page === "notify") render();
  });
  try {
    onSnapshot(await invoke<ManagerSnapshot>("get_manager_state"), true);
  } catch {}
  window.setInterval(() => {
    tickRoutines();
    runTokenRefresh();
  }, 30_000);
  document.addEventListener("keydown", (e) => {
    if (open && e.key === "Escape") handleHubBack();
  });
}

export function hubBadgeCount(): number {
  return unreadCount() + pendingApprovals().length;
}
