// Uji klien Ruang Sinaps dengan server palsu (tanpa jaringan). Jalankan:
// node --experimental-transform-types --test scripts/tests/ruang-server.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { RuangServerClient, RuangServerError, mergeMessages, sha256Hex, slugify, supabaseBase, type RuangSession } from "../../src/sinaps/ruangServer.ts";

const BASE = "https://abcdefghijk.supabase.co";
const KEY = ["sb", "publishable", "test"].join("_"); // dirakit saat jalan, bukan kunci asli

function fakeServer(opts: { anonDisabled?: boolean } = {}) {
  let tokenN = 0;
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }> = [];
  const msgs: any[] = [];
  const clientIds = new Set<string>();
  let validToken = "";
  const http = async (method: string, url: string, headers: Record<string, string>, body?: string) => {
    calls.push({ method, url, headers, body });
    assert.equal(headers.apikey, KEY);
    const u = new URL(url);
    const issue = () => {
      tokenN++;
      validToken = `at${tokenN}`;
      return { status: 200, body: JSON.stringify({ access_token: validToken, refresh_token: `rt${tokenN}`, expires_in: 3600, user: { id: "u-1" } }) };
    };
    if (u.pathname === "/auth/v1/signup") {
      if (opts.anonDisabled) return { status: 422, body: JSON.stringify({ code: 422, error_code: "anonymous_provider_disabled", msg: "Anonymous sign-ins are disabled" }) };
      return issue();
    }
    if (u.pathname === "/auth/v1/token") {
      const b = JSON.parse(body ?? "{}");
      if (b.refresh_token !== `rt${tokenN}`) return { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
      return issue();
    }
    if (headers.authorization !== `Bearer ${validToken}`) return { status: 401, body: JSON.stringify({ message: "JWT expired" }) };
    if (u.pathname === "/rest/v1/rooms" && method === "POST") {
      const b = JSON.parse(body!);
      assert.match(b.slug, /^[a-z0-9][a-z0-9-]{0,47}$/);
      return { status: 201, body: JSON.stringify([{ id: "r-1", slug: b.slug, name: b.name, kind: b.kind, _hash: b.join_code_hash }]) };
    }
    if (u.pathname === "/rest/v1/messages" && method === "POST") {
      const b = JSON.parse(body!);
      if (clientIds.has(b.client_id)) return { status: 409, body: JSON.stringify({ code: "23505", message: "duplicate key" }) };
      clientIds.add(b.client_id);
      const row = { id: msgs.length + 1, created_at: new Date().toISOString(), deleted_at: null, ...b };
      msgs.push(row);
      return { status: 201, body: JSON.stringify([row]) };
    }
    if (u.pathname === "/rest/v1/messages" && method === "GET") {
      const after = Number((u.searchParams.get("id") ?? "gt.0").slice(3));
      const limit = Number(u.searchParams.get("limit"));
      assert.equal(u.searchParams.get("order"), "id.asc");
      assert.ok(!u.searchParams.has("offset"), "tanpa OFFSET");
      return { status: 200, body: JSON.stringify(msgs.filter((m) => m.id > after).slice(0, limit)) };
    }
    if (u.pathname === "/rest/v1/rpc/join_room") return { status: 200, body: "true" };
    return { status: 404, body: "{}" };
  };
  return { http, calls, msgs, expire: () => (validToken = "expired") };
}

test("alamat & slug", () => {
  assert.equal(supabaseBase("https://TubX.supabase.co/"), "https://tubx.supabase.co");
  assert.equal(supabaseBase("http://x.supabase.co"), null);
  assert.equal(supabaseBase("https://evil.com/x.supabase.co"), null);
  assert.equal(slugify("Tim Konten & Sosmed!"), "tim-konten-sosmed");
  assert.equal(slugify("!!!"), "ruang");
  assert.ok(slugify("a".repeat(100)).length <= 48);
});

