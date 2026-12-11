// Sinaps Hub — data Kantor ikut bundel sinkron terenkripsi.
//
// Penyimpanan utama tetap localStorage (hub.ts). Lapisan ini mengubah data lokal menjadi
// `KantorSyncPart` (skema sama dengan src-tauri/src/sinaps_kantor_sync.rs), mengirimnya ke Rust
// lewat `sinaps_kantor_exchange`, lalu menerapkan hasil gabungan.
//
// `updatedAt` per rekaman tidak perlu ditulis di setiap tombol: setiap rekaman diberi sidik
// (JSON isinya). Sidik berubah → updatedAt = sekarang. Rekaman yang hilang dari data lokal
// (dihapus pengguna) → tanda hapus dengan isi terakhir (data tidak benar-benar hilang dari
// berkas sinkron). Gabung/konflik dikerjakan di Rust (terbaru menang, impor tidak menghapus).

export const KANTOR_SYNC_SCHEMA_VERSION = 1;
/** Pengguna lokal untuk reaksi. App ini milik satu orang di semua perangkatnya, jadi reaksi di
 * HP dan laptop pemilik dianggap orang yang sama. Server Ruang Sinaps nanti memakai id pengguna asli. */
export const KANTOR_LOCAL_USER = "owner";

export interface KantorReaction {
  messageId: string;
  roomId: string;
  userId: string;
  emoji: string;
  active: boolean;
  updatedAt: number;
}
export interface KantorLibraryItem {
  id: string;
  title: string;
  body: string;
  tags: string;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
}
export interface KantorDecision {
  id: string;
  roomId: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
}
export interface KantorRoomSummary {
  roomId: string;
  text: string;
  updatedAt: number;
}
export interface KantorTask {
  id: string;
  code: string;
  title: string;
  detail: string;
  assignee: { providerId: string; uuid: string } | null;
  status: "queued" | "doing" | "done";
  sentAt?: number;
  doneAt?: number;
  reply?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
}
/** Kunci mesin (Gelombang F). Digabung di Rust (`lock_incoming_wins`): bentrok dua akun → yang
 * lebih dulu menautkan menang; selain itu kejadian terbaru menang. Rekaman dilepas tetap dikirim. */
export interface KantorMachineLock {
  machineRef: string;
  machineLabel: string;
  owner: { providerId: string; uuid: string } | null;
  ownerLabel: string;
  linkedAt: number;
  basedOn: number;
  updatedAt: number;
  released: boolean;
}
/** Gelombang I: mesin favorit per akun. Status aktif/tidak seperti reaksi: hapus favorit = rekaman
 * `active: false` (tanda hapus) yang ikut tersinkron; bentrok → `updatedAt` terbaru menang. */
export interface KantorMachineFavorite {
  accountKey: string;
  machineRef: string;
  active: boolean;
  updatedAt: number;
}
export interface KantorSyncPart {
  schemaVersion: number;
  reactions: KantorReaction[];
  library: KantorLibraryItem[];
  decisions: KantorDecision[];
  roomSummaries: KantorRoomSummary[];
  tasks: KantorTask[];
  /** Tidak ada di bundel lama (sebelum Gelombang F). */
  machineLocks?: KantorMachineLock[];
  /** Tidak ada di bundel lama (sebelum Gelombang I). */
  machineFavorites?: KantorMachineFavorite[];
}

// ---- Bentuk data lokal (struktural, sama dengan yang dipakai hub.ts) ----
export interface LocalLibraryItem {
  id: string;
  title: string;
  body: string;
  tags: string;
  at: number;
}
export interface LocalDecision {
  id: string;
  at: number;
  room: string;
  text: string;
}
export interface LocalSummary {
  at: number;
  text: string;
}
export interface LocalTask {
  id: string;
  code: string;
  title: string;
  detail: string;
  assignee: { providerId: string; uuid: string } | null;
  status: "queued" | "doing" | "done";
  sentAt?: number;
  doneAt?: number;
  reply?: string;
  error?: string;
  createdAt?: number;
}
export interface LocalKantorState {
  reactions: Record<string, string[]>;
  library: LocalLibraryItem[];
  decisions: LocalDecision[];
  roomSummaries: Record<string, LocalSummary>;
  tasks: LocalTask[];
  /** Disalin apa adanya (sudah membawa updatedAt sendiri), tidak lewat sidik/tanda hapus. */
  machineLocks?: KantorMachineLock[];
  /** Gelombang I: akun → ref mesin favorit (data lama tanpa field ini tetap sah). */
  machineFavorites?: Record<string, string[]>;
}

export interface KantorSyncMeta {
  /** kunci rekaman → sidik isi (JSON tanpa updatedAt) */
  fp: Record<string, string>;
  /** kunci rekaman → updatedAt */
  ts: Record<string, number>;
  /** rekaman tanda hapus / reaksi nonaktif, disimpan supaya ikut terkirim */
  tomb: Record<string, KantorReaction | KantorLibraryItem | KantorDecision | KantorTask | KantorMachineFavorite>;
  /** reaksi pengguna lain (dari server/perangkat lain), disimpan apa adanya */
  others: KantorReaction[];
  lastSyncAt?: number;
  lastError?: string;
}

