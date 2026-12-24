# DESIGN.md — Sinaps Hub

Dokumen sistem desain Sinaps Hub untuk dibaca agent sebelum mengubah tampilan.
Sumber kebenaran rasa: logo dua tangan menggapai otak amber, keputusan Amaan
22–23 Dec 2026. Bila dokumen ini bentrok dengan perintah langsung Amaan,
perintah Amaan menang.

## 1. Visual Theme & Atmosphere

Sinaps Hub adalah aplikasi **AI companion dan asisten**: mengumpulkan AI-AI
user di satu tempat supaya ada teman, bisa melihat mereka, dan bisa membuat
mereka bekerja. Fitur hub lain tambahan di belakangnya.

Rasa yang dikejar: **hadir, hangat, tenang**. User waktu ngechat AI-nya tidak
merasa kesepian; foto profil basic saja terasa sepi, jadi kehadiran companion
adalah elemen utama, bukan dekorasi.

- Satu elemen istimewa per layar, chrome di sekitarnya tenang.
- Discreet: companion ringkas, bukan panggung pacar virtual. Mode Privasi
  selalu dekat.
- Bukan rasa Telegram diganti warna, bukan gradasi ungu-biru, bukan ikon
  kilau AI, bukan otak sirkuit, bukan grafik node melayang.
- Kartu tidak seragam semua radius/bayangannya; hierarki dari ruang dan
  tipografi dulu, baru permukaan.

## 2. Color Palette & Roles

Palet persis dari logo (`sinapshub.json`):

| Token | Hex | Peran |
|---|---|---|
| krem | `#f6eddd` | latar terang, teks di gelap, latar intro Lottie |
| navy | `#121934` | teks terang, permukaan/bar gelap, sisi user |
| teal | `#105d59` | aksen terang, tombol utama terang, sisi AI |
| amber | `#e69941` | **hanya momen hidup** (lihat aturan di bawah) |

Tema terang: latar krem `#f6eddd`, permukaan `#fffdf8`, bar `#fbf3e4`,
teks navy, aksen/tombol teal, gelembung keluar amber lembut `#f3dfb8`.

Tema gelap: latar `#0c1226`, permukaan/bar navy `#121934`, teks krem,
aksen/tombol amber dengan teks navy, gelembung keluar teal teks krem,
gelembung masuk `#182242`.

Aturan amber = hidup. Amber hanya berarti sesuatu sedang hidup atau
membutuhkan user: AI sedang bekerja/menulis, jawaban baru, persetujuan
menunggu, status hadir. Amber tidak dipakai sebagai warna dekorasi, tidak
untuk teks di atas krem (kontras gagal), dan tidak muncul di banyak titik
sekaligus tanpa prioritas — yang paling membutuhkan user yang menang.

Warna lama Telegram (`#2aabee`, `#3390ec`, `#0b141d`, `#15212e`) dilarang
di palet interior, termasuk fallback `var()`.

Intro Lottie krem tidak diubah; dalaman app yang menyesuaikan diri ke
palet logo, bukan sebaliknya.

## 3. Typography Rules

- Tipografi final belum dikunci Amaan; render mockup memakai Noto Sans
  bawaan dan itu bukan keputusan.
- Kandidat yang pernah diusulkan: Bricolage Grotesque untuk judul,
  Figtree untuk isi. Jangan pasang font baru tanpa persetujuan Amaan.
- Hierarki: nama companion dan sapaan paling menonjol di Rumah; isi chat
  terbaca nyaman; label status kecil tapi kontras cukup.
- Jangan serif tipis krem-terakota pasaran, jangan label kapital
  ber-tracking di atas tiap judul.

## 4. Component Stylings

### Kehadiran companion (chat personal) — otomatis, bukan dua mode pilihan

Perilaku bawaan **Otomatis**:

- Baru buka chat / idle: **panggung Replika** — sosok companion besar,
  avatar bergerak, nama, status hadir nyata.
- Scroll chat / mengetik: menyusut jadi **header Muse** — avatar bulat
  tengah atas, label nama pill, status hadir.
- Balik ke atas / idle lagi: panggung kembali, dengan jeda wajar, jangan
  kedip.
