// Sinaps Hub Gelombang I: klien chat Ruang Sinaps lewat server (Supabase, skema server/ruang-sinaps/supabase/schema.sql).
//
// Aktif HANYA bila alamat server + publishable key diisi pengguna. Tanpa itu Kantor tetap mode lokal.
// Tidak membuat akun/proyek apa pun: masuk memakai Supabase Auth "anonymous sign-in" pada proyek milik
// pengguna (harus diaktifkan pemilik di dashboard; bila belum, server menjawab 422 dan app menampilkannya).
// Modul ini murni (fungsi HTTP disuntikkan) supaya bisa diuji tanpa jaringan.

export type Http = (method: string, url: string, headers: Record<string, string>, body?: string) => Promise<{ status: number; body: string }>;

export interface RuangSession {
  userId: string;
  accessToken: string;
  refreshToken: string;
  /** ms epoch */
  expiresAt: number;
}

export interface ServerRoom {
  id: string;
  slug: string;
  name: string;
  kind: string;
  /** Gelombang I: kolom topik (aditif; null/0 di server lama). */
  icon?: string | null;
  topic_order?: number | null;
  closed_at?: string | null;
  pinned_message_id?: number | null;
}

export interface TopicPatch {
  icon?: string;
  topic_order?: number;
  closed_at?: string | null;
  pinned_message_id?: number | null;
}

export interface ServerMember {
  room_id: string;
  member_key: string;
  display_name: string;
  kind: string;
  platform: string;
  role: string;
  last_seen_at: string | null;
  last_read_id: number;
}

export interface ServerMessage {
  id: number;
  room_id: string;
  author_key: string;
  body: string;
  reply_to: number | null;
  mentions: string[];
  client_id: string | null;
  created_at: string;
  deleted_at: string | null;
}

export class RuangServerError extends Error {
  constructor(
    public code: string,
    public status: number,
    message: string
  ) {
    super(message);
  }
}

const PAGE = 100;

/** Normalisasi alamat proyek: hanya https://<ref>.supabase.co (tanpa path). */
export function supabaseBase(url: string): string | null {
  const m = /^https:\/\/([a-z0-9-]{3,63})\.supabase\.co\/?$/i.exec(url.trim());
  return m ? `https://${m[1].toLowerCase()}.supabase.co` : null;
}

/** slug dari nama ruang, sesuai CHECK di schema.sql. */
export function slugify(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return s || "ruang";
}

/** sha256 hex (dipakai untuk join_code_hash, sama dengan rumus SQL join_room). */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function errFrom(status: number, body: string): RuangServerError {
  const j = parse(body) as Record<string, unknown> | null;
  const code = String(j?.error_code ?? j?.code ?? j?.error ?? `HTTP_${status}`);
  const msg = String(j?.msg ?? j?.message ?? j?.error_description ?? body.slice(0, 200));
  if (status === 422 && /anonymous/i.test(msg + code)) return new RuangServerError("ANON_DISABLED", status, msg);
  if (status === 401 || status === 403) return new RuangServerError("UNAUTHORIZED", status, msg);
  if (status === 404) return new RuangServerError("SCHEMA_MISSING", status, msg);
  return new RuangServerError(code, status, msg);
}

function sessionFrom(j: Record<string, unknown>, now: number): RuangSession {
  const user = j.user as Record<string, unknown> | undefined;
  const access = String(j.access_token ?? "");
  const refresh = String(j.refresh_token ?? "");
  const uid = String(user?.id ?? "");
  if (!access || !refresh || !uid) throw new RuangServerError("AUTH_BAD_RESPONSE", 200, "auth response without session");
  const expiresIn = Number(j.expires_in ?? 3600);
  return { userId: uid, accessToken: access, refreshToken: refresh, expiresAt: now + Math.max(60, expiresIn) * 1000 };
}

export class RuangServerClient {
  constructor(
    private base: string,
    private apiKey: string,
    private http: Http,
    private session: RuangSession | null,
    /** Dipanggil tiap sesi berubah (simpan di brankas; null = keluar). */
    private onSession: (s: RuangSession | null) => void,
    private now: () => number = Date.now
  ) {}

  get signedIn(): boolean {
    return !!this.session;
  }

  get userKey(): string | null {
    return this.session ? `user:${this.session.userId}` : null;
  }

