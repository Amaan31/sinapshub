// Remake companion discreet (permintaan Amaan 20 Des 2026): struktur chat per AI,
// filter AI Saya, Mode Privasi, dan navigasi bawah lima tab.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  chatStructureFor,
  companionAvatarMode,
  filterCompanions,
  pickPrimaryCompanion,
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

test("companion utama: akun aktif menang, lalu favorit online", () => {
  assert.equal(pickPrimaryCompanion(items, "api:3")?.key, "api:3");
  assert.equal(pickPrimaryCompanion(items, null)?.key, "muse:1");
  assert.equal(pickPrimaryCompanion([], null), undefined);
});

test("navigasi bawah Beranda/AI Saya/Chat/Kantor/Profil dan layar companion terpasang", () => {
  for (const label of ["Home", "My AI", "Chat", "Office", "Profile"]) {
    assert.match(main, new RegExp(`tHtml\\("${label}"\\)`), label);
  }
  assert.match(main, /data-sinaps-open="office"/);
  assert.match(main, /renderMobileHomeTab/);
  assert.match(main, /renderMobileAiTab/);
  assert.match(main, /renderMobileCompanionProfile/);
  assert.match(css, /\.cmp-home-card/);
  assert.match(css, /\.cmp-grid/);
});