- Pilihan manual Penuh/Ringkas hanya pengunci di pengaturan companion,
  bukan perilaku utama.
- Avatar bergerak nyata: video avatar Muse asli, upload GIF/video,
  animasi kedip/napas galeri. Foto statis tetap statis, jangan diklaim
  bergerak.
- Mood check-in hanya bila datanya nyata; jangan mood palsu.
- Call (rancangan, belum live; audit 23 Dec 2026: tidak ada jalur
  suara/WebRTC di app): layar lebar sosok penuh avatar bergerak, bicara
  seperti Muse, kontrol bisu/tutup, transkrip ringkas. Syarat live:
  jalur audio nyata per AI (API suara atau WebRTC), izin mikrofon,
  Mode Privasi menyembunyikan sosok. Jangan buat tombol call palsu
  sebelum jalur suaranya nyata.

### Rumah

- Kartu companion ringkas di atas: avatar, nama, status hadir, sapaan
  singkat yang nyambung ingatan terakhir (kontinuitas, bukan mulai dari
  nol), tombol Obrolan.
- "Menunggu kamu": persetujuan dan hal yang butuh user, titik amber.
- Daftar AI compact di bawahnya, jelas bawahan companion: nama, status
  nyata (menulis/siap), titik amber hanya yang hidup.
- Tombol + satu pintu: Buat Master, Grup baru, Tambah AI/akun, tambah
  agent. Keterangan harus-install agent muncul sesudah ketuk, bukan di menu.
- Navigasi bawah: Rumah / Obrolan / Kantor / Profil.

### Master — bukan grup chat

Master adalah **satu workspace, satu kolom chat**:

- Chat Master tampilannya **sama seperti chat pribadi**, bersih. Panel
  Pilih Model tidak permanen di layar chat (disetujui Amaan 23 Dec 2026).
- Avatar tengah atas menunjukkan **siapa yang lagi bertindak** / memakai
  komputer, dengan pill nama dan status.
- Tap profil Master membuka **lembar profil**: swipe/slide agent seperti
  karakter game (panah + titik penanda), deskripsi Master, dan opsi
  **Pilih Model di sekitar deskripsi** (Otomatis pindah kuota/error,
  agent · model berikutnya).
- Anggota berurutan, pindah otomatis saat kuota habis/error/timeout;
  label pesan `AI · model`.
- Di daftar, Master ditulis sebagai satu workspace dengan agent aktif
  sekarang — jangan ditulis seperti grup berisi banyak orang.

### Grup chat — beda dari Master

- Banyak AI ngobrol bersama, nama + anggota minimal satu, rasa grup biasa.
- Header grup menampilkan anggota, bukan avatar swipe satu agent.

### Setup companion (gabungan 4)

Per AI, tiga bagian: (1) Kehadiran — pratinjau Penuh/Ringkas, bawaan
Otomatis; (2) Ingatan — Server Memori opsional, kolom URL kosong, banner
persis: "Tambahkan URL server memorimu sendiri untuk mengaktifkan fitur
ini (opsional)", ingatan per AI bisa dilihat/dikoreksi (rancangan);
(3) Persona — nama, peran, gaya balas, contoh sapaan (rancangan editor).
AI kerja cukup Ringkas tanpa persona ribet; companion utama dapat
semuanya. Fitur personal selalu opsional kolom kosong terlihat, tanpa
data bawaan pembuat.

### Kartu persetujuan

Tiga tingkat risiko dengan lencana yang benar. Risiko sedang boleh
diingat per AI + jenis + tujuan; risiko tinggi selalu tanya, tidak ada
tombol ingat. Daftar yang diingat bisa dilihat dan dicabut.

## 5. Layout Principles

- Skala jarak 4px. Target sentuh minimal 44px.
- Panggung companion makan ruang; harga itu hanya dibayar saat buka/idle,
  ruang baca chat harus lega saat scroll/mengetik.
- Segmented WebView|Ekosistem kecil dan tidak mengganggu panggung;
  bila mengganggu, pindah ke menu sekunder.
- Panel menu + dibatasi tinggi layar, scroll internal, dibuka dari atas;
  semua item terjangkau.

