// Uji klien Ruang Sinaps lewat Telegram dengan Bot API tiruan (tanpa jaringan). Jalankan:
// node --experimental-transform-types --test scripts/tests/ruang-telegram.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TelegramBot,
  TelegramError,
  applyUpdates,
  backoffMs,
  checkSetup,
  emptyStore,
  messagesToChat,
  outgoingText,
  pickBot,
  pollOnce,
  redactToken,
  sendOnce,
  toTgReaction,
  validBotToken,
  validChatId,
  TG_GENERAL_THREAD,
} from "../../src/sinaps/ruangTelegram.ts";

// Token tiruan dirakit saat jalan (bukan token asli).
const TOKEN = ["123456789", "AAtestTOKENtestTOKENtestTOKEN_abcde-1"].join(":");
const TOKEN2 = ["987654321", "BBtestTOKENtestTOKENtestTOKEN_vwxyz-2"].join(":");
const CHAT = "-1001234567890";

type Call = { method: string; url: string; headers: Record<string, string>; body: any };

function fakeApi(handler: (apiMethod: string, body: any, token: string) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const http = async (method: string, url: string, headers: Record<string, string>, body?: string) => {
    const parsed = body ? JSON.parse(body) : {};
    calls.push({ method, url, headers, body: parsed });
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/([A-Za-z]+)$/.exec(url);
    assert.ok(m, `URL Bot API resmi: ${url}`);
    assert.equal(method, "POST");
    assert.equal(headers["content-type"], "application/json");
    const r = handler(m[2], parsed, m[1]);
    return { status: r.status, body: JSON.stringify(r.body) };
  };
  return { http, calls };
}

const ok = (result: unknown) => ({ status: 200, body: { ok: true, result } });

test("validasi token bot dan Chat ID grup", () => {
  assert.ok(validBotToken(TOKEN));
  assert.ok(!validBotToken("123:pendek"));
  assert.ok(!validBotToken(`${TOKEN}\n`));
  assert.equal(validChatId(" -1001234567890 "), CHAT);
  assert.equal(validChatId("-12345"), null, "grup biasa (bukan supergroup) tidak punya Topik");
  assert.equal(validChatId("@grupku"), null);
});

test("token tidak bocor di teks galat", () => {
  assert.equal(redactToken(`gagal https://api.telegram.org/bot${TOKEN}/getMe`, TOKEN), "gagal https://api.telegram.org/bot<token>/getMe");
});

test("sendMessage memakai message_thread_id topik; General tanpa thread", async () => {
  const api = fakeApi((m, b) => ok({ message_id: 77, date: 1_700_000_000, chat: { id: Number(CHAT) }, message_thread_id: b.message_thread_id, text: b.text }));
  const bot = new TelegramBot(TOKEN, api.http);
  await bot.sendMessage({ chatId: CHAT, threadId: 5, text: "halo", replyTo: 12 });
  assert.equal(api.calls[0].body.chat_id, CHAT);
  assert.equal(api.calls[0].body.message_thread_id, 5);
  assert.deepEqual(api.calls[0].body.reply_parameters, { message_id: 12, allow_sending_without_reply: true });
  await bot.sendMessage({ chatId: CHAT, threadId: TG_GENERAL_THREAD, text: "umum" });
  assert.ok(!("message_thread_id" in api.calls[1].body));
  assert.ok(!("parse_mode" in api.calls[1].body), "teks polos, tanpa parse_mode");
});

test("kirim ulang dengan clientId sama tidak dobel", async () => {
  let n = 0;
  const api = fakeApi((m, b) => ok({ message_id: 100 + ++n, date: 1_700_000_000, chat: { id: Number(CHAT) }, text: b.text }));
  const bot = new TelegramBot(TOKEN, api.http);
  const store = emptyStore(CHAT);
  const a = await sendOnce(store, bot, { clientId: "c-1", threadId: 5, text: "satu", senderName: null, authorKey: null });
  const b = await sendOnce(store, bot, { clientId: "c-1", threadId: 5, text: "satu", senderName: null, authorKey: null });
  assert.equal(api.calls.length, 1);
  assert.equal(a.id, b.id);
  assert.equal(store.msgs["5"].length, 1);
  assert.equal(store.msgs["5"][0].mine, true, "pesan bot sendiri dicatat lokal (bot tidak menerima pesannya sendiri)");
  const c = await sendOnce(store, bot, { clientId: "c-2", threadId: 5, text: "dari kru", senderName: null, authorKey: "muse:a1", displayName: "Gojo" });
  assert.equal(api.calls[1].body.text, "dari kru", "kru dengan bot sendiri: tanpa nama di teks");
  assert.equal(c.fromName, "Gojo");
  assert.equal(messagesToChat(store, 5)[1].sender?.uuid, "a1");
});