test("sha256 sama dengan rumus SQL", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("belum masuk → galat jelas, tanpa panggilan REST", async () => {
  const s = fakeServer();
  const c = new RuangServerClient(BASE, KEY, s.http, null, () => {});
  await assert.rejects(c.listRooms(), (e: any) => e instanceof RuangServerError && e.code === "NOT_SIGNED_IN");
  assert.equal(s.calls.length, 0);
});

test("anonymous sign-in mati → ANON_DISABLED", async () => {
  const s = fakeServer({ anonDisabled: true });
  const c = new RuangServerClient(BASE, KEY, s.http, null, () => {});
  await assert.rejects(c.signInAnonymous(), (e: any) => e.code === "ANON_DISABLED");
});

test("masuk, buat ruang, kirim idempoten, ambil keyset, token disegarkan", async () => {
  const s = fakeServer();
  const saved: Array<RuangSession | null> = [];
  const c = new RuangServerClient(BASE, KEY, s.http, null, (x) => saved.push(x));
  await c.signInAnonymous();
  assert.equal(c.userKey, "user:u-1");
  const room = await c.createRoom("Tim Konten", "kode-rahasia");
  assert.equal(room.slug, "tim-konten");
  assert.equal((room as any)._hash, await sha256Hex("kode-rahasia"), "yang dikirim hanya hash kode");
  const sent = await c.sendMessage({ roomId: room.id, body: "halo", clientId: "c1" });
  assert.equal(sent?.id, 1);
  assert.equal(await c.sendMessage({ roomId: room.id, body: "halo", clientId: "c1" }), null, "kirim ulang tidak dobel");
  assert.equal(s.msgs.length, 1);
  for (let i = 2; i <= 150; i++) await c.sendMessage({ roomId: room.id, body: `m${i}`, clientId: `c${i}`, replyTo: 1 });
  const p1 = await c.fetchMessages(room.id, 0);
  assert.equal(p1.length, 100);
  const p2 = await c.fetchMessages(room.id, p1[p1.length - 1].id);
  assert.equal(p2.length, 50);
  assert.equal(mergeMessages(p1, p2).length, 150);
  assert.equal(mergeMessages(p1, p1).length, 100);
  // token kedaluwarsa di server → disegarkan sekali dan permintaan diulang.
  s.expire();
  const again = await c.fetchMessages(room.id, 149);
  assert.equal(again.length, 1);
  assert.ok(saved.length >= 2 && saved.every((x) => x !== null));
  await assert.rejects(c.sendMessage({ roomId: room.id, body: "   ", clientId: "z" }), (e: any) => e.code === "EMPTY");
});

test("refresh token ditolak → sesi dibuang", async () => {
  const s = fakeServer();
  const saved: Array<RuangSession | null> = [];
  const c = new RuangServerClient(BASE, KEY, s.http, { userId: "u-1", accessToken: "old", refreshToken: "bad", expiresAt: 0 }, (x) => saved.push(x));
  await assert.rejects(c.listRooms());
  assert.equal(c.signedIn, false);
  assert.deepEqual(saved, [null]);
});

import { memberKeyToAccount, serverMessageNumber, serverMessageToChat } from "../../src/sinaps/ruangServer.ts";
test("adaptor pesan server", () => {
  assert.deepEqual(memberKeyToAccount("muse:abc"), { providerId: "muse", uuid: "abc" });
  assert.equal(memberKeyToAccount("user:u-1"), null);
  const names = new Map([["muse:abc", "VERA"]]);
  const m = { id: 7, room_id: "r", author_key: "muse:abc", body: "hai", reply_to: 3, mentions: [], client_id: null, created_at: "2026-12-11T12:00:00Z", deleted_at: null };
  const c = serverMessageToChat(m, "user:u-1", names);
  assert.equal(c.id, "srv:7");
  assert.equal(c.role, "assistant");
  assert.equal(c.senderName, "VERA");
  assert.equal(c.replyToId, "srv:3");
  assert.equal(serverMessageToChat({ ...m, author_key: "user:u-1" }, "user:u-1", names).role, "user");
  assert.equal(serverMessageNumber("srv:3"), 3);
  assert.equal(serverMessageNumber("abc"), null);
  assert.equal(serverMessageNumber("srv:-1"), null);
});

import { topicMetaFromServer } from "../../src/sinaps/ruangServer.ts";
test("topik server: metadata & PATCH", async () => {
  assert.deepEqual(topicMetaFromServer({ id: "r", slug: "s", name: "n", kind: "division", icon: "!", topic_order: 1, closed_at: "2026-12-11T00:00:00Z", pinned_message_id: 4 }), { icon: "!", pinned: true, closed: true, pinnedMsgId: "srv:4" });
  assert.deepEqual(topicMetaFromServer({ id: "r", slug: "s", name: "n", kind: "division" }), { icon: undefined, pinned: false, closed: false, pinnedMsgId: undefined });
  const seen: any[] = [];
  const http = async (method: string, url: string, headers: Record<string, string>, body?: string) => {
    seen.push({ method, url, body });
    if (method === "PATCH") return { status: 200, body: JSON.stringify(JSON.parse(body!).icon === "x" ? [] : [{ id: "r" }]) };
    return { status: 404, body: "{}" };
  };
  const c = new RuangServerClient(BASE, KEY, http, { userId: "u", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600e3 }, () => {});
  assert.equal(await c.updateTopic("r", { icon: "!!!!!!!!!!!!", topic_order: 5000, closed_at: null }), true);
  const b = JSON.parse(seen[0].body);
  assert.equal(b.icon.length, 8);
  assert.equal(b.topic_order, 1000);
  assert.equal(b.closed_at, null);
  assert.ok(!("pinned_message_id" in b));
  assert.equal(await c.updateTopic("r", { icon: "x" }), false, "bukan owner → 0 baris");
});

import { buildServerRoomRows, latestByRoom } from "../../src/sinaps/ruangServer.ts";
test("daftar Pesan utama: baris ruang server (cuplikan + belum dibaca)", async () => {
  const roomA = "11111111-1111-1111-1111-111111111111";
  const roomB = "22222222-2222-2222-2222-222222222222";
  const msg = (id: number, room_id: string, author_key: string, body: string, at: string) =>
    ({ id, room_id, author_key, body, reply_to: null, mentions: [], client_id: null, created_at: at, deleted_at: null });
  // latestByRoom: daftar urut id menurun, yang pertama per ruang yang menang.
  const latest = latestByRoom([
    msg(9, roomA, "muse:x", "terbaru A", "2026-12-15T01:00:00Z"),
    msg(8, roomB, "user:u-1", "punyaku B", "2026-12-15T00:30:00Z"),
    msg(7, roomA, "muse:x", "lama A", "2026-12-15T00:00:00Z"),
  ] as any);
  assert.equal(latest[roomA].body, "terbaru A");
  assert.equal(latest[roomB].body, "punyaku B");

  const rooms = [
    { id: roomA, slug: "tesszz", name: "tesszz", kind: "group", icon: "" },
    { id: roomB, slug: "b", name: "Ruang B", kind: "group" },
    { id: "33333333-3333-3333-3333-333333333333", slug: "c", name: "Ruang C", kind: "group" },
  ] as any;
  const members = { [roomA]: [{ room_id: roomA, member_key: "muse:x", display_name: "VERA", kind: "agent", platform: "", role: "member" }] } as any;
  const loaded = { [roomA]: [msg(7, roomA, "muse:x", "lama A", "2026-12-15T00:00:00Z"), msg(9, roomA, "muse:x", "terbaru A", "2026-12-15T01:00:00Z")] } as any;
  const rows = buildServerRoomRows(rooms, latest, loaded, members, "user:u-1", () => Date.parse("2026-12-15T00:15:00Z"));
  assert.equal(rows[0].name, "tesszz");
  assert.equal(rows[0].preview, "terbaru A");
  assert.equal(rows[0].previewSender, "VERA");
  assert.equal(rows[0].previewMine, false);
  assert.equal(rows[0].unread, 1, "hanya pesan sesudah lastReadAt");
  assert.equal(rows[1].previewMine, true);
  assert.equal(rows[1].unread, 0, "pesan sendiri tidak dihitung; riwayat belum dimuat = 0");
  assert.equal(rows[2].preview, "", "tanpa data cuplikan kosong (tampilan memakai teks cadangan)");
  assert.equal(rows[2].lastAtMs, 0);

  // fetchLatestMessages: satu query in.(...) urut id.desc, id bukan uuid dibuang.
  const seen: string[] = [];
  const http = async (_m: string, url: string) => {
    seen.push(url);
    return { status: 200, body: JSON.stringify([msg(9, roomA, "muse:x", "terbaru A", "2026-12-15T01:00:00Z")]) };
  };
  const c = new RuangServerClient(BASE, KEY, http as any, { userId: "u", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600e3 }, () => {});
  const got = await c.fetchLatestMessages([roomA, "bukan-uuid;drop"]);
  assert.equal(got[roomA].body, "terbaru A");
  assert.equal(seen.length, 1);
  assert.match(seen[0], /order=id\.desc/);
  assert.ok(seen[0].includes(`room_id=in.(${roomA})`), "hanya uuid sah yang masuk query");
  assert.deepEqual(await c.fetchLatestMessages([]), {});
  assert.equal(seen.length, 1, "tanpa ruang = tanpa query");
});
