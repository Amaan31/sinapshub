// Remake companion discreet (permintaan Amaan 20 Des 2026): struktur chat per AI,
// filter AI Saya, Mode Privasi, dan navigasi bawah lima tab.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  chatStructureFor,
  companionAvatarMode,
  filterCompanions,
  pickRecentCompanion,
} from "../../src/sinaps/companion.ts";

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../../src/sinaps/sinaps-ui.css", import.meta.url), "utf8");

const items = [
  { key: "muse:1", name: "SAVIRA", role: "Muse", online: true, favorite: true, unread: 2 },
  { key: "chatgpt:2", name: "SISCA", role: "ChatGPT", online: false, favorite: false, unread: 0 },
  { key: "api:3", name: "SINTYA", role: "Hermes API", online: true, favorite: false, unread: 1 },
];

test("Muse punya Obrolan Utama + Side Chat, AI lain riwayat setara", () => {
  assert.equal(chatStructureFor("muse"), "main-side");
  for (const p of ["chatgpt", "gemini", "claude", "api", "cli", "custom-x"]) {
    assert.equal(chatStructureFor(p), "history", p);
  }
});

test("filter AI Saya: cari, favorit, online dari data nyata", () => {
  assert.deepEqual(filterCompanions(items, "", "all").map((i) => i.key), ["muse:1", "chatgpt:2", "api:3"]);
  assert.deepEqual(filterCompanions(items, "", "favorite").map((i) => i.key), ["muse:1"]);
  assert.deepEqual(filterCompanions(items, "", "online").map((i) => i.key), ["muse:1", "api:3"]);
  assert.deepEqual(filterCompanions(items, "hermes", "all").map((i) => i.key), ["api:3"]);
});

test("Mode Privasi mengganti foto jadi inisial, tanpa foto tetap inisial", () => {
  assert.equal(companionAvatarMode("https://x/y.jpg", false), "photo");
  assert.equal(companionAvatarMode("https://x/y.jpg", true), "initial");
  assert.equal(companionAvatarMode(undefined, false), "initial");
});

test("kartu Rumah: AI yang baru dibuka menang, bukan AI utama", () => {
  assert.equal(pickRecentCompanion(items, "chatgpt:2", "api:3")?.key, "chatgpt:2");
  assert.equal(pickRecentCompanion(items, null, "api:3")?.key, "api:3");
  assert.equal(pickRecentCompanion(items, "hilang", null)?.key, "muse:1");
  assert.equal(pickRecentCompanion([], null, null), undefined);
});

test("Gelombang Z: Rumah pilih AI, Obrolan chat, 4 tab, Master kartu AI", () => {
  for (const label of ["Home", "Chats", "Office", "Profile"]) {
    assert.match(main, new RegExp(`tHtml\\("${label}"\\)`), label);
  }
  assert.doesNotMatch(main, /data-mobile-tab="messages"/);
  assert.doesNotMatch(main, /data-sinaps-open="master"/);
  assert.match(main, /Create Master/);
  assert.match(main, /data-cmp-master/);
  assert.match(main, /New group/);
  assert.match(main, /data-cmp-create-master-form/);
  assert.match(main, /Pick members/);
  assert.doesNotMatch(main, /window\.prompt\(t\("Master name"\)/);
  assert.match(main, /data-cmp-create-group-form/);
  assert.doesNotMatch(main, /data-cmp-new-group[^>]*openNewGroup/);
  assert.match(main, /Recently opened/);
  assert.match(main, /sinaps\.companion\.recent/);
  assert.match(main, /renderCompanionGroups/);
  assert.match(main, /data-sinaps-open="office"/);
  assert.match(main, /renderMobileHomeTab/);
  assert.match(main, /renderMobileAiTab/);
  assert.match(main, /renderMobileCompanionProfile/);
  assert.match(css, /\.cmp-home-card/);
  assert.match(css, /\.cmp-grid/);
});

test("polish unslop Gelombang Z: chrome tenang, ikon garis, tanpa pink dating", () => {
  assert.doesNotMatch(css, /#f06ba8/);
  assert.doesNotMatch(main, /♥|♡|◉|◎/);
  assert.match(css, /\.cmp-fav\.on\{color:var\(--primary\)\}/);
  assert.match(css, /\.cmp-scroll\{padding:16px 16px 96px/);
});

test("tombol tambah satu pintu: Buat Master, Grup baru, Tambah AI/akun", () => {
  const menu = main.slice(main.indexOf("function renderMobileQuickMenu"), main.indexOf("// ===== Companion discreet"));
  assert.match(menu, /data-quick-action="create-master"/);
  assert.match(menu, /Create Master/);
  assert.match(menu, /data-quick-action="create-group"/);
  assert.match(menu, /New group/);
  assert.match(menu, /data-quick-add-provider/);
  assert.doesNotMatch(main, /data-cmp-create-master type="button"/);
  assert.doesNotMatch(main, /data-cmp-new-group/);
});
