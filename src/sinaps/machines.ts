// Sinaps Hub — Gelombang F: mesin kerja per akun.
//
// Aturan Amaan (11 Des 2026):
// - Akun Muse memakai "VM Muse sendiri" (app tidak bisa membacanya; angka hanya dari pelapor).
// - Akun lain bawaannya "Belum punya mesin"; diberi mesin dari kumpulan Perangkat.
// - SATU MESIN HANYA UNTUK SATU AKUN pada satu waktu. Satu akun boleh beberapa mesin.
// - Kunci ikut sinkron terenkripsi (bagian `machineLocks` di KantorSyncPart, digabung di Rust:
//   tautan yang lebih dulu menang). Rekaman dilepas disimpan sebagai tanda supaya perangkat lama
//   tidak menghidupkan tautan lama.
// Gelombang G (keputusan Amaan 11 Des 2026 13:40 WIB): mesin tertaut ke APP dan boleh dipakai
// semua akun/AI. Eksklusif hanya selama dipakai, lewat KUNCI SEMENTARA (lease) di Rust
// (sinaps_leases.rs). Tautan permanen Gelombang F di atas tidak dihapus; sekarang dibaca sebagai
// "mesin favorit" akun itu (lihat `favoriteRefs`). Rekaman lease di sinkron memakai machineRef
// berawalan `lease|` dan tidak pernah dianggap tautan.
// Fungsi di sini murni (tanpa DOM / invoke) supaya mudah diuji.

import reporterScript from "../../server/ruang-sinaps/reporter/sinaps-reporter.py?raw";
import { t } from "../i18n";

export interface AccountRef {
  providerId: string;
  uuid: string;
}

export interface MachineLock {
  machineRef: string;
  machineLabel: string;
  owner: AccountRef | null;
  ownerLabel: string;
  linkedAt: number;
  basedOn: number;
  updatedAt: number;
  released: boolean;
}

export const MAX_MACHINE_LOCKS = 1000;
export const LEASE_REF_PREFIX = "lease|";
/** Laporan pelapor lebih tua dari ini = basi (bukan angka live). */
export const REPORT_STALE_MS = 15 * 60_000;

export const ownerKey = (o: AccountRef | null | undefined): string => (o ? `${o.providerId}:${o.uuid}` : "");

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** Rapikan data dari localStorage / hasil gabung Rust. Data rusak dibuang, bukan dilempar. */
export function sanitizeLocks(raw: unknown): MachineLock[] {
  if (!Array.isArray(raw)) return [];
  const out: MachineLock[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    if (!x || typeof x !== "object") continue;
    const r = x as Record<string, unknown>;
    const ref = str(r.machineRef, 200).trim();
    if (!ref || seen.has(ref) || ref.startsWith(LEASE_REF_PREFIX) || r.lease === true) continue;
    const o = r.owner as Record<string, unknown> | null | undefined;
    const owner = o && typeof o === "object" && typeof o.providerId === "string" && typeof o.uuid === "string" && o.providerId && o.uuid
      ? { providerId: o.providerId.slice(0, 200), uuid: o.uuid.slice(0, 200) }
      : null;
    seen.add(ref);
    out.push({
      machineRef: ref,
      machineLabel: str(r.machineLabel, 120),
      owner,
      ownerLabel: str(r.ownerLabel, 120),
      linkedAt: num(r.linkedAt),
      basedOn: num(r.basedOn),
      updatedAt: num(r.updatedAt),
      released: Boolean(r.released) || owner === null,
    });
    if (out.length >= MAX_MACHINE_LOCKS) break;
  }
  return out;
}

/** Kunci aktif untuk mesin ini, atau undefined kalau bebas. */
export function activeLock(locks: MachineLock[], ref: string): MachineLock | undefined {
  const l = locks.find((x) => x.machineRef === ref);
  return l && !l.released && l.owner ? l : undefined;
}

export function machinesOf(locks: MachineLock[], acc: AccountRef): MachineLock[] {
  const key = ownerKey(acc);
  return locks.filter((l) => !l.released && ownerKey(l.owner) === key);
}

