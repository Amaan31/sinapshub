// Uji jalur tunggal buat grup (Gelombang N lanjutan): tombol "+ Grup chat baru" di layar
// Pesan harus membuka panel "Grup baru" Ruang Sinaps (ruang server bila server masuk,
// grup lokal jujur bila belum), bukan modal grup lokal lama. Jalankan:
// node --experimental-transform-types --test scripts/tests/new-group-route.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const hub = readFileSync(new URL("../../src/sinaps/hub.ts", import.meta.url), "utf8");

test("semua pintu buat grup di Pesan menuju panel Grup baru Ruang Sinaps", () => {
  assert.equal(main.includes("openCreateGroupModal"), false);
  // menu cepat HP + menu cepat desktop + tombol #create-group-btn/#stage-create-group-btn
  assert.equal(main.match(/openNewGroup\(\);/g)?.length, 3);
  assert.match(main, /import \{[^}]*openNewGroup[^}]*\} from "\.\/sinaps\/hub";/);
});

test("openNewGroup membuka panel Grup baru di tab Ruang Sinaps", () => {
  const body = hub.slice(hub.indexOf("export function openNewGroup"));
  assert.match(body, /officeTab = "rooms";/);
  assert.match(body, /ruang\.showNewGroup = true;/);
  assert.match(body, /openHub\("office"\);/);
});

test("jalur room-create tetap: server bila masuk, lokal jujur bila belum, langsung dibuka", () => {
  const roomCreate = hub.slice(hub.indexOf('case "room-create"'), hub.indexOf('case "rs-open"'));
  assert.match(roomCreate, /if \(c\?\.signedIn\)/);
  assert.match(roomCreate, /await c\.createRoom\(name\)/);
  assert.match(roomCreate, /await c\.addOwnMember\(/);
  assert.match(roomCreate, /await openServerRoom\(room, newGroupOrigin \?\? "office"\)/);
  assert.match(roomCreate, /Group created on this device only \(the server is not signed in\)\./);
});

// Gelombang P (bug tes Amaan 14 Des 04:25): nama saja cukup, satu tombol,
// masuk server otomatis sesudah brankas dibuka.
const ruang = readFileSync(new URL("../../src/sinaps/ruangSinaps.ts", import.meta.url), "utf8");

test("galat buat grup tampil di panel, bukan flash", () => {
  assert.match(hub, /role="alert">\$\{escapeHtml\(roomCreateError\)\}/);
});

test("tombol Grup baru hanya satu (header), tanpa details duplikat", () => {
  assert.equal(ruang.match(/data-act="rs-new-group"/g)?.length, 1);
  assert.equal(ruang.includes('<details class="rs-new"'), false);
  assert.match(ruang, /st\.showNewGroup \? `<section class="rs-new">/);
});

test("masuk server otomatis: sesudah buka brankas, saat tab ruang dibuka, sebelum buat grup", () => {
  assert.match(hub, /async function srvAutoSignIn/);
  assert.match(hub, /await c\.signInAnonymous\(\);/);
  const unlock = hub.slice(hub.indexOf('case "vault-unlock"'), hub.indexOf('case "vault-lock"'));
  assert.match(unlock, /if \(unlocked\) await srvAutoSignIn\(true\);/);
  const rooms = hub.slice(hub.indexOf("function officeRooms()"), hub.indexOf("/** Setelah render"));
  assert.match(rooms, /void srvAutoSignIn\(\);/);
  const roomCreate = hub.slice(hub.indexOf('case "room-create"'), hub.indexOf('case "rs-open"'));
  assert.match(roomCreate, /await srvAutoSignIn\(true\);/);
  assert.match(hub, /data-page="security">\$\{tHtml\("Open Security to unlock the vault"\)\}/);
});

test("koreksi Amaan: grup tetap wajib anggota, penolakan jelas di panel", () => {
  const roomCreate = hub.slice(hub.indexOf('case "room-create"'), hub.indexOf('case "rs-open"'));
  assert.match(roomCreate, /if \(!name \|\| members\.length === 0\)/);
  assert.match(roomCreate, /add an account in Contacts first/);
});

test("tambah perangkat: nama saja ditolak dengan pesan di form; relay/ADB saja boleh", () => {
  const devAdd = hub.slice(hub.indexOf('case "dev-add"'), hub.indexOf('case "dev-adb"'));
  assert.equal(devAdd.includes("if (!address) return;"), false);
  assert.match(devAdd, /if \(!address && !adb && !relay && !ssh\)/);
  assert.match(devAdd, /devAddError = t\("Not saved yet:/);
  assert.match(hub, /role="alert">\$\{escapeHtml\(devAddError\)\}/);
  assert.match(hub, /Relay or ADB alone is enough; the HTTP address is not required then\./);
});

test("ruang server tampil di daftar Pesan utama dan ketuk membuka topiknya", () => {
  const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  // Desktop + mobile sama-sama memasukkan baris ruang server ke daftar grup.
  assert.equal(main.match(/serverRoomRows\(\(\) => render\(\)\)/g)?.length, 2);
  assert.match(main, /data-open-server-room-id/);
  assert.match(main, /openServerRoomById\(roomId\)/);
  // Satu sumber data dengan tab Ruang Sinaps; belum masuk = kosong.
  assert.match(hub, /export function serverRoomRows/);
  assert.match(hub, /if \(!c\?\.signedIn\) return \[\];/);
  assert.match(hub, /buildServerRoomRows\(\s*srv\.rooms,\s*srv\.latest,\s*srv\.msgs,\s*srv\.members,/);
  assert.match(hub, /export function openServerRoomById/);
});

test("ketuk baris ruang server dari Pesan membuka overlay Hub (bukan hanya render)", () => {
  // render() berhenti bila Hub tertutup, jadi openServerRoom wajib membuka overlay.
  const body = hub.slice(hub.indexOf("async function openServerRoom"), hub.indexOf("function serverTopics"));
  assert.match(body, /openHub\("office"\)|open = true;/);
});

test("chip filter aktif Pesan tidak hilang: teks biru aksen di atas latar transparan", () => {
  const ui = readFileSync(new URL("../../src/sinaps/sinaps-ui.css", import.meta.url), "utf8");
  // Aturan skin futuristis lama memaksa teks #03121a; override harus lebih spesifik.
  assert.match(ui, /:root\[data-skin="future"\] \.wx-chat-filter-bar\.is-mobile \.wx-chat-filter-pill\.active \{\s*color: var\(--wx-mob-accent\);/);
});