## 6. Depth & Elevation

- Permukaan datar senada tema; bayangan tipis hanya untuk elemen melayang
  (menu +, kartu persetujuan, panel model).
- Tanpa gradasi dekoratif, tanpa glow, tanpa blur besar.

## 7. Do's and Don'ts

Lakukan:
- Status selalu nyata: hadir, menulis, siap, menunggu persetujuan.
  Belum dicek ditulis "Belum dicek", bukan dikarang.
- Skeleton loading untuk daftar yang susunannya ketebak: di bawah 400ms
  tanpa tampilan loading, lewat ambang skeleton senada tema. Spinner
  hanya untuk isi yang susah ditebak (ganti akun, QR).
- Mode Privasi menyembunyikan foto jadi inisial, video tidak diputar.

Jangan:
- Tombol palsu (call, pap, mood) sebelum jalur nyatanya ada.
- Amber dekoratif, teks amber di krem, banyak titik amber berebut.
- Gelembung/kartu seragam semua, ikon emoji, label kapital ber-tracking.
- Mengarang sapaan/ingatan bawaan; kontinuitas datang dari ingatan user
  sendiri.

## 8. Responsive Behavior

- HP dulu (412×915 acuan render). Chat layar penuh tanpa rel/tab saat
  ruang terbuka; back bertahap editor → asal → root, tidak loop.
- Desktop: menu + dibatasi dan dianimasikan sama seperti mobile,
  origin dari tombolnya.
- `prefers-reduced-motion: reduce` mematikan semua animasi non-esensial.

## 9. Motion & Agent Prompt Guide

Motion satu bahasa, ringan, hanya `transform`/`opacity`:

- Easing landai `cubic-bezier(0.16, 1, 0.3, 1)`.
- Pindah tab fade + naik 8px ±300ms; chat masuk geser+fade ±320ms;
  panel/form scale 0.96→1 + fade ±260ms; kartu rise stagger 40ms;
  press scale 0.97; menu dari origin tombol.
- Susut panggung companion transform/opacity saja.
- Yang berat dilarang: layout thrash, blur besar, bayangan besar,
  lapisan menumpuk. Animasi tidak boleh menambah berat app.

Prompt cepat untuk agent: "Ikuti DESIGN.md Sinaps Hub: palet logo
krem/navy/teal, amber hanya momen hidup, kehadiran companion otomatis
(panggung saat buka/idle, header saat scroll/mengetik), Master avatar
swipe siapa bertindak dan bukan grup, motion transform/opacity ringan,
status nyata tanpa tombol palsu, Mode Privasi inisial."

## 10. Keputusan konsep: rasa asli provider (23 Dec 2026)

Keputusan Amaan 23 Dec 2026 15:42 WIB ("oke, thats what i want"):

- Konsep Sinaps Hub tetap membawa AI lain (web dan app) masuk dengan
  rasa aslinya, rasa "oh aku lagi di aplikasi ChatGPT nih" atau "loh
  fiturnya, isinya, sama kayak aplikasi Muse nih" tidak boleh hilang.
- WebView = rasa aplikasi provider (tampilan, fitur, isi akun mereka).
  Ekosistem = rasa Sinaps. Dua mode ini penjaga rasa itu.
- Mini-app bawaan per provider lewat API hanya jalan cadangan, buat
  provider yang login web-nya mentok atau yang dipakai sebagai mesin
  kerja. Bukan jalan utama, dan tidak mengganti provider yang rasa
  aslinya penting seperti Muse.
- Login bawaan tambah akun = login provider, tombol "Pakai cookies"
  di bawah formulir login sebagai cadangan manual (23 Dec 2026).
- Provider yang tidak punya ekosistem sendiri (API saja, tanpa web/app
  rasa asli yang bisa dibawa masuk): tampilannya mengikuti template
  provider Muse (arahan Amaan 23 Dec 2026 15:49 WIB). Mini-app/API
  di Sinaps memakai pola tampilan chat Muse — header/avatar figura,
  gelembung, composer — sebagai template, bukan kulit generik dan
  bukan meniru merek provider lain secara menyesatkan. Identitas
  provider tetap ditampilkan apa adanya di figura/header.
