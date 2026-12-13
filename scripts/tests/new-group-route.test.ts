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
  assert.match(roomCreate, /await openServerRoom\(room\)/);
  assert.match(roomCreate, /Group created on this device only \(the server is not signed in\)\./);
});
