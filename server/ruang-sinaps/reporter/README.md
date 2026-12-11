# Pelapor kapasitas mesin (VM Muse) — Gelombang F

`sinaps-reporter.py` = skrip Python 3 (pustaka standar saja) yang dijalankan **Muse di VM-nya sendiri**.
Tiap ~5 menit ia mengirim angka kapasitas ke Worker cermin Kantor (`server/ruang-sinaps/cloudflare`):

| Dikirim | Sumber |
|---|---|
| `cpu_count` | inti yang terlihat proses (`sched_getaffinity`) |
| `cpu_quota` | kuota cgroup (`cpu.max` / `cfs_quota_us`), `null` kalau tanpa batas atau tidak terbaca |
| `load1/5/15` | `os.getloadavg()` |
| `mem_*_kb` | `/proc/meminfo` (`MemTotal`, `MemAvailable`); kalau cgroup membatasi lebih kecil, batas cgroup |
| `disk_*_kb` | `shutil.disk_usage(~)` |
| `reported_at` | jam VM (UTC) |

**Tidak** dikirim: isi file, chat, nama proses, hostname, env, rahasia. Server juga membuang field lain.

## Alur

1. App (kartu akun Muse → *Buat token pelapor*) membuat token acak, menyimpannya di **brankas**, dan
   mendaftarkan **hash SHA-256**-nya ke `POST /v1/machines/reporters` (pakai token perangkat app).
   Server tidak pernah melihat token aslinya saat pendaftaran.
2. *Salin perintah pelapor* (konfirmasi + PIN) menyalin teks berisi skrip + URL + token ke clipboard.
   Amaan menempelnya sendiri ke chat Muse itu. App **tidak** mengirimnya ke situs mana pun.
3. Muse menjalankan `setup` (token lewat stdin, disimpan izin 600), `install`, lalu membuat **jadwal
   berulang tiap ±1 jam** di Muse yang menjalankan `ensure`, karena VM Muse bisa diganti (proses
   latar hilang, home tetap). Kalau `crontab` ada, `install` juga memasang `@reboot` + tiap 15 menit.
4. Skrip mengirim `POST /v1/machines/report` (Bearer token pelapor). Token ini **hanya** bisa menulis
   laporan mesinnya sendiri: semua rute lain menjawab 401.
5. App membaca `GET /v1/machines/reports` dan menampilkan angka + "terakhir update X menit lalu".
   Lebih dari 15 menit = **basi** (tidak ditampilkan seperti live).
6. *Cabut token pelapor* → `POST /v1/machines/reporters/revoke`; skrip yang masih jalan menerima 401
   dan berhenti sendiri.

## Batas & rem

- Server menyimpan **satu baris terakhir** per pelapor (ditimpa), jadi 5 menit sekali = 288 tulis/hari.
- Laporan lebih rapat dari 1 menit ditolak `429 too_soon`. Maks 20 pelapor aktif per pengguna.
- Rem 70% Worker berlaku: mode hemat/berhenti → `429 brake`, skrip menjarangkan jadi 30 menit.

## Uji

- `cloudflare/tests/worker.test.mjs` (4 tes pelapor) + `logic.test.mjs` (2 tes: sanitasi, rencana query tanpa SCAN).
- Uji ujung-ke-ujung di VM SAVIRA 11 Des 2026: Worker lokal (D1 tiruan) ← `setup`, `print`, `once`
  (200), `once` lagi (429 too_soon), `ensure`/`status`/`stop`, cabut → `once` 401, `uninstall`. Lalu dihapus;
  tidak dipasang permanen. `crontab` tidak ada di VM itu, jadi jalur crontab belum teruji.
- **Belum teruji:** di VM Muse lain sungguhan, di Worker yang sudah di-deploy, jadwal berulang Muse.

## Opsi kedua (belum dites)

Tailscale langsung dari app ke VM Muse (Muse join tailnet, app membaca angka lewat port kecil).
Tidak dibuat: butuh Muse memasang Tailscale + layanan yang mendengarkan port di VM-nya.