test("bot per kru: pakai bot kru bila ada, selain itu bot utama + nama di teks", () => {
  assert.deepEqual(pickBot("muse:a1", { "muse:a1": TOKEN2 }, TOKEN), { token: TOKEN2, prefixName: false });
  assert.deepEqual(pickBot("muse:b2", { "muse:a1": TOKEN2 }, TOKEN), { token: TOKEN, prefixName: true });
  assert.deepEqual(pickBot(null, {}, TOKEN), { token: TOKEN, prefixName: false });
  assert.equal(outgoingText("Gojo", "siap"), "Gojo: siap");
  assert.equal(outgoingText(null, "x".repeat(5000)).length, 4096);
});

test("getUpdates: offset naik, filter chat, topik, balasan, edit", () => {
  const store = emptyStore(CHAT);
  const updates = [
    { update_id: 10, message: { message_id: 5, message_thread_id: 5, is_topic_message: true, chat: { id: Number(CHAT) }, date: 1_700_000_000, from: { id: 1, is_bot: false, first_name: "Amaan" }, forum_topic_created: { name: "Tim Konten" } } },
    { update_id: 11, message: { message_id: 6, message_thread_id: 5, is_topic_message: true, chat: { id: Number(CHAT) }, date: 1_700_000_010, from: { id: 1, is_bot: false, first_name: "Amaan", username: "amaan" }, text: "halo tim", reply_to_message: { message_id: 5 } } },
    { update_id: 12, message: { message_id: 7, message_thread_id: 5, is_topic_message: true, chat: { id: Number(CHAT) }, date: 1_700_000_020, from: { id: 2, is_bot: false, first_name: "Budi" }, text: "oke", reply_to_message: { message_id: 6 } } },
    { update_id: 13, message: { message_id: 8, chat: { id: -100999 }, date: 1, from: { id: 3, is_bot: false, first_name: "X" }, text: "grup lain" } },
    { update_id: 14, message: { message_id: 9, chat: { id: Number(CHAT) }, date: 1_700_000_030, from: { id: 1, is_bot: false, first_name: "Amaan" }, text: "di General", message_thread_id: 3, reply_to_message: { message_id: 3 } } },
    { update_id: 15, edited_message: { message_id: 6, message_thread_id: 5, is_topic_message: true, chat: { id: Number(CHAT) }, date: 1_700_000_010, from: { id: 1, is_bot: false, first_name: "Amaan" }, text: "halo tim (diedit)" } },
  ];
  const n = applyUpdates(store, updates, CHAT);
  assert.equal(store.offset, 16);
  assert.equal(n, 3);
  assert.deepEqual(store.topics, [{ threadId: 5, name: "Tim Konten" }]);
  assert.equal(store.msgs["5"].length, 2);
  assert.equal(store.msgs["5"][0].replyTo, null, "balasan ke pesan pembuka topik bukan balasan sungguhan");
  assert.equal(store.msgs["5"][0].text, "halo tim (diedit)");
  assert.equal(store.msgs["5"][1].replyTo, 6);
  assert.equal(store.msgs[String(TG_GENERAL_THREAD)].length, 1, "non-topik masuk General");
  // ulang update yang sama → tidak dobel
  applyUpdates(store, updates.slice(1, 3), CHAT);
  assert.equal(store.msgs["5"].length, 2);
  const chat = messagesToChat(store, 5);
  assert.equal(chat[0].id, "tgm:6");
  assert.equal(chat[0].senderName, "Amaan");
  assert.equal(chat[1].replyToId, "tgm:6");
});

test("429: berhenti sampai retry_after habis, tanpa memanggil jaringan", async () => {
  let now = 1_000_000;
  const api = fakeApi(() => ({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } } }));
  const bot = new TelegramBot(TOKEN, api.http, () => now);
  await assert.rejects(bot.getMe(), (e: unknown) => e instanceof TelegramError && e.code === "RATE_LIMITED" && e.retryAfterSec === 30);
  await assert.rejects(bot.getMe(), (e: unknown) => e instanceof TelegramError && e.code === "RATE_LIMITED");
  assert.equal(api.calls.length, 1, "panggilan kedua ditahan lokal");
  now += 31_000;
  await assert.rejects(bot.getMe());
  assert.equal(api.calls.length, 2);
  // Nilai besar dari server dihormati apa adanya (tidak dipotong).
  const big = fakeApi(() => ({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 5000 } } }));
  await assert.rejects(new TelegramBot(TOKEN, big.http).getMe(), (e: unknown) => e instanceof TelegramError && e.retryAfterSec === 5000);
});