export type LinkResult = { ok: true } | { ok: false; holderLabel: string };

/** Tautkan mesin ke akun. Gagal kalau mesin sedang dipegang akun LAIN (eksklusif). */
export function linkMachine(locks: MachineLock[], ref: string, machineLabel: string, acc: AccountRef, accLabel: string, now: number): LinkResult {
  const i = locks.findIndex((x) => x.machineRef === ref);
  const cur = i >= 0 ? locks[i] : undefined;
  if (cur && !cur.released && cur.owner) {
    if (ownerKey(cur.owner) === ownerKey(acc)) return { ok: true };
    return { ok: false, holderLabel: cur.ownerLabel || ownerKey(cur.owner) };
  }
  const next: MachineLock = {
    machineRef: ref,
    machineLabel,
    owner: { providerId: acc.providerId, uuid: acc.uuid },
    ownerLabel: accLabel,
    linkedAt: now,
    basedOn: cur ? cur.updatedAt : 0,
    updatedAt: Math.max(now, (cur?.updatedAt ?? 0) + 1),
    released: false,
  };
  if (i >= 0) locks[i] = next;
  else locks.push(next);
  return { ok: true };
}

/** Lepaskan mesin. Rekaman tetap ada sebagai tanda dilepas (ikut sinkron). */
export function releaseMachine(locks: MachineLock[], ref: string, now: number): boolean {
  const l = locks.find((x) => x.machineRef === ref);
  if (!l || l.released) return false;
  l.released = true;
  l.updatedAt = Math.max(now, l.updatedAt + 1);
  return true;
}

/** Lepaskan semua mesin milik akun (akun dihapus). Mengembalikan jumlah yang dilepas. */
export function releaseAllOf(locks: MachineLock[], acc: AccountRef, now: number): number {
  let n = 0;
  for (const l of machinesOf(locks, acc)) if (releaseMachine(locks, l.machineRef, now)) n += 1;
  return n;
}

/** Ganti label mesin di semua kunci (mis. perangkat diganti nama). */
export function relabel(locks: MachineLock[], ref: string, label: string): void {
  for (const l of locks) if (l.machineRef === ref) l.machineLabel = label;
}

export interface LostLink {
  machineLabel: string;
  lostOwnerLabel: string;
  winnerLabel: string;
}

