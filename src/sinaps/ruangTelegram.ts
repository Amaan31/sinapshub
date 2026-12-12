// Sinaps Hub Gelombang M: Ruang Sinaps lewat Telegram (jenis server ketiga, sejajar Supabase/Cloudflare).
//
// Hanya Bot API resmi (https://api.telegram.org/bot<token>/<method>). Grup Telegram dengan fitur Topik
// (forum): tiap topik Telegram = satu topik Ruang Sinaps (message_thread_id). Aktif HANYA bila pengguna
// mengisi Chat ID grup + token bot dan menyalakannya; bawaan mati.
//
// Batas Telegram yang ditulis jujur di UI:
// - getUpdates hanya menyimpan pesan yang belum diambil selama 24 jam; lebih lama dari itu hilang.
// - Bot tidak menerima pesan bot lain dan pesannya sendiri → pesan yang dikirim app dicatat lokal.
// - Bot harus admin untuk menyematkan pesan / membuat topik; privacy mode harus dimatikan di BotFather
//   agar bot bisa membaca pesan manusia di grup.
// - Bot API tidak punya "daftar topik": topik dikenali dari pesan pembuatan topik, dibuat lewat app,
//   atau ditambahkan manual dengan ID topik.
// Modul ini murni (fungsi HTTP disuntikkan) supaya bisa diuji tanpa jaringan. Token tidak pernah ditulis
// ke teks galat (disamarkan) dan tidak disimpan di sini.

export type Http = (method: string, url: string, headers: Record<string, string>, body?: string) => Promise<{ status: number; body: string }>;

export const TG_API = "https://api.telegram.org";
/** Prefix id topik Ruang Sinaps untuk topik Telegram: "tg:<message_thread_id>". */
export const TG_ROOM_PREFIX = "tg:";
/** Prefix id pesan tampilan: "tgm:<message_id>" (message_id unik per grup). */
export const TG_MSG_PREFIX = "tgm:";
/** Topik "General" grup forum tidak punya message_thread_id; di app diberi nomor 0. */
export const TG_GENERAL_THREAD = 0;
/** Batas teks sendMessage Telegram. */
export const TG_TEXT_MAX = 4096;
const MAX_PER_THREAD = 500;

export type TelegramErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "CONFLICT"
  | "NOT_ADMIN"
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "SERVER"
  | "NETWORK"
  | "BAD_RESPONSE";

export class TelegramError extends Error {
  constructor(
    public code: TelegramErrorCode,
    public status: number,
    message: string,
    public retryAfterSec?: number
  ) {
    super(message);
  }
}

/** Format token BotFather: <id bot>:<35-an karakter>. */
export function validBotToken(token: string): boolean {
  return /^\d{6,12}:[A-Za-z0-9_-]{30,64}$/.test(token);
}

/** Hanya supergroup (-100…): grup biasa tidak punya fitur Topik. */
export function validChatId(raw: string): string | null {
  const s = raw.trim();
  return /^-100\d{6,14}$/.test(s) ? s : null;
}

export function redactToken(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("<token>");
}

/** Backoff galat jaringan/server: 2 s, 4 s, 8 s … maks 60 s. */
export function backoffMs(failures: number): number {
  return Math.min(60_000, 2000 * 2 ** Math.max(0, Math.min(10, failures - 1)));
}

function parse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function errorFrom(status: number, j: Record<string, unknown> | null, token: string): TelegramError {
  const desc = redactToken(String(j?.description ?? `HTTP ${status}`), token).slice(0, 300);
  const params = (j?.parameters ?? {}) as Record<string, unknown>;
  if (status === 429) {
    // Hormati nilai server apa adanya (dibulatkan ke atas, tanpa batas atas) supaya tidak mencoba lebih cepat.
    const ra = Math.max(1, Math.ceil(Number(params.retry_after ?? 30) || 30));
    return new TelegramError("RATE_LIMITED", status, desc, ra);
  }
  if (status === 401) return new TelegramError("UNAUTHORIZED", status, desc);
  if (status === 403) return new TelegramError("FORBIDDEN", status, desc);
  if (status === 409) return new TelegramError("CONFLICT", status, desc);
  if (status === 404) return new TelegramError("NOT_FOUND", status, desc);
  if (status === 400 && /not enough rights|administrator|CHAT_ADMIN_REQUIRED/i.test(desc)) return new TelegramError("NOT_ADMIN", status, desc);
  if (status >= 500) return new TelegramError("SERVER", status, desc);
  return new TelegramError("BAD_REQUEST", status, desc);
}

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  can_read_all_group_messages?: boolean;
}