test("401/403/409 dipetakan dan token tidak muncul di pesan", async () => {
  for (const [status, code] of [
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [409, "CONFLICT"],
  ] as const) {
    const api = fakeApi(() => ({ status, body: { ok: false, error_code: status, description: `err bot${TOKEN}` } }));
    const bot = new TelegramBot(TOKEN, api.http);
    await assert.rejects(bot.getMe(), (e: unknown) => e instanceof TelegramError && e.code === code && !e.message.includes(TOKEN));
  }
  const api = fakeApi(() => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: not enough rights to manage pinned messages in the chat" } }));
  await assert.rejects(new TelegramBot(TOKEN, api.http).pin(CHAT, 5), (e: unknown) => e instanceof TelegramError && e.code === "NOT_ADMIN");
});

test("galat jaringan dari lapisan HTTP disamarkan tokennya", async () => {
  const http = async (_m: string, url: string) => {
    throw new Error(`Request failed: error sending request for url (${url})`);
  };
  await assert.rejects(new TelegramBot(TOKEN, http).getMe(), (e: unknown) => e instanceof TelegramError && e.code === "NETWORK" && !e.message.includes(TOKEN));
});

test("pollOnce: sukses long-poll, 429 tunggu, 5xx backoff, 401 berhenti", async () => {
  const store = emptyStore(CHAT);
  let mode = "ok";
  let now = 5_000_000;
  const api = fakeApi((m, b) => {
    assert.equal(m, "getUpdates");
    if (mode === "ok") {
      assert.equal(b.offset, store.offset);
      assert.equal(b.timeout, 20);
      assert.deepEqual(b.allowed_updates, ["message", "edited_message"]);
      return ok([{ update_id: 40, message: { message_id: 1, chat: { id: Number(CHAT) }, date: 1, from: { id: 1, is_bot: false, first_name: "A" }, text: "x" } }]);
    }
    if (mode === "429") return { status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } } };
    if (mode === "502") return { status: 502, body: { ok: false, error_code: 502, description: "Bad Gateway" } };
    return { status: 401, body: { ok: false, error_code: 401, description: "Unauthorized" } };
  });
  const bot = new TelegramBot(TOKEN, api.http, () => now);
  let r = await pollOnce(store, bot, { timeoutSec: 20, failures: 0 });
  assert.deepEqual([r.delayMs, r.stop, r.newMessages, store.offset], [0, false, 1, 41]);
  mode = "429";
  r = await pollOnce(store, bot, { timeoutSec: 20, failures: 0 });
  assert.equal(r.delayMs, 7000);
  assert.equal(r.stop, false);
  now += 8000;
  mode = "502";
  r = await pollOnce(store, bot, { timeoutSec: 20, failures: 2 });
  assert.equal(r.delayMs, backoffMs(3));
  assert.equal(r.stop, false);
  mode = "401";
  r = await pollOnce(store, bot, { timeoutSec: 20, failures: 0 });
  assert.equal(r.stop, true);
  assert.equal(r.error?.code, "UNAUTHORIZED");
  assert.ok(backoffMs(20) <= 60_000);
});

test("reaksi dipetakan ke emoji yang diizinkan Telegram; kosong = hapus", async () => {
  assert.equal(toTgReaction("👍"), "👍");
  assert.equal(toTgReaction("✅"), "👌");
  assert.equal(toTgReaction("❗"), "⚡");
  assert.equal(toTgReaction("❓"), "🤔");
  const api = fakeApi(() => ok(true));
  const bot = new TelegramBot(TOKEN, api.http);
  await bot.setReaction(CHAT, 9, "👌");
  assert.deepEqual(api.calls[0].body, { chat_id: CHAT, message_id: 9, reaction: [{ type: "emoji", emoji: "👌" }] });
  await bot.setReaction(CHAT, 9, null);
  assert.deepEqual(api.calls[1].body.reaction, []);
});

test("cek setup: privacy mode, forum, admin, hak sematkan", async () => {
  const api = fakeApi((m) => {
    if (m === "getMe") return ok({ id: 42, is_bot: true, first_name: "Sinaps", username: "sinaps_bot", can_read_all_group_messages: false });
    if (m === "getChat") return ok({ id: Number(CHAT), type: "supergroup", title: "Kantor", is_forum: true });
    if (m === "getChatMember") return ok({ status: "administrator", can_pin_messages: false, can_manage_topics: true, user: { id: 42 } });
    return { status: 404, body: { ok: false, error_code: 404, description: "Not Found" } };
  });
  const res = await checkSetup(new TelegramBot(TOKEN, api.http), CHAT);
  assert.equal(res.botName, "@sinaps_bot");
  assert.deepEqual(
    res.items.map((i) => [i.key, i.ok]),
    [
      ["privacy", false],
      ["forum", true],
      ["admin", true],
      ["pin", false],
      ["topics", true],
    ]
  );
  assert.equal(api.calls[2].body.user_id, 42);
});
