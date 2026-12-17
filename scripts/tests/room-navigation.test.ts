// Uji navigasi ruang chat: asal Pesan/Kantor, shell chat bersih, back bertahap.
// node --experimental-transform-types --test scripts/tests/room-navigation.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hubBackAction, isRoomChatView } from "../../src/sinaps/roomNavigation.ts";

const hub = readFileSync(new URL("../../src/sinaps/hub.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../../src/sinaps/sinaps.css", import.meta.url), "utf8");

const base = {
  open: true,
  editorOpen: false,
  roomOpen: false,
  roomOrigin: null,
  newGroupOpen: false,
  newGroupOrigin: null,
} as const;

test("back dari ruang asal Pesan kembali ke daftar Pesan, bukan daftar topik Kantor", () => {
  assert.equal(hubBackAction({ ...base, roomOpen: true, roomOrigin: "messages" }), "back-to-messages");
});

test("back dari ruang asal Kantor kembali ke daftar topik Kantor", () => {
  assert.equal(hubBackAction({ ...base, roomOpen: true, roomOrigin: "office" }), "back-to-office-topics");
  assert.equal(hubBackAction({ ...base, roomOpen: true, roomOrigin: null }), "back-to-office-topics");
});

test("back bertahap: panel grup baru asal Pesan pulang ke Pesan, Hub manajemen tertutup, root tidak ditangani", () => {
  assert.equal(
    hubBackAction({ ...base, newGroupOpen: true, newGroupOrigin: "messages" }),
    "close-new-group-to-messages"
  );
  assert.equal(hubBackAction({ ...base, newGroupOpen: true, newGroupOrigin: "office" }), "close-new-group");
  assert.equal(hubBackAction(base), "close-hub");
  assert.equal(hubBackAction({ ...base, open: false, roomOpen: true, roomOrigin: "messages" }), "none");
  assert.equal(hubBackAction({ ...base, editorOpen: true, roomOpen: true, roomOrigin: "messages" }), "close-editor");
});

test("ruang terbuka adalah layar chat, halaman Hub lain tetap manajemen", () => {
  assert.equal(isRoomChatView("office", "rooms", true), true);
  assert.equal(isRoomChatView("office", "rooms", false), false);
  assert.equal(isRoomChatView("office", "tasks", true), false);
  assert.equal(isRoomChatView("security", "rooms", true), false);
});

test("shell chat tidak membawa rel Hub, tab Kantor, banner, atau tombol darurat", () => {
  const render = hub.slice(hub.indexOf("function render()"), hub.indexOf("function renderPage()"));
  assert.match(render, /sx-shell-chat/);
  assert.match(render, /isRoomChatView\(page, officeTab, Boolean\(ruang\.open\)\)/);
  const chatShell = render.slice(render.indexOf("sx-shell-chat"), render.indexOf('<div class="sx-shell">'));
  assert.equal(chatShell.includes("sx-nav"), false);
  assert.equal(chatShell.includes("sx-top"), false);
  assert.equal(chatShell.includes("data-act=\"emergency\""), false);
  assert.equal(chatShell.includes("renderPage()"), false);
  assert.match(css, /\.sx-shell-chat\s*\{/);
});

test("asal navigasi dicatat di semua pintu ruang dan panah header memakai jalur back yang sama", () => {
  assert.match(hub, /openServerRoom\(room, "messages"\)/);
  assert.match(hub, /roomOrigin = "office";\s*\n\s*ruang\.open = btn\.dataset\.gid/);
  assert.match(hub, /newGroupOrigin = "messages";/);
  assert.match(hub, /case "rs-back":\s*\n\s*goBackFromRoom\(\);/);
});

test("back Android menangani Hub lebih dulu sebelum menu/modal/layar utama", () => {
  assert.match(main, /import \{[^}]*handleHubBack[^}]*\} from "\.\/sinaps\/hub";/);
  const handler = main.slice(main.indexOf("__maamHandleAndroidBack"));
  assert.ok(handler.indexOf("if (handleHubBack()) return true;") < handler.indexOf("if (mobileQuickMenuOpen)"));
});