  private async raw(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, auth = true): Promise<unknown> {
    const headers: Record<string, string> = { apikey: this.apiKey, "content-type": "application/json", ...extra };
    if (auth) {
      const s = await this.ensureSession();
      headers.authorization = `Bearer ${s.accessToken}`;
    }
    const res = await this.http(method, `${this.base}${path}`, headers, body === undefined ? undefined : JSON.stringify(body));
    if (res.status === 401 && auth && this.session) {
      // token kedaluwarsa lebih cepat dari perkiraan → segarkan sekali lalu ulang.
      await this.refresh();
      headers.authorization = `Bearer ${this.session!.accessToken}`;
      const again = await this.http(method, `${this.base}${path}`, headers, body === undefined ? undefined : JSON.stringify(body));
      if (again.status >= 300) throw errFrom(again.status, again.body);
      return again.body ? parse(again.body) : null;
    }
    if (res.status >= 300) throw errFrom(res.status, res.body);
    return res.body ? parse(res.body) : null;
  }

  async signInAnonymous(): Promise<RuangSession> {
    const res = await this.http("POST", `${this.base}/auth/v1/signup`, { apikey: this.apiKey, "content-type": "application/json" }, JSON.stringify({ data: {} }));
    if (res.status >= 300) throw errFrom(res.status, res.body);
    this.session = sessionFrom((parse(res.body) as Record<string, unknown>) ?? {}, this.now());
    this.onSession(this.session);
    return this.session;
  }

  private async refresh(): Promise<RuangSession> {
    if (!this.session) throw new RuangServerError("NOT_SIGNED_IN", 0, "not signed in");
    const res = await this.http(
      "POST",
      `${this.base}/auth/v1/token?grant_type=refresh_token`,
      { apikey: this.apiKey, "content-type": "application/json" },
      JSON.stringify({ refresh_token: this.session.refreshToken })
    );
    if (res.status >= 300) {
      // refresh token ditolak → sesi tidak bisa dipakai lagi; minta masuk ulang.
      if (res.status === 400 || res.status === 401) {
        this.session = null;
        this.onSession(null);
      }
      throw errFrom(res.status, res.body);
    }
    this.session = sessionFrom((parse(res.body) as Record<string, unknown>) ?? {}, this.now());
    this.onSession(this.session);
    return this.session;
  }

  async ensureSession(): Promise<RuangSession> {
    if (!this.session) throw new RuangServerError("NOT_SIGNED_IN", 0, "not signed in");
    if (this.session.expiresAt - this.now() < 60_000) return this.refresh();
    return this.session;
  }

  signOut(): void {
    this.session = null;
    this.onSession(null);
  }

  async listRooms(): Promise<ServerRoom[]> {
    const v = await this.raw("GET", "/rest/v1/rooms?select=id,slug,name,kind,icon,topic_order,closed_at,pinned_message_id&archived_at=is.null&order=updated_at.desc&limit=200");
    return Array.isArray(v) ? (v as ServerRoom[]) : [];
  }

  /** Ubah metadata topik (ikon, sematkan, tutup, pesan tersemat). Hanya owner ruang (RLS); selain itu 0 baris. */
  async updateTopic(roomId: string, patch: TopicPatch): Promise<boolean> {
    const body: Record<string, unknown> = {};
    if (patch.icon !== undefined) body.icon = patch.icon.slice(0, 8);
    if (patch.topic_order !== undefined) body.topic_order = Math.max(0, Math.min(1000, Math.floor(patch.topic_order)));
    if (patch.closed_at !== undefined) body.closed_at = patch.closed_at;
    if (patch.pinned_message_id !== undefined) body.pinned_message_id = patch.pinned_message_id;
    const v = await this.raw("PATCH", `/rest/v1/rooms?id=eq.${encodeURIComponent(roomId)}&select=id`, body, { prefer: "return=representation" });
    return Array.isArray(v) && v.length > 0;
  }

  /** Buat ruang (topik). joinCode opsional: yang disimpan server hanya hash-nya. */
  async createRoom(name: string, joinCode?: string): Promise<ServerRoom> {
    const row: Record<string, unknown> = { name: name.trim().slice(0, 80), slug: slugify(name), kind: "division" };
    if (joinCode) row.join_code_hash = await sha256Hex(joinCode);
    const v = await this.raw("POST", "/rest/v1/rooms?select=id,slug,name,kind", row, { prefer: "return=representation" });
    const r = Array.isArray(v) ? (v[0] as ServerRoom | undefined) : undefined;
    if (!r) throw new RuangServerError("CREATE_FAILED", 200, "no row returned");
    return r;
  }

  async joinRoom(roomId: string, code: string, memberKey: string, displayName: string, platform = ""): Promise<boolean> {
    const v = await this.raw("POST", "/rest/v1/rpc/join_room", {
      p_room: roomId,
      p_code: code,
      p_member_key: memberKey,
      p_display_name: displayName.slice(0, 80),
      p_platform: platform.slice(0, 32),
    });
    return v === true;
  }