export function emptyKantorMeta(): KantorSyncMeta {
  return { fp: {}, ts: {}, tomb: {}, others: [] };
}

const SEP = "\u001f";
const rKey = (msg: string, user: string, emoji: string) => `r:${msg}${SEP}${user}${SEP}${emoji}`;
const fKey = (account: string, ref: string) => `f:${account}${SEP}${ref}`;

type Content = Record<string, unknown>;
interface Entry {
  key: string;
  content: Content;
  naturalTs: number;
}

function entries(state: LocalKantorState, roomOf: (messageId: string) => string): Entry[] {
  const out: Entry[] = [];
  for (const [messageId, list] of Object.entries(state.reactions)) {
    for (const emoji of list) {
      out.push({
        key: rKey(messageId, KANTOR_LOCAL_USER, emoji),
        content: { messageId, roomId: roomOf(messageId), userId: KANTOR_LOCAL_USER, emoji, active: true },
        naturalTs: 0,
      });
    }
  }
  for (const [accountKey, refs] of Object.entries(state.machineFavorites ?? {})) {
    for (const machineRef of refs) {
      out.push({ key: fKey(accountKey, machineRef), content: { accountKey, machineRef, active: true }, naturalTs: 0 });
    }
  }
  for (const x of state.library) {
    out.push({
      key: `l:${x.id}`,
      content: { id: x.id, title: x.title, body: x.body, tags: x.tags, createdAt: x.at, deleted: false },
      naturalTs: x.at,
    });
  }
  for (const x of state.decisions) {
    out.push({
      key: `d:${x.id}`,
      content: { id: x.id, roomId: x.room, text: x.text, createdAt: x.at, deleted: false },
      naturalTs: x.at,
    });
  }
  for (const [roomId, x] of Object.entries(state.roomSummaries)) {
    out.push({ key: `s:${roomId}`, content: { roomId, text: x.text }, naturalTs: x.at });
  }
  for (const x of state.tasks) {
    const c: Content = {
      id: x.id,
      code: x.code,
      title: x.title,
      detail: x.detail,
      assignee: x.assignee ? { providerId: x.assignee.providerId, uuid: x.assignee.uuid } : null,
      status: x.status,
      createdAt: x.createdAt ?? x.sentAt ?? 0,
      deleted: false,
    };
    if (x.sentAt !== undefined) c.sentAt = x.sentAt;
    if (x.doneAt !== undefined) c.doneAt = x.doneAt;
    if (x.reply !== undefined) c.reply = x.reply;
    if (x.error !== undefined) c.error = x.error;
    out.push({ key: `t:${x.id}`, content: c, naturalTs: x.doneAt ?? x.sentAt ?? x.createdAt ?? 0 });
  }
  return out;
}

/** Sidik gabungan seluruh data lokal; dipakai untuk mendeteksi perubahan selama exchange. */
export function kantorFingerprint(state: LocalKantorState): string {
  return JSON.stringify([state.reactions, state.library, state.decisions, state.roomSummaries, state.tasks, state.machineLocks ?? [], state.machineFavorites ?? {}]);
}

/** Ubah data lokal jadi bagian bundel. Memperbarui `meta` (sidik, waktu, tanda hapus). */
export function buildKantorPart(
  state: LocalKantorState,
  meta: KantorSyncMeta,
  now: number,
  roomOf: (messageId: string) => string,
): KantorSyncPart {
  const part: KantorSyncPart = {
    schemaVersion: KANTOR_SYNC_SCHEMA_VERSION,
    reactions: [],
    library: [],
    decisions: [],
    roomSummaries: [],
    tasks: [],
    machineLocks: (state.machineLocks ?? []).map((l) => ({ ...l, owner: l.owner ? { ...l.owner } : null })),
    machineFavorites: [],
  };
  const seen = new Set<string>();
  for (const e of entries(state, roomOf)) {
    seen.add(e.key);
    const fp = JSON.stringify(e.content);
    if (meta.fp[e.key] !== fp) {
      // Rekaman baru (belum pernah dilihat) memakai waktu aslinya bila ada, supaya data lama
      // hasil migrasi tidak mengalahkan suntingan yang lebih baru di perangkat lain.
      const isNew = meta.fp[e.key] === undefined && !meta.tomb[e.key];
      meta.ts[e.key] = isNew && e.naturalTs > 0 ? e.naturalTs : now;
      meta.fp[e.key] = fp;
    }
    delete meta.tomb[e.key];
    pushRecord(part, e.key, { ...e.content, updatedAt: meta.ts[e.key] ?? now });
  }
  // Hilang dari data lokal → tanda hapus (reaksi: nonaktif). Ringkasan ruang tidak punya hapus.
  for (const key of Object.keys(meta.fp)) {
    if (seen.has(key)) continue;
    const last = JSON.parse(meta.fp[key]) as Content;
    delete meta.fp[key];
    if (key.startsWith("s:")) {
      delete meta.ts[key];
      continue;
    }
    const tomb = key.startsWith("r:") || key.startsWith("f:") ? { ...last, active: false, updatedAt: now } : { ...last, deleted: true, updatedAt: now };
    meta.tomb[key] = tomb as unknown as KantorSyncMeta["tomb"][string];
    meta.ts[key] = now;
  }
  for (const [key, rec] of Object.entries(meta.tomb)) pushRecord(part, key, rec as unknown as Content);
  for (const r of meta.others) part.reactions.push(r);
  return part;
}