/** Tautan yang ada sebelum sinkron tapi kalah oleh akun lain setelah gabung. */
export function lostLinks(before: MachineLock[], after: MachineLock[]): LostLink[] {
  const out: LostLink[] = [];
  for (const b of before) {
    if (b.released || !b.owner) continue;
    const a = activeLock(after, b.machineRef);
    if (a && ownerKey(a.owner) !== ownerKey(b.owner)) {
      out.push({ machineLabel: b.machineLabel || b.machineRef, lostOwnerLabel: b.ownerLabel, winnerLabel: a.ownerLabel || ownerKey(a.owner) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- Gelombang G: favorit + kunci sementara

/** Favorit akun = favorit lokal + tautan lama Gelombang F yang belum dilepas (bukan kunci). */
export function favoriteRefs(locks: MachineLock[], favs: Record<string, string[]>, acc: AccountRef): string[] {
  const key = ownerKey(acc);
  const out = [...(favs[key] ?? [])];
  for (const l of machinesOf(locks, acc)) if (!out.includes(l.machineRef)) out.push(l.machineRef);
  return out;
}

export function sanitizeFavorites(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(v) || k.length > 420) continue;
    const refs = [...new Set(v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 200))].slice(0, 100);
    if (refs.length) out[k] = refs;
  }
  return out;
}

export interface LeaseHolder {
  kind: string;
  id: string;
  label: string;
}

export interface LeaseQueueEntry {
  holder: LeaseHolder;
  task: string;
  since: number;
  seenAt: number;
}

export interface LeaseView {
  machineRef: string;
  machineLabel: string;
  holder: LeaseHolder | null;
  task: string;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
  remote: boolean;
  queue: LeaseQueueEntry[];
}

export interface LeasesState {
  now: number;
  ttlMs: number;
  leases: LeaseView[];
}

/** Kunci yang masih berlaku untuk mesin ini (pakai jam Rust saat daftar diambil + selisih lokal). */
export function liveLease(state: LeasesState | null, ref: string, nowMs: number, fetchedAtMs: number): LeaseView | undefined {
  if (!state) return undefined;
  const v = state.leases.find((x) => x.machineRef === ref);
  if (!v || !v.holder) return undefined;
  const rustNow = state.now + Math.max(0, nowMs - fetchedAtMs);
  return v.expiresAt >= rustNow ? v : undefined;
}

export function queueOf(state: LeasesState | null, ref: string): LeaseQueueEntry[] {
  return state?.leases.find((x) => x.machineRef === ref)?.queue ?? [];
}

/** "3 menit" dsb. untuk jarak waktu (dibulatkan ke bawah, minimal 0). */
export function fmtSpan(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 60) return t("{0} min", m);
  return t("{0} h {1} min", Math.floor(m / 60), m % 60);
}

// ---------------------------------------------------------------- tampilan angka

export function fmtKb(kb: number | null | undefined): string {
  if (kb === null || kb === undefined || !Number.isFinite(kb)) return "—";
  const gb = kb / 1024 / 1024;
  return gb >= 1 ? `${gb.toFixed(gb >= 100 ? 0 : 1)} GB` : `${Math.round(kb / 1024)} MB`;
}

export interface Freshness {
  minutes: number;
  stale: boolean;
}

/** Umur laporan dari jam SERVER saat diterima. Jam masa depan dianggap 0 menit. */
export function freshness(receivedAtIso: string | null | undefined, nowMs: number): Freshness | null {
  if (!receivedAtIso) return null;
  const at = Date.parse(receivedAtIso);
  if (!Number.isFinite(at)) return null;
  const age = Math.max(0, nowMs - at);
  return { minutes: Math.floor(age / 60_000), stale: age > REPORT_STALE_MS };
}

export interface MachineReport {
  id: string;
  label: string;
  received_at: string | null;
  cpu_count: number | null;
  cpu_quota: number | null;
  load1: number | null;
  mem_total_kb: number | null;
  mem_used_kb: number | null;
  mem_avail_kb: number | null;
  disk_total_kb: number | null;
  disk_used_kb: number | null;
  disk_avail_kb: number | null;
}

export function reportSummary(r: MachineReport): string {
  const cpu = r.cpu_count !== null
    ? `${t("CPU")} ${r.cpu_count} ${t("cores")}${r.cpu_quota !== null ? ` (${t("limit {0} cores", String(r.cpu_quota))})` : ""}${r.load1 !== null ? `, load ${r.load1}` : ""}`
    : `${t("CPU")} —`;
  const ram = `${t("RAM")} ${fmtKb(r.mem_used_kb)} / ${fmtKb(r.mem_total_kb)} (${t("free {0}", fmtKb(r.mem_avail_kb))})`;
  const disk = `${t("Disk")} ${fmtKb(r.disk_used_kb)} / ${fmtKb(r.disk_total_kb)} (${t("free {0}", fmtKb(r.disk_avail_kb))})`;
  return `${cpu} · ${ram} · ${disk}`;
}

// ---------------------------------------------------------------- teks salin

export interface GuideMachine {
  label: string;
  kindLabel: string;
  /** Alamat tanpa rahasia (mis. 100.x.y.z:8080 atau nama.ts.net). Kosong = tidak disertakan. */
  address: string;
  how: string;
}

/** Panduan sambungan TANPA rahasia: nama mesin, jenis, alamat publik/tailnet, cara pakai. */
export function connectionGuide(accLabel: string, machines: GuideMachine[]): string {
  const lines = [
    t("Work machines for {0} (no keys or passwords in this text):", accLabel),
    ...machines.map((m, i) => `${i + 1}. ${m.label} (${m.kindLabel})${m.address ? ` — ${m.address}` : ""}\n   ${m.how}`),
    t("If you need a key or password for one of these, ask me; I will share it myself after confirming."),
  ];
  return lines.join("\n");
}

/** Satu baris konteks untuk ditambahkan ke tugas (opsi per akun, tanpa alamat). */
export function machinesContextLine(machines: GuideMachine[]): string {
  if (!machines.length) return "";
  return t("Work machines available to you: {0}. Ask me for access details when needed.", machines.map((m) => `${m.label} (${m.kindLabel})`).join(", "));
}

/** Teks untuk DITEMPEL PENGGUNA ke chat Muse: skrip + perintah pasang. Memuat token pelapor. */
export function reporterInstallText(endpoint: string, token: string): string {
  const dir = "~/workspace/sinaps-reporter";
  return [
    t("Please install the Sinaps Hub capacity reporter on your own VM. It only sends numbers (CPU cores, CPU limit, load, RAM, disk, time) every 5 minutes; no files, chats, process names or secrets."),
    t("1. Save this script as {0}/sinaps-reporter.py:", dir),
    "```bash",
    `mkdir -p ${dir} && chmod 700 ${dir}`,
    `cat > ${dir}/sinaps-reporter.py <<'SINAPS_REPORTER_EOF'`,
    reporterScript.replace(/\n$/, ""),
    "SINAPS_REPORTER_EOF",
    `chmod 700 ${dir}/sinaps-reporter.py`,
    "```",
    t("2. Save the address and the reporter token (the token goes through stdin and is stored with mode 600; do not print it again):"),
    "```bash",
    `printf '%s\\n' '${token}' | python3 ${dir}/sinaps-reporter.py setup --url '${endpoint}'`,
    `python3 ${dir}/sinaps-reporter.py print`,
    `python3 ${dir}/sinaps-reporter.py once`,
    `python3 ${dir}/sinaps-reporter.py install`,
    "```",
    t("3. Your VM can be replaced, which stops background processes. Create a recurring schedule of your own, about every hour, that runs: python3 {0}/sinaps-reporter.py ensure", dir),
    t("4. Tell me the output of 'once' (status=200 means it worked). Do not share the token anywhere else."),
  ].join("\n");
}

/** Token pelapor acak (32 byte, base64url) + hash SHA-256 hex untuk didaftarkan ke server. */
export async function newReporterToken(): Promise<{ token: string; hash: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const token = btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return { token, hash };
}

// Gelombang H (W4): sandbox cloud sebagai mesin agen. Codespaces sengaja tidak ada: REST API resmi
// GitHub tidak bisa menjalankan perintah (lihat sinaps_sandbox.rs).
export const SANDBOX_AGENT_KINDS = ["instabox", "e2b", "daytona"] as const;
export type SandboxAgentKind = (typeof SANDBOX_AGENT_KINDS)[number];

export function isSandboxAgentKind(kind: string): kind is SandboxAgentKind {
  return (SANDBOX_AGENT_KINDS as readonly string[]).includes(kind);
}

/** Sama dengan `valid_sandbox_id` di Rust: id masuk ke path URL, jadi hanya karakter aman. */
export function validSandboxId(kind: string, id: string): boolean {
  if (kind === "instabox") return /^(m_[a-z2-7]{26}|[A-Za-z0-9][A-Za-z0-9-]{0,62})$/.test(id);
  if (kind === "e2b" || kind === "daytona") return /^[A-Za-z0-9_-]{1,128}$/.test(id);
  return false;
}

/** Id sandbox dari body daftar mesin (respons API daftar yang sudah dipakai tombol "Daftar mesin"). */
export function sandboxIdsFromList(kind: string, body: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const obj = data as Record<string, unknown> | null;
  const arr = Array.isArray(data) ? data : Array.isArray(obj?.machines) ? obj.machines : Array.isArray(obj?.items) ? obj.items : [];
  const out: string[] = [];
  for (const x of arr as Array<Record<string, unknown>>) {
    if (!x || typeof x !== "object") continue;
    const id = String(x.sandboxID ?? x.id ?? x.name ?? "");
    if (validSandboxId(kind, id) && !out.includes(id)) out.push(id);
    if (out.length >= 50) break;
  }
  return out;
}