  /** Daftarkan akun AI milik sendiri ke ruang yang sudah diikuti. Sudah terdaftar = sukses. */
  async addOwnMember(roomId: string, memberKey: string, displayName: string, platform = ""): Promise<void> {
    try {
      await this.raw(
        "POST",
        "/rest/v1/room_members",
        { room_id: roomId, member_key: memberKey, display_name: displayName.slice(0, 80), kind: "agent", platform: platform.slice(0, 32), role: "member" },
        { prefer: "return=minimal" }
      );
    } catch (e) {
      if (e instanceof RuangServerError && e.status === 409) return;
      throw e;
    }
  }

  async listMembers(roomId: string): Promise<ServerMember[]> {
    const v = await this.raw(
      "GET",
      `/rest/v1/room_members?select=room_id,member_key,display_name,kind,platform,role,last_seen_at,last_read_id&room_id=eq.${encodeURIComponent(roomId)}&limit=200`
    );
    return Array.isArray(v) ? (v as ServerMember[]) : [];
  }

  /** Keyset: pesan dengan id > afterId, urut naik, maks 100 (tanpa OFFSET). */
  async fetchMessages(roomId: string, afterId = 0, limit = PAGE): Promise<ServerMessage[]> {
    const n = Math.max(1, Math.min(PAGE, Math.floor(limit)));
    const v = await this.raw(
      "GET",
      `/rest/v1/messages?select=id,room_id,author_key,body,reply_to,mentions,client_id,created_at,deleted_at&room_id=eq.${encodeURIComponent(roomId)}&id=gt.${Math.max(0, Math.floor(afterId))}&order=id.asc&limit=${n}`
    );
    return Array.isArray(v) ? (v as ServerMessage[]) : [];
  }

  /**
   * Pesan terakhir tiap ruang dalam SATU query (untuk cuplikan daftar Pesan utama).
   * Urut id menurun + batas baris: yang diambil per ruang adalah baris pertama yang muncul.
   * Hasilnya hanya cuplikan — TIDAK dimasukkan ke cache riwayat ruang (bisa berlubang).
   */
  async fetchLatestMessages(roomIds: string[]): Promise<Record<string, ServerMessage>> {
    const ids = roomIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 200);
    if (!ids.length) return {};
    const v = await this.raw(
      "GET",
      `/rest/v1/messages?select=id,room_id,author_key,body,reply_to,mentions,client_id,created_at,deleted_at&room_id=in.(${ids.join(",")})&order=id.desc&limit=200`
    );
    return latestByRoom(Array.isArray(v) ? (v as ServerMessage[]) : []);
  }

  /** Kirim pesan. clientId membuat kirim ulang tidak dobel (indeks unik room_id+client_id). */
  async sendMessage(m: { roomId: string; body: string; replyTo?: number | null; mentions?: string[]; clientId: string; authorKey?: string }): Promise<ServerMessage | null> {
    const author = m.authorKey ?? this.userKey;
    if (!author) throw new RuangServerError("NOT_SIGNED_IN", 0, "not signed in");
    const body = m.body.trim().slice(0, 8000);
    if (!body) throw new RuangServerError("EMPTY", 0, "empty message");
    try {
      const v = await this.raw(
        "POST",
        "/rest/v1/messages?select=id,room_id,author_key,body,reply_to,mentions,client_id,created_at,deleted_at",
        { room_id: m.roomId, author_key: author, body, reply_to: m.replyTo ?? null, mentions: (m.mentions ?? []).slice(0, 50), client_id: m.clientId.slice(0, 64) },
        { prefer: "return=representation" }
      );
      return Array.isArray(v) ? ((v[0] as ServerMessage) ?? null) : null;
    } catch (e) {
      // 409 = client_id sama sudah tersimpan (kirim ulang) → dianggap terkirim.
      if (e instanceof RuangServerError && e.status === 409) return null;
      throw e;
    }
  }

  async touchPresence(roomId: string, memberKey: string, lastReadId?: number): Promise<void> {
    await this.raw("POST", "/rest/v1/rpc/touch_presence", { p_room: roomId, p_member_key: memberKey, p_last_read: lastReadId ?? null });
  }
}

/**
 * Pastikan ruang yang baru dibuat ada di daftar lokal (di depan), tanpa dobel.
 * Dipakai sesudah Buat ruang supaya topiknya bisa langsung dibuka walau daftar
 * hasil refresh belum memuatnya.
 */
export function mergeCreatedRoom(rooms: ServerRoom[], created: ServerRoom): ServerRoom[] {
  return rooms.some((r) => r.id === created.id) ? rooms : [created, ...rooms];
}

/** Gabungkan halaman pesan baru ke cache lokal (urut id, tanpa duplikat, batas ukuran). */
export function mergeMessages(cache: ServerMessage[], incoming: ServerMessage[], max = 500): ServerMessage[] {
  const byId = new Map<number, ServerMessage>();
  for (const m of cache) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return Array.from(byId.values())
    .sort((a, b) => a.id - b.id)
    .slice(-max);
}

