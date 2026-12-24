// Perbaikan tampilan 24 Des 2026 (Amaan marah: formulir tambah akun numpuk
// teknis, Master mengecil di kartu, kehadiran jangan pakai pilihan).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolvePresenceState } from "../../src/sinaps/presence.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const main = read("../../src/main.ts");
const master = read("../../src/sinaps/master.ts");
const hub = read("../../src/sinaps/hub.ts");
const css = read("../../src/sinaps/sinaps-ui.css");
const driver = read("../../src-tauri/src/sinaps_muse_api_driver.rs");
const lib = read("../../src-tauri/src/lib.rs");

test("formulir tambah akun: nama + login di muka, proxy/zona waktu di Lanjutan tertutup", () => {
  const form = main.slice(main.indexOf('modal.kind === "add"'));
  const loginAt = form.indexOf("loginFirstHtml");
  const advAt = form.indexOf("modal-advanced");
  assert.ok(loginAt > 0 && advAt > loginAt, "login sebelum Lanjutan");
  assert.match(form, /<details class="modal-advanced">/);
  assert.doesNotMatch(form, /<details class="modal-advanced" open/);
  const adv = form.slice(advAt);
  assert.ok(adv.indexOf("modal-proxy-input") > 0, "proxy di dalam Lanjutan");
  assert.ok(adv.indexOf("modal-timezone-input") > 0, "zona waktu di dalam Lanjutan");
  assert.match(form, /Lanjutan/);
});

test("Master full-bleed, bukan kartu sempit sx-card", () => {
  assert.doesNotMatch(master, /sx-card sx-master/);
  assert.match(master, /sx-master-full/);
  assert.match(css, /\.sx-master-full\{[^}]*margin:0 -16px/);
});

test("kehadiran otomatis tanpa pilihan manual di UI", () => {
  assert.doesNotMatch(main, /data-cmp-presence-mode/);
  assert.match(main, /data-presence-mode="otomatis"/);
  // perilaku otomatis tetap: buka/idle penuh, scroll/mengetik ringkas
  assert.equal(resolvePresenceState("otomatis", { scrollTop: 0, typing: false, idleMs: 0, prev: "ringkas" }), "penuh");
  assert.equal(resolvePresenceState("otomatis", { scrollTop: 100, typing: false, idleMs: 0, prev: "penuh" }), "ringkas");
  assert.equal(resolvePresenceState("otomatis", { scrollTop: 0, typing: true, idleMs: 0, prev: "penuh" }), "ringkas");
});

test("avatar figura: panggung profil berbingkai figura, ekosistem asli di tengah", () => {
  assert.match(main, /cmp-figura/);
  assert.match(css, /\.cmp-figura/);
});

test("Master per kartu: frontend kirim masterId, Rust state per id", () => {
  assert.match(master, /setMasterId/);
  assert.match(master, /masterId: currentMasterId/);
  assert.match(main, /loadMasterChat\(master\.id\)|loadMasterChat\(card\.id\)|loadMasterChat\(selectedMasterId/);
  assert.match(driver, /HashMap<String, MasterState>/);
  assert.match(driver, /legacy/);
  assert.match(lib, /master_id: Option<String>/);
});

test("pesan kedua: busy dilepas sebelum snapshot akhir, gagal simpan dilaporkan", () => {
  assert.match(driver, /drop\(reset\)/);
  assert.match(driver, /fn save_master\([^)]*\) -> Result<\(\), String>/);
  assert.match(driver, /save_master\(&store\)\?/);
});