export interface TgRawMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  chat: { id: number };
  date: number;
  from?: TgUser;
  sender_chat?: { title?: string };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
  forum_topic_created?: { name: string };
  forum_topic_edited?: { name?: string };
}

export interface TgUpdate {
  update_id: number;
  message?: TgRawMessage;
  edited_message?: TgRawMessage;
}

export class TelegramBot {
  private blockedUntil = 0;

  constructor(
    private token: string,
    private http: Http,
    private now: () => number = Date.now
  ) {}

  /** Selama masa tunggu 429, semua panggilan ditahan lokal tanpa menyentuh jaringan. */
  get rateLimitedUntil(): number {
    return this.blockedUntil;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const t = this.now();
    if (t < this.blockedUntil) {
      throw new TelegramError("RATE_LIMITED", 429, "rate limited (waiting)", Math.ceil((this.blockedUntil - t) / 1000));
    }
    let res: { status: number; body: string };
    try {
      res = await this.http("POST", `${TG_API}/bot${this.token}/${method}`, { "content-type": "application/json" }, JSON.stringify(params));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new TelegramError("NETWORK", 0, redactToken(msg, this.token).slice(0, 300));
    }
    const j = parse(res.body);
    if (res.status === 200 && j?.ok === true) return j.result as T;
    const err = errorFrom(res.status === 200 ? Number(j?.error_code ?? 500) : res.status, j, this.token);
    if (err.code === "RATE_LIMITED") this.blockedUntil = this.now() + (err.retryAfterSec ?? 30) * 1000;
    throw err;
  }

  getMe(): Promise<TgUser> {
    return this.call<TgUser>("getMe");
  }

  getChat(chatId: string): Promise<{ id: number; type: string; title?: string; is_forum?: boolean }> {
    return this.call("getChat", { chat_id: chatId });
  }

  getChatMember(chatId: string, userId: number): Promise<{ status: string; can_pin_messages?: boolean; can_manage_topics?: boolean }> {
    return this.call("getChatMember", { chat_id: chatId, user_id: userId });
  }

  sendMessage(m: { chatId: string; threadId: number; text: string; replyTo?: number | null }): Promise<TgRawMessage> {
    const body: Record<string, unknown> = { chat_id: m.chatId, text: m.text.slice(0, TG_TEXT_MAX) };
    if (m.threadId !== TG_GENERAL_THREAD) body.message_thread_id = m.threadId;
    if (m.replyTo) body.reply_parameters = { message_id: m.replyTo, allow_sending_without_reply: true };
    return this.call<TgRawMessage>("sendMessage", body);
  }