/** Dari daftar pesan urut id menurun, ambil yang pertama (= terbaru) untuk tiap ruang. */
export function latestByRoom(msgs: ServerMessage[]): Record<string, ServerMessage> {
  const out: Record<string, ServerMessage> = {};
  for (const m of msgs) if (!out[m.room_id]) out[m.room_id] = m;
  return out;
}

/** Satu baris ruang server untuk daftar Pesan utama (bentuk grup). */
export interface ServerRoomListRow {
  id: string;
  name: string;
  icon: string;
  memberCount: number;
  /** Cuplikan pesan terakhir; kosong bila belum ada datanya. */
  preview: string;
  previewSender: string;
  previewMine: boolean;
  lastAtMs: number;
  /** Belum dibaca dari pesan yang sudah dimuat; 0 bila datanya belum ada/sudah dibaca. */
  unread: number;
}

/**
 * Susun baris daftar Pesan dari data yang sama dengan tab Ruang Sinaps
 * (srv.rooms / srv.msgs / srv.members + cuplikan srv.latest). Murni, tanpa jaringan.
 */
export function buildServerRoomRows(
  rooms: ServerRoom[],
  latest: Record<string, ServerMessage>,
  msgs: Record<string, ServerMessage[]>,
  members: Record<string, ServerMember[]>,
  userKey: string | null,
  lastReadAt: (roomId: string) => number
): ServerRoomListRow[] {
  return rooms.map((r) => {
    const loaded = msgs[r.id] ?? [];
    const last = loaded[loaded.length - 1] ?? latest[r.id];
    const names = new Map((members[r.id] ?? []).map((m) => [m.member_key, m.display_name] as [string, string]));
    const since = lastReadAt(r.id);
    return {
      id: r.id,
      name: r.name,
      icon: r.icon ?? "",
      memberCount: (members[r.id] ?? []).length,
      preview: last && !last.deleted_at ? last.body : "",
      previewSender: last ? names.get(last.author_key) ?? last.author_key.split(":")[0] : "",
      previewMine: !!last && !!userKey && last.author_key === userKey,
      lastAtMs: last ? Date.parse(last.created_at) || 0 : 0,
      unread: loaded.filter(
        (m) => m.author_key !== userKey && !m.deleted_at && (Date.parse(m.created_at) || 0) > since
      ).length,
    };
  });
}

/** Metadata topik dari baris ruang server (dipakai tampilan). */
export function topicMetaFromServer(r: ServerRoom): { icon?: string; pinned: boolean; closed: boolean; pinnedMsgId?: string } {
  return {
    icon: r.icon ? r.icon : undefined,
    pinned: (r.topic_order ?? 0) > 0,
    closed: !!r.closed_at,
    pinnedMsgId: r.pinned_message_id ? `srv:${r.pinned_message_id}` : undefined,
  };
}

// ------------------------------------------------------------------ adaptor ke bentuk ruang app

export const SERVER_ROOM_PREFIX = "srv:";

export interface ChatLikeMessage {
  id: string;
  role: string;
  sender: { providerId: string; uuid: string } | null;
  senderName: string;
  content: string;
  createdAtMs: number;
  status: "done";
  targets: never[];
  error: null;
  replyToId: string | null;
}

/** "muse:<uuid>" → AccountKey; "user:<uid>" (manusia) → null. */
export function memberKeyToAccount(key: string): { providerId: string; uuid: string } | null {
  const i = key.indexOf(":");
  if (i <= 0 || key.startsWith("user:")) return null;
  return { providerId: key.slice(0, i), uuid: key.slice(i + 1) };
}

export function serverMessageToChat(m: ServerMessage, userKey: string | null, names: Map<string, string>): ChatLikeMessage {
  const mine = !!userKey && m.author_key === userKey;
  return {
    id: `${SERVER_ROOM_PREFIX}${m.id}`,
    role: mine ? "user" : "assistant",
    sender: mine ? null : memberKeyToAccount(m.author_key),
    senderName: names.get(m.author_key) ?? m.author_key.split(":")[0],
    content: m.deleted_at ? "" : m.body,
    createdAtMs: Date.parse(m.created_at) || 0,
    status: "done",
    targets: [],
    error: null,
    replyToId: m.reply_to ? `${SERVER_ROOM_PREFIX}${m.reply_to}` : null,
  };
}

/** Nomor pesan server dari id tampilan "srv:<n>". */
export function serverMessageNumber(id: string | null | undefined): number | null {
  if (!id || !id.startsWith(SERVER_ROOM_PREFIX)) return null;
  const n = Number(id.slice(SERVER_ROOM_PREFIX.length));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
