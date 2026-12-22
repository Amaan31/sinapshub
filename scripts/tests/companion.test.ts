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
const hub = readFileSync(new URL("../../src/sinaps/hub.ts", import.meta.url), "utf8");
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

test("Obrolan: profil hanya bila dipilih, back tidak loop, satu layar aktif", () => {
  const aiTab = main.slice(main.indexOf("function renderMobileAiTab"), main.indexOf("function renderMobileCompanionProfile"));
  assert.doesNotMatch(aiTab, /pickRecentCompanion/, "Obrolan tidak boleh auto-pilih profil saat render");
  assert.doesNotMatch(aiTab, /companionProfileKey\s*=/, "render tidak boleh mengubah state profil");
  assert.match(aiTab, /data-cmp-profile/, "Obrolan menampilkan daftar chat personal");
  assert.match(main, /data-cmp-back[\s\S]{0,200}companionProfileKey = null/);
});

test("motion reel whys.ux: ease-out, stagger 40ms, press scale .97, durasi 200-320ms, origin menu +", () => {
  assert.match(css, /--sx-ease-out:cubic-bezier\(0\.22,1,0\.36,1\)/);
  assert.match(css, /@keyframes sx-rise/);
  assert.match(css, /animation-delay:calc\(var\(--i,0\)\*40ms\)/);
  assert.match(css, /:active\{transform:scale\(\.97\)/);
  assert.match(css, /transform-origin:bottom right/);
  assert.doesNotMatch(css, /transition:[^;]*linear/);
  assert.match(main, /--i:/, "item kartu AI membawa indeks stagger");
});

test("splash Lottie Android resmi Amaan, tanpa splash web dobel", () => {
  const index = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  assert.doesNotMatch(index, /sx-splash|splash\.mp4/, "splash web lama tidak dobel");
  const intro = readFileSync(new URL("../../src-tauri/android-intro/SinapsIntro.kt", import.meta.url), "utf8");
  assert.match(intro, /package id\.amaan\.sinapshub/);
  assert.match(intro, /showSinapsIntro/);
  assert.match(intro, /R\.raw\.sinapshub/);
  // Bug 22 Des: cover di android.R.id.content tertutup WebView Tauri yang
  // ditambah sesudah onCreate, animasi jalan tapi tidak pernah terlihat
  // (flash krem sekejap di POCO F6). Cover wajib di decorView paling atas,
  // dan animasi mulai sesudah cover ter-attach.
  assert.match(intro, /window\.decorView/, "cover di decorView, bukan content");
  assert.doesNotMatch(intro, /android\.R\.id\.content/, "cover tidak di content yang ditumpuk WebView");
  assert.match(intro, /elevation/, "cover elevation tinggi");
  assert.match(intro, /bringToFront\(\)/, "cover dibawa ke depan");
  assert.match(intro, /logo\.post \{ logo\.playAnimation\(\) \}/, "animasi mulai sesudah attach");
  const lottie = JSON.parse(readFileSync(new URL("../../src-tauri/android-intro/sinapshub.json", import.meta.url), "utf8"));
  assert.ok(lottie.v && Array.isArray(lottie.layers), "json Lottie resmi");
  const sync = readFileSync(new URL("../../scripts/sync-android-resources.mjs", import.meta.url), "utf8");
  assert.match(sync, /com\.airbnb\.android:lottie:6\.6\.2/);
  assert.match(sync, /res\/raw|raw.*sinapshub\.json/);
  assert.match(sync, /showSinapsIntro\(\)/);
  assert.match(sync, /savedInstanceState == null/);
  assert.match(sync, /windowSplashScreenBackground/);
  assert.match(sync, /#F6EDDD/i);
});

test("tema interior senada pembuka Lottie: terang krem, gelap navy logo", () => {
  // Koreksi Amaan 22 Des: yang disesuaikan DALAMAN app, intro krem tetap.
  // Palet logo persis dari sinapshub.json: krem #f6eddd, navy #121934,
  // teal #105d59, amber #e69941.
  const light = css.slice(css.indexOf("/* Terang */"), css.indexOf("/* Gelap"));
  assert.match(light, /--wx-mob-bg: #f6eddd;/, "terang: latar krem pembuka");
  assert.match(light, /--wx-mob-text: #121934;/, "terang: teks navy logo");
  assert.match(light, /--wx-mob-accent: #105d59;/, "terang: aksen teal logo");
  const dark = css.slice(css.indexOf("/* Gelap"), css.indexOf("/* variabel tema app"));
  assert.match(dark, /--wx-mob-bg: #0c1226;/, "gelap: latar navy pekat turunan logo");
  assert.match(dark, /--wx-mob-surface: #121934;/, "gelap: permukaan navy logo persis");
  assert.match(dark, /--wx-mob-text: #f6eddd;/, "gelap: teks krem pembuka");
  assert.match(dark, /--wx-mob-accent: #e69941;/, "gelap: aksen amber logo");
  assert.match(dark, /--wx-mob-bubble-user: #105d59;/, "gelap: gelembung keluar teal logo");
  assert.doesNotMatch(css, /#2aabee|#3390ec|#0b141d|#15212e/i, "biru/charcoal Telegram lama tidak tersisa di palet interior");
  assert.match(css, /data-theme="dark"\] \.btn\.primary[^}]*color: #121934;/, "tombol amber gelap teks navy, kontras terbaca");
});

test("banner opsional ringkas", () => {
  assert.doesNotMatch(hub, /to enable this optional feature|Memory server \(optional\): add/, "kalimat lama dibuang");
  assert.match(hub, /Add your own memory server URL to enable this feature \(optional\)/, "banner fitur ini (opsional)");
  const idLocale = readFileSync(new URL("../../src/locales/id.ts", import.meta.url), "utf8");
  assert.match(idLocale, /Tambahkan URL server memorimu sendiri untuk mengaktifkan fitur ini \(opsional\)/, "banner id persis koreksi Amaan");
});

test("menu + 21 Des: panel tidak overflow, Rumah Amaan tersaring, label agent bersih", () => {
  const menu = main.slice(main.indexOf("function renderMobileQuickMenu"), main.indexOf("// ===== Companion discreet"));
  const desktopMenu = main.slice(main.indexOf("function renderDesktopQuickMenu"), main.indexOf("function renderDesktopQuickMenu") + 3000);
  // Bug 2: legacy Rumah Amaan bukan opsi tambah akun di menu + mobile maupun desktop
  assert.match(menu, /rumahProviderIds\(state\)/, "menu + mobile menyaring legacy Rumah Amaan");
  assert.match(desktopMenu, /rumahProviderIds\(state\)/, "menu + desktop menyaring legacy Rumah Amaan");
  // Bug 3 (koreksi Amaan): keterangan harus-install tidak tampil di item menu,
  // label bersih saja; keterangan muncul di dialog konfirmasi sesudah ketuk.
  assert.doesNotMatch(menu, /Install on this device first/, "menu tanpa keterangan install");
  assert.doesNotMatch(menu, /<small>/, "menu tanpa sublabel nempel");
  assert.match(menu, /Add \{0\} agent/);
  assert.match(menu, /Add your own agent/);
  const confirm = main.slice(main.indexOf("[data-quick-agent]"), main.indexOf("[data-quick-agent]") + 900);
  assert.match(confirm, /must be installed on this device first/, "dialog konfirmasi memuat keterangan install");
  const idLocale = readFileSync(new URL("../../src/locales/id.ts", import.meta.url), "utf8");
  assert.match(idLocale, /harus diinstall dulu di perangkat ini/, "konfirmasi id memuat keterangan install");
  // Bug 1: panel dibatasi tinggi aman dari atas layar + scroll internal,
  // dan dibuka dari item teratas (scrollTop direset saat dibuka).
  const panel = css.slice(css.indexOf(".wx-mobile .mobile-quick-menu {", css.indexOf("tombol melayang biru")));
  assert.match(panel, /max-height:\s*min\([^;]*calc\(100dvh -/, "max-height aman dari atas layar");
  assert.match(panel, /overflow-y:\s*auto/, "scroll internal panel");
  assert.match(main, /mobile-quick-menu[\s\S]{0,160}scrollTop = 0/, "menu dibuka dari item teratas");
});

import { SKELETON_DELAY_MS, shouldShowSkeleton, skeletonListHtml } from "../../src/sinaps/skeleton.ts";

test("loading dalaman ala reel @saiful.azizz: cepat tanpa loading, lambat skeleton", () => {
  // Reel kiriman Amaan 22 Des: <1 detik tanpa loading, 1-3 detik susunan
  // ketebak pakai skeleton, isi susah ditebak spinner.
  assert.ok(SKELETON_DELAY_MS >= 300 && SKELETON_DELAY_MS <= 500, "ambang singkat anti-kedip");
  assert.equal(shouldShowSkeleton(0), false, "muat cepat: tidak ada loading");
  assert.equal(shouldShowSkeleton(SKELETON_DELAY_MS - 1), false);
  assert.equal(shouldShowSkeleton(SKELETON_DELAY_MS), true, "lewat ambang: skeleton");
  const html = skeletonListHtml(3);
  assert.equal((html.match(/sx-skeleton-row/g) ?? []).length, 3, "baris skeleton sejumlah diminta");
  assert.match(html, /aria-busy="true"/, "status loading terbaca teknologi bantu");
  assert.match(hub, /skeletonListHtml/, "halaman Hub memakai skeleton saat snapshot belum datang");
  assert.doesNotMatch(hub, /sx-empty">\$\{tHtml\("Loading…"\)\}/, "teks Memuat di layar kosong dibuang");
  assert.match(css, /\.sx-skeleton-row/, "gaya skeleton senada tema di sinaps-ui.css");
  assert.match(css, /prefers-reduced-motion[^}]*\.sx-skeleton/s, "shimmer mati saat reduced motion");
});

test("transisi halus satu bahasa motion (koreksi Amaan 22 Des: peralihan kaku, lalu kurang smooth dikit lagi)", () => {
  // Token motion bersama; halaman 300ms, menu/panel 260ms, easing landai.
  assert.match(css, /--sx-ease-out:cubic-bezier\(0\.22,1,0\.36,1\)/, "token ease-out bersama");
  assert.match(css, /--sx-ease-soft:cubic-bezier\(0\.16,1,0\.3,1\)/, "token easing landai");
  assert.match(css, /--sx-dur-page:300ms/, "durasi halaman 300ms");
  assert.match(css, /--sx-dur-panel:260ms/, "durasi menu/panel 260ms");
  // Pindah tab: isi halaman masuk fade + geser halus, transform/opacity saja.
  assert.match(css, /@keyframes sx-page-in\{from\{opacity:0;transform:translateY\(8px\)\}/, "keyframes masuk halaman");
  assert.match(css, /\.sx-main>\*\{animation:sx-page-in var\(--sx-dur-page\) var\(--sx-ease-soft\) both\}/, "halaman Hub fade+geser landai");
  // Chat layar penuh slide+fade masuk, geser awal lebih kecil.
  assert.match(css, /@keyframes sx-chat-in\{from\{opacity:0;transform:translateX\(18px\)\}/, "keyframes masuk chat");
  assert.match(css, /\.sx-shell-chat\{animation:sx-chat-in 320ms var\(--sx-ease-soft\) both\}/, "chat slide+fade 320ms");
  // Form Buat Master/Grup + panel model scale+fade.
  assert.match(css, /@keyframes sx-panel-in\{from\{opacity:0;transform:scale\(\.96\) translateY\(6px\)\}/, "keyframes panel");
  assert.match(css, /\.cmp-create-master\{[^}]*animation:sx-panel-in var\(--sx-dur-panel\) var\(--sx-ease-soft\) both/, "form master/grup scale+fade");
  assert.match(css, /\.sx-master-model-panel\{[^}]*animation:sx-panel-in var\(--sx-dur-panel\) var\(--sx-ease-soft\) both/, "panel model scale+fade");
  // Menu + desktop dan mobile sama-sama 260ms easing landai, origin tombol.
  assert.match(css, /\.wx-plus-menu\{transform-origin:top right;animation:sx-menu-in var\(--sx-dur-panel\) var\(--sx-ease-soft\) both\}/, "menu desktop sx-menu-in");
  assert.match(css, /\.wx-mobile \.mobile-quick-menu\{transform-origin:bottom right;animation:sx-menu-in 260ms var\(--sx-ease-soft\) both\}/, "menu mobile 260ms landai");
  // Rise kartu lebih lembut, stagger lebih rapat; press lebih hidup.
  assert.match(css, /@keyframes sx-rise\{from\{opacity:0;transform:translateY\(8px\)\}/, "rise kartu 8px");
  assert.match(css, /\.cmp-row,\.cmp-card,\.cmp-home-card,\.cmp-thread\{animation:sx-rise 300ms var\(--sx-ease-out\) both;animation-delay:calc\(var\(--i,0\)\*40ms\)\}/, "rise 300ms stagger 40ms");
  assert.match(css, /transition:transform 260ms var\(--sx-spring\)/, "press balik spring 260ms");
  assert.match(css, /:active\{transform:scale\(\.97\);transition-duration:140ms\}/, "press scale .97 turun 140ms");
  // Skeleton crossfade: isi sesudah skeleton fade masuk lebih panjang.
  assert.match(css, /@keyframes sx-fade-in\{from\{opacity:0\}to\{opacity:1\}\}/, "keyframes fade isi");
  assert.match(css, /\.sx-main \.cmp-row,\.sx-main \.cmp-thread\{animation:sx-fade-in 260ms var\(--sx-ease-out\) both,sx-rise 300ms var\(--sx-ease-out\) both;animation-delay:0ms,calc\(var\(--i,0\)\*40ms\)\}/, "isi crossfade 260ms dari skeleton");
  // Semua mati saat reduced motion.
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{[^}]*\.sx-main>\*[^}]*animation:none/, "reduced motion mematikan transisi baru");
});

test("mode kehadiran per AI, avatar bergerak nyata", async () => {
  const p = await import("../../src/sinaps/presence.ts");
  assert.equal(p.resolvePresenceMode("muse:1", {}), "otomatis");
  assert.equal(p.resolvePresenceMode("muse:1", { "muse:1": "penuh" }), "penuh");
  assert.deepEqual(p.parsePresenceModes('{"a":"penuh","b":"x"}'), { a: "penuh" });
  assert.equal(p.shouldShrinkPresence(0), false);
  assert.equal(p.shouldShrinkPresence(80), true);
  assert.match(main, /sinaps\.presenceMode/);
  assert.match(main, /data-cmp-presence-mode="penuh"/);
  assert.match(main, /data-cmp-presence-mode="ringkas"/);
  assert.match(main, /cmp-presence-stage/);
  assert.match(main, /sinaps-av-img/);
  assert.match(hub, /accountAvatarVideoUrl/);
  assert.match(css, /cmp-presence-shrunk/);
  assert.match(css, /prefers-reduced-motion/);
});

test("kehadiran otomatis: buka/idle panggung, scroll/mengetik header, manual pengunci", async () => {
  const p = await import("../../src/sinaps/presence.ts");
  assert.equal(p.resolvePresenceMode("muse:1", {}), "otomatis");
  assert.deepEqual(p.parsePresenceModes('{"a":"otomatis","b":"penuh","c":"x"}'), { a: "otomatis", b: "penuh" });
  // Baru buka / idle di atas: panggung Penuh.
  assert.equal(p.resolvePresenceState("otomatis", { scrollTop: 0, typing: false, idleMs: 0, prev: "penuh" }), "penuh");
  // Scroll jauh atau mengetik: menyusut header Ringkas.
  assert.equal(p.resolvePresenceState("otomatis", { scrollTop: 200, typing: false, idleMs: 0, prev: "penuh" }), "ringkas");
  assert.equal(p.resolvePresenceState("otomatis", { scrollTop: 0, typing: true, idleMs: 0, prev: "penuh" }), "ringkas");
  // Anti kedip: di zona tengah keadaan sebelumnya dipertahankan.
  assert.equal(p.resolvePresenceState("otomatis", { scrollTop: 30, typing: false, idleMs: 100, prev: "ringkas" }), "ringkas");
  assert.equal(p.resolvePresenceState("otomatis", { scrollTop: 30, typing: false, idleMs: 100, prev: "penuh" }), "penuh");
  // Idle cukup lama dan tidak mengetik: panggung kembali.
  assert.equal(p.resolvePresenceState("otomatis", { scrollTop: 200, typing: false, idleMs: 5000, prev: "ringkas" }), "penuh");
  // Manual pengunci menang atas otomatis.
  assert.equal(p.resolvePresenceState("penuh", { scrollTop: 200, typing: true, idleMs: 0, prev: "ringkas" }), "penuh");
  assert.equal(p.resolvePresenceState("ringkas", { scrollTop: 0, typing: false, idleMs: 9999, prev: "penuh" }), "ringkas");
  assert.match(main, /data-cmp-presence-mode="otomatis"/);
  assert.match(main, /resolvePresenceState/);
  assert.match(css, /cmp-presence-auto/);
});