function pushRecord(part: KantorSyncPart, key: string, rec: Content): void {
  switch (key[0]) {
    case "r":
      part.reactions.push(rec as unknown as KantorReaction);
      break;
    case "l":
      part.library.push(rec as unknown as KantorLibraryItem);
      break;
    case "d":
      part.decisions.push(rec as unknown as KantorDecision);
      break;
    case "s":
      part.roomSummaries.push(rec as unknown as KantorRoomSummary);
      break;
    case "t":
      part.tasks.push(rec as unknown as KantorTask);
      break;
    case "f":
      (part.machineFavorites ??= []).push(rec as unknown as KantorMachineFavorite);
      break;
  }
}

/** Terapkan hasil gabungan dari Rust: data lokal diganti hasil gabungan (yang selalu memuat
 * semua data lokal), lalu sidik di `meta` disetel ulang supaya tidak dianggap suntingan lokal. */
export function applyKantorMerged(merged: KantorSyncPart, meta: KantorSyncMeta, roomOf: (messageId: string) => string): LocalKantorState {
  const state: LocalKantorState = {
    reactions: {},
    library: [],
    decisions: [],
    roomSummaries: {},
    tasks: [],
    machineLocks: (merged.machineLocks ?? []).map((l) => ({ ...l, owner: l.owner ? { ...l.owner } : null })),
    machineFavorites: {},
  };
  const nextTomb: KantorSyncMeta["tomb"] = {};
  const nextTs: Record<string, number> = {};
  const others: KantorReaction[] = [];
  for (const r of merged.reactions ?? []) {
    if (r.userId !== KANTOR_LOCAL_USER) {
      others.push(r);
      continue;
    }
    const key = rKey(r.messageId, r.userId, r.emoji);
    nextTs[key] = r.updatedAt;
    if (r.active) (state.reactions[r.messageId] ??= []).push(r.emoji);
    else nextTomb[key] = r;
  }
  for (const f of merged.machineFavorites ?? []) {
    const key = fKey(f.accountKey, f.machineRef);
    nextTs[key] = f.updatedAt;
    if (f.active) {
      const list = (state.machineFavorites![f.accountKey] ??= []);
      if (!list.includes(f.machineRef)) list.push(f.machineRef);
    } else nextTomb[key] = f;
  }
  for (const x of merged.library ?? []) {
    nextTs[`l:${x.id}`] = x.updatedAt;
    if (x.deleted) nextTomb[`l:${x.id}`] = x;
    else state.library.push({ id: x.id, title: x.title, body: x.body, tags: x.tags, at: x.createdAt || x.updatedAt });
  }
  for (const x of merged.decisions ?? []) {
    nextTs[`d:${x.id}`] = x.updatedAt;
    if (x.deleted) nextTomb[`d:${x.id}`] = x;
    else state.decisions.push({ id: x.id, at: x.createdAt || x.updatedAt, room: x.roomId, text: x.text });
  }
  for (const x of merged.roomSummaries ?? []) {
    nextTs[`s:${x.roomId}`] = x.updatedAt;
    state.roomSummaries[x.roomId] = { at: x.updatedAt, text: x.text };
  }
  for (const x of merged.tasks ?? []) {
    nextTs[`t:${x.id}`] = x.updatedAt;
    if (x.deleted) {
      nextTomb[`t:${x.id}`] = x;
      continue;
    }
    const t: LocalTask = {
      id: x.id,
      code: x.code,
      title: x.title,
      detail: x.detail,
      assignee: x.assignee ?? null,
      status: x.status,
      createdAt: x.createdAt || x.updatedAt,
    };
    if (x.sentAt !== undefined && x.sentAt !== null) t.sentAt = x.sentAt;
    if (x.doneAt !== undefined && x.doneAt !== null) t.doneAt = x.doneAt;
    if (x.reply !== undefined && x.reply !== null) t.reply = x.reply;
    if (x.error !== undefined && x.error !== null) t.error = x.error;
    state.tasks.push(t);
  }
  state.library.sort((a, b) => b.at - a.at);
  state.decisions.sort((a, b) => b.at - a.at);
  state.tasks.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

  meta.fp = {};
  for (const e of entries(state, roomOf)) meta.fp[e.key] = JSON.stringify(e.content);
  meta.ts = nextTs;
  meta.tomb = nextTomb;
  meta.others = others;
  return state;
}

/** Jumlah reaksi aktif pengguna lain per pesan & emoji (untuk angka kecil di tombol reaksi). */
export function otherReactionCount(meta: KantorSyncMeta, messageId: string, emoji: string): number {
  return meta.others.filter((r) => r.messageId === messageId && r.emoji === emoji && r.active).length;
}
