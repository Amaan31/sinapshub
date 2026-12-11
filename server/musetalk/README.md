# Server Kantor (Muse Talk + Kantor Agent) untuk Sinaps Hub

| Folder | Isi | Status |
|---|---|---|
| `supabase/schema.sql` | Skema Postgres UTAMA: ruang, anggota, pesan (balas, @sebut, cari), reaksi, tugas T-001, alur konten, Kotak Persetujuan, Ruang Review, Pustaka, ringkasan berjalan, keputusan, penghitung pemakaian. RLS di semua tabel, tanpa DELETE, realtime untuk pesan/reaksi/tugas/persetujuan/review. | Diparse dengan parser Postgres (pglast/libpg_query) + review Codex. Belum dijalankan di Supabase sungguhan. |
| `cloudflare/` | Worker cermin baca + D1 (`schema.sql`), rem 70%, cron (ping anti-pause, rekonsiliasi keyset, ringkasan harian), token perangkat, ekspor untuk backup. `paste/worker.js` = satu file untuk ditempel di editor dashboard. | 31 tes `node --test` lulus (D1 tiruan di atas node:sqlite + EXPLAIN QUERY PLAN), termasuk 6 tes pelapor mesin. Belum di-deploy. |
| `reporter/sinaps-reporter.py` | Pelapor kapasitas VM Muse (CPU/RAM/disk saja) → `POST /v1/machines/report`. Lihat `reporter/README.md`. | Diuji ujung-ke-ujung terhadap Worker lokal di VM SAVIRA. Belum dites di VM Muse lain. |
| `backup/apps-script/Code.gs` | Backup harian ke Google Drive lewat Apps Script di akun Google sendiri, membaca `/v1/export` Worker. | 3 tes dengan tiruan layanan Apps Script lulus. Belum dijalankan di akun Google. |

Panduan langkah demi langkah (lewat browser HP): `PANDUAN-SERVER-MUSETALK-DAN-SINKRON.md` (dikirim terpisah ke Amaan).

## Cek lokal

```bash
cd server/musetalk/cloudflare
node build-single.mjs          # buat ulang paste/worker.js setelah mengubah src/
node --test tests/*.test.mjs   # logika rem/keyset + Worker dengan D1 tiruan
sqlite3 :memory: < schema.sql  # skema D1 valid
cd ../backup && node --test tests/*.test.mjs
```

## Aturan query (pelajaran 9 Des 2026)

- Tidak ada `OFFSET`. Semua halaman memakai keyset: pesan `WHERE room_id=? AND id>? ORDER BY id`, tabel yang bisa berubah `WHERE room_id=? AND (updated_at,id)>(?,?) ORDER BY updated_at,id`.
- Setiap query Worker diuji `EXPLAIN QUERY PLAN` di `tests/logic.test.mjs`: tidak boleh `SCAN` tabel penuh atau sort sementara.
- Limit baca maks 100 baris (30 saat rem aktif), ekspor maks 200.
