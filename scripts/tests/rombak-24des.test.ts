// Rombak 24 Des 2026 16:40 WIB, koreksi Amaan satu-satu:
// 1 login kayak login asli provider, 2 composer interaktif VN/kirim/+file,
// 3 profil figura tanpa deskripsi sampah, 4 profil ada setup AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loginFirstHtml } from "../../src/sinaps/loginFirst.ts";
import { composerAction } from "../../src/sinaps/composer.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const main = read("../../src/main.ts");
const master = read("../../src/sinaps/master.ts");

test("1 login provider: layar login provider, bukan formulir generik", () => {
  const html = loginFirstHtml({ providerId: "muse", providerName: "Muse", cookieOpen: false, logoHtml: "<img alt=\"Muse\">" });
  assert.match(html, /provider-login/);
  assert.match(html, /data-provider="muse"/);
  assert.match(html, /Login Muse/);
  assert.match(html, /Pakai cookies/);
  assert.doesNotMatch(html, /modal-cookie-import-input/);
  // nama tidak di muka formulir tambah akun; nama opsional di Lanjutan
  const form = main.slice(main.indexOf('modal.kind === "add"'));
  const adv = form.indexOf("modal-advanced");
  assert.ok(form.indexOf("modal-alias-input", adv) > adv, "alias tambah akun di dalam Lanjutan");
  assert.ok(form.indexOf("loginFirstHtml") < adv, "login provider jadi muka");
});

test("2 composer: kosong VN, ngetik kirim, ada tombol tambah file", () => {
  assert.equal(composerAction(""), "vn");
  assert.equal(composerAction("   "), "vn");
  assert.equal(composerAction("halo"), "send");
  assert.equal(composerAction("", true), "send");
  assert.match(master, /master-attach-btn/);
  assert.match(master, /master-vn-btn/);
  assert.match(master, /data-act="master-send"/);
  assert.match(main, /cue-direct-vn-btn/);
  assert.match(main, /group-vn-btn/);
});

test("3 profil figura: avatar+nama saja, deskripsi kehadiran dibuang", () => {
  const profile = main.slice(main.indexOf("function renderMobileCompanionProfile"), main.indexOf("function renderMobileContactsTab"));
  assert.doesNotMatch(profile, /Full stage when you open or idle/);
  assert.doesNotMatch(profile, /cmp-view-desc/);
  assert.doesNotMatch(profile, /Display mode/);
  assert.match(profile, /cmp-figura/);
});

test("4 profil ada setup AI: persona, ingatan, model, pengaturan akun", () => {
  const profile = main.slice(main.indexOf("function renderMobileCompanionProfile"), main.indexOf("function renderMobileContactsTab"));
  assert.match(profile, /Setup AI/);
  assert.match(profile, /data-ai-setup="persona"/);
  assert.match(profile, /data-ai-setup="memory"/);
  assert.match(profile, /data-ai-setup="model"/);
  assert.match(profile, /data-ai-setup-save/);
  assert.match(profile, /data-ai-account-settings/);
  assert.match(main, /sinaps\.aiSetup\./);
});