  /** Long polling. timeoutSec ≤ 25 agar selesai sebelum batas 30 detik lapisan HTTP app. */
  getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]> {
    return this.call<TgUpdate[]>("getUpdates", {
      offset,
      timeout: Math.max(0, Math.min(25, Math.floor(timeoutSec))),
      limit: 100,
      allowed_updates: ["message", "edited_message"],
    });
  }

  /** Bot (non-premium) hanya bisa memberi satu reaksi per pesan; null = hapus reaksi. */
  setReaction(chatId: string, messageId: number, emoji: string | null): Promise<boolean> {
    return this.call<boolean>("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: emoji ? [{ type: "emoji", emoji }] : [] });
  }

  pin(chatId: string, messageId: number): Promise<boolean> {
    return this.call<boolean>("pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: true });
  }

  unpin(chatId: string, messageId: number): Promise<boolean> {
    return this.call<boolean>("unpinChatMessage", { chat_id: chatId, message_id: messageId });
  }

  /** getUpdates ditolak (409) selama bot punya webhook; ini melepasnya tanpa membuang pesan tertunda. */
  deleteWebhook(): Promise<boolean> {
    return this.call<boolean>("deleteWebhook", { drop_pending_updates: false });
  }

  /** Butuh bot admin dengan hak "Manage topics". */
  createTopic(chatId: string, name: string): Promise<{ message_thread_id: number; name: string }> {
    return this.call("createForumTopic", { chat_id: chatId, name: name.trim().slice(0, 128) });
  }
}

// ------------------------------------------------------------------ penyimpanan lokal

export interface TgMessage {
  id: number;
  threadId: number;
  fromId: number;
  fromName: string;
  isBot: boolean;
  /** Dikirim dari app ini (dicatat lokal karena bot tidak menerima pesannya sendiri). */
  mine: boolean;
  /** Akun app yang "mengirim" (bot kru atau bot utama + nama). null = pengguna app. */
  authorKey: string | null;
  text: string;
  dateMs: number;
  replyTo: number | null;
}

export interface TgTopic {
  threadId: number;
  name: string;
}

export interface TgStore {
  chatId: string;
  /** update_id terakhir + 1 (getUpdates offset). */
  offset: number;
  topics: TgTopic[];
  msgs: Record<string, TgMessage[]>;
  /** clientId → message_id, supaya kirim ulang tidak dobel. */
  sent: Record<string, number>;
}

export function emptyStore(chatId: string): TgStore {
  return { chatId, offset: 0, topics: [], msgs: {}, sent: {} };
}

function displayName(m: TgRawMessage): string {
  if (m.from) {
    const n = [m.from.first_name, m.from.last_name].filter(Boolean).join(" ").trim();
    return (n || (m.from.username ? `@${m.from.username}` : String(m.from.id))).slice(0, 80);
  }
  return (m.sender_chat?.title ?? "Telegram").slice(0, 80);
}

function threadOf(m: TgRawMessage): number {
  return m.is_topic_message && m.message_thread_id ? m.message_thread_id : TG_GENERAL_THREAD;
}

function upsert(store: TgStore, msg: TgMessage, max = MAX_PER_THREAD): boolean {
  const key = String(msg.threadId);
  const list = store.msgs[key] ?? [];
  const i = list.findIndex((x) => x.id === msg.id);
  if (i >= 0) {
    list[i] = { ...list[i], text: msg.text };
    store.msgs[key] = list;
    return false;
  }
  list.push(msg);
  list.sort((a, b) => a.id - b.id);
  store.msgs[key] = list.slice(-max);
  return true;
}

function upsertTopic(store: TgStore, threadId: number, name: string): void {
  const t = store.topics.find((x) => x.threadId === threadId);
  if (t) t.name = name.slice(0, 128);
  else store.topics.push({ threadId, name: name.slice(0, 128) });
}

/** Tambah topik yang sudah ada di grup secara manual (Bot API tidak bisa mendaftar topik). */
export function addTopic(store: TgStore, threadId: number, name: string): boolean {
  if (!Number.isSafeInteger(threadId) || threadId <= 0 || !name.trim()) return false;
  upsertTopic(store, threadId, name.trim());
  return true;
}

/** Masukkan hasil getUpdates ke penyimpanan. Mengembalikan jumlah pesan baru. */
export function applyUpdates(store: TgStore, updates: TgUpdate[], chatId: string, max = MAX_PER_THREAD): number {
  let added = 0;
  for (const u of updates) {
    if (Number.isSafeInteger(u.update_id)) store.offset = Math.max(store.offset, u.update_id + 1);
    const edited = !u.message && !!u.edited_message;
    const m = u.message ?? u.edited_message;
    if (!m || String(m.chat?.id) !== chatId) continue;
    const thread = threadOf(m);
    if (m.forum_topic_created && m.message_thread_id) {
      upsertTopic(store, m.message_thread_id, m.forum_topic_created.name);
      continue;
    }
    if (m.forum_topic_edited?.name && m.message_thread_id) {
      upsertTopic(store, m.message_thread_id, m.forum_topic_edited.name);
      continue;
    }
    const text = m.text ?? m.caption ?? "";
    if (!text) continue;
    let replyTo = m.reply_to_message?.message_id ?? null;
    // Di grup forum, tiap pesan topik "membalas" pesan pembuka topik; itu bukan balasan sungguhan.
    if (replyTo !== null && replyTo === m.message_thread_id) replyTo = null;
    const msg: TgMessage = {
      id: m.message_id,
      threadId: thread,
      fromId: m.from?.id ?? 0,
      fromName: displayName(m),
      isBot: !!m.from?.is_bot,
      mine: false,
      authorKey: null,
      text: text.slice(0, TG_TEXT_MAX),
      dateMs: (m.date || 0) * 1000,
      replyTo,
    };
    if (edited) {
      const list = store.msgs[String(thread)];
      const cur = list?.find((x) => x.id === m.message_id);
      if (cur) cur.text = msg.text;
      continue;
    }
    if (upsert(store, msg, max)) added++;
  }
  return added;
}

// ------------------------------------------------------------------ kirim

/** Bot kru (bila tokennya diisi) supaya nama & foto tampil sendiri; selain itu bot utama + nama di teks. */
export function pickBot(authorKey: string | null, crewTokens: Record<string, string>, readerToken: string): { token: string; prefixName: boolean } {
  if (authorKey && crewTokens[authorKey]) return { token: crewTokens[authorKey], prefixName: false };
  return { token: readerToken, prefixName: !!authorKey };
}

export function outgoingText(senderName: string | null, text: string): string {
  const body = senderName ? `${senderName}: ${text}` : text;
  return body.slice(0, TG_TEXT_MAX);
}

export async function sendOnce(
  store: TgStore,
  bot: TelegramBot,
  m: {
    clientId: string;
    threadId: number;
    text: string;
    /** Nama yang ditulis di depan teks (dipakai saat kru tidak punya bot sendiri). */
    senderName: string | null;
    authorKey: string | null;
    replyTo?: number | null;
    /** Nama tampilan lokal (mis. nama kru dengan bot sendiri). Bawaan: senderName. */
    displayName?: string;
  }
): Promise<TgMessage> {
  const prev = store.sent[m.clientId];
  if (prev !== undefined) {
    const found = (store.msgs[String(m.threadId)] ?? []).find((x) => x.id === prev);
    if (found) return found;
  }
  const raw = await bot.sendMessage({ chatId: store.chatId, threadId: m.threadId, text: outgoingText(m.senderName, m.text), replyTo: m.replyTo ?? null });
  const msg: TgMessage = {
    id: raw.message_id,
    threadId: m.threadId,
    fromId: raw.from?.id ?? 0,
    fromName: m.displayName ?? m.senderName ?? "",
    isBot: true,
    mine: true,
    authorKey: m.authorKey,
    text: m.text.slice(0, TG_TEXT_MAX),
    dateMs: (raw.date || 0) * 1000,
    replyTo: m.replyTo ?? null,
  };
  store.sent[m.clientId] = msg.id;
  const keys = Object.keys(store.sent);
  if (keys.length > 1000) for (const k of keys.slice(0, keys.length - 1000)) delete store.sent[k];
  upsert(store, msg);
  return msg;
}

// ------------------------------------------------------------------ polling

export interface PollResult {
  /** Tunggu sebelum panggilan berikutnya. */
  delayMs: number;
  /** Berhenti total (token salah, bot dikeluarkan, webhook aktif) sampai pengguna memperbaiki. */
  stop: boolean;
  newMessages: number;
  error?: TelegramError;
}

export async function pollOnce(store: TgStore, bot: TelegramBot, opts: { timeoutSec: number; failures: number }): Promise<PollResult> {
  try {
    const ups = await bot.getUpdates(store.offset, opts.timeoutSec);
    const n = applyUpdates(store, Array.isArray(ups) ? ups : [], store.chatId);
    return { delayMs: 0, stop: false, newMessages: n };
  } catch (e) {
    const err = e instanceof TelegramError ? e : new TelegramError("NETWORK", 0, String(e));
    if (err.code === "RATE_LIMITED") return { delayMs: (err.retryAfterSec ?? 30) * 1000, stop: false, newMessages: 0, error: err };
    if (err.code === "UNAUTHORIZED" || err.code === "FORBIDDEN" || err.code === "CONFLICT" || err.code === "NOT_FOUND") {
      return { delayMs: 0, stop: true, newMessages: 0, error: err };
    }
    return { delayMs: backoffMs(opts.failures + 1), stop: false, newMessages: 0, error: err };
  }
}

// ------------------------------------------------------------------ reaksi & cek setup

/** Reaksi app → emoji yang diizinkan Telegram untuk reaksi. */
const REACTION_MAP: Record<string, string> = { "👍": "👍", "✅": "👌", "❗": "⚡", "❓": "🤔" };
export function toTgReaction(appEmoji: string): string | null {
  return REACTION_MAP[appEmoji] ?? null;
}

export interface SetupItem {
  key: "privacy" | "forum" | "admin" | "pin" | "topics";
  ok: boolean;
}

/** Cek nyata lewat getMe/getChat/getChatMember: privacy mode mati, grup forum, bot admin, hak sematkan & topik. */
export async function checkSetup(bot: TelegramBot, chatId: string): Promise<{ botName: string; chatTitle: string; items: SetupItem[] }> {
  const me = await bot.getMe();
  const chat = await bot.getChat(chatId);
  const member = await bot.getChatMember(chatId, me.id);
  const admin = member.status === "administrator" || member.status === "creator";
  return {
    botName: me.username ? `@${me.username}` : (me.first_name ?? String(me.id)),
    chatTitle: chat.title ?? "",
    items: [
      { key: "privacy", ok: !!me.can_read_all_group_messages },
      { key: "forum", ok: chat.type === "supergroup" && !!chat.is_forum },
      { key: "admin", ok: admin },
      { key: "pin", ok: admin && (member.status === "creator" || !!member.can_pin_messages) },
      { key: "topics", ok: admin && (member.status === "creator" || !!member.can_manage_topics) },
    ],
  };
}

// ------------------------------------------------------------------ adaptor ke bentuk ruang app

export interface TgChatLikeMessage {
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

function accountFromKey(key: string | null): { providerId: string; uuid: string } | null {
  if (!key) return null;
  const i = key.indexOf(":");
  return i > 0 ? { providerId: key.slice(0, i), uuid: key.slice(i + 1) } : null;
}

export function messagesToChat(store: TgStore, threadId: number): TgChatLikeMessage[] {
  return (store.msgs[String(threadId)] ?? []).map((m) => {
    const acc = m.mine ? accountFromKey(m.authorKey) : null;
    return {
      id: `${TG_MSG_PREFIX}${m.id}`,
      // Pesan pengguna app sendiri tampil di kanan; pesan atas nama akun kru tampil sebagai kru itu.
      role: m.mine && !acc ? "user" : "assistant",
      sender: acc,
      senderName: m.fromName,
      content: m.text,
      createdAtMs: m.dateMs,
      status: "done",
      targets: [],
      error: null,
      replyToId: m.replyTo ? `${TG_MSG_PREFIX}${m.replyTo}` : null,
    };
  });
}

export function tgMessageNumber(id: string | null | undefined): number | null {
  if (!id || !id.startsWith(TG_MSG_PREFIX)) return null;
  const n = Number(id.slice(TG_MSG_PREFIX.length));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function tgThreadOf(roomId: string): number | null {
  if (!roomId.startsWith(TG_ROOM_PREFIX)) return null;
  const n = Number(roomId.slice(TG_ROOM_PREFIX.length));
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
