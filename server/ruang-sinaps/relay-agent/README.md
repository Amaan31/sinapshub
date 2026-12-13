# Agen Relay Sinaps Hub (sisi container)

Agen kecil tanpa dependensi (Node ≥ 22) yang berjalan di container Ubuntu
Mi 9 SE. Agen menyambung **keluar** lewat WSS ke Worker Cloudflare, lalu
meneruskan stream dari Worker ke target TCP **tetap** `172.28.0.1:5555`
(ADB Mi 9 SE). Tidak ada port yang dibuka untuk koneksi masuk.

Klien WebSocket ditulis manual di atas `net`/`tls` karena WebSocket global
Node tidak bisa mengirim header `Authorization`. Isinya: handshake HTTP
Upgrade dengan header Authorization, masking frame klien, perakitan
fragmentasi, ping→pong, dan close handshake.

## Protokol (terkunci)

```
GET <worker>/v1/relay/ws?machine=<id>&role=agent
Authorization: Bearer <token mesin>

Frame biner: [u32 BE streamId][u8 type][payload]
type: 1=open  2=data  3=close  4=error
```

- `open`: agen membuka TCP ke target tetap. Payload frame `open` diabaikan
  — klien/Worker **tidak bisa memilih target**. Override target hanya bisa
  lewat env lokal agen (`RELAY_TARGET_HOST`/`RELAY_TARGET_PORT`), untuk tes.
- `data`: diteruskan dua arah. Data yang datang sebelum TCP tersambung
  diantrekan (maks 1 MiB per stream).
- `close`/`error`: menutup stream itu saja. TCP target yang menutup/error
  dilaporkan balik sebagai `close`/`error` pada stream yang sama.
- Batas: maks 8 stream bersamaan (`RELAY_MAX_STREAMS`), frame maks
  256 KiB (`RELAY_MAX_FRAME_BYTES`; frame lebih besar = koneksi WS diputus
  lalu reconnect), stream idle 10 menit ditutup (`RELAY_STREAM_IDLE_MS`,
  0 = nonaktif).
- Reconnect otomatis dengan backoff 2–60 detik (+ jitter). Ping keepalive
  tiap 30 detik; tidak ada lalu lintas WS selama ~75 detik = reconnect.
- Log ringkas ke stderr/journal: koneksi, stream buka/tutup, reconnect.
  Token dan isi data **tidak pernah** ditulis ke log.
- `ws://` polos ke host non-loopback ditolak (token + isi sesi harus lewat
  TLS). `RELAY_ALLOW_INSECURE_WS=1` hanya untuk tes lokal.

## Konfigurasi

Dari file env (path lewat `--env-file <path>` atau `RELAY_ENV_FILE`), atau
langsung dari environment proses bila file tidak diberikan. File env wajib
mode `600` — agen menolak jalan bila mode-nya lebih longgar.

| Variabel | Wajib | Keterangan |
|---|---|---|
| `RELAY_URL` | ya | URL dasar Worker (`https://…workers.dev`) atau URL penuh `…/v1/relay/ws` |
| `RELAY_MACHINE` | ya | id mesin, mis. `mi9se` |
| `RELAY_TOKEN` | ya | token mesin dari server; tidak dicetak ke log |
| `RELAY_TARGET_HOST` / `RELAY_TARGET_PORT` | tidak | bawaan `172.28.0.1` / `5555`; hanya untuk tes lokal |
| `RELAY_MAX_STREAMS` | tidak | bawaan `8` |
| `RELAY_MAX_FRAME_BYTES` | tidak | bawaan `262144` |
| `RELAY_STREAM_IDLE_MS` | tidak | bawaan `600000` |
| `RELAY_PING_MS` | tidak | bawaan `30000` |

Contoh: `relay.env.example`.

## Pasang sebagai systemd di container

```bash
# 1. user khusus + folder
sudo useradd --system --no-create-home --shell /usr/sbin/nologin sinaps-relay
sudo mkdir -p /opt/sinaps-relay /etc/sinaps-relay

# 2. salin agen (agent.js + package.json cukup; folder test tidak perlu)
sudo cp agent.js package.json /opt/sinaps-relay/

# 3. file env berisi token, mode 600, milik user agen
sudo cp relay.env.example /etc/sinaps-relay/relay.env
sudoedit /etc/sinaps-relay/relay.env        # isi RELAY_URL/MACHINE/TOKEN asli
sudo chown sinaps-relay:sinaps-relay /etc/sinaps-relay/relay.env
sudo chmod 600 /etc/sinaps-relay/relay.env

# 4. unit (cek path node dulu: which node; sesuaikan ExecStart bila perlu)
sudo cp sinaps-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sinaps-relay
sudo systemctl status sinaps-relay
journalctl -u sinaps-relay -f
```

Catatan: unit contoh mengasumsikan systemd berjalan di container. Bila
container tidak memakai systemd sebagai init, jalankan agen dengan cara
lain yang setara, mis.:

```bash
node /opt/sinaps-relay/agent.js --env-file /etc/sinaps-relay/relay.env
```

di bawah supervisor apa pun yang me-restart saat crash (agen sendiri sudah
reconnect saat koneksi WS putus, jadi restart hanya untuk crash proses).

## Tes lokal

```bash
node --test test/agent.test.js
```

Tes menjalankan agen asli melawan server WS tiruan (peran Worker) + server
TCP echo tiruan (peran target, lewat override env lokal). Yang dibuktikan:
header Authorization + query `machine`/`role`, open/data/close dua arah
(termasuk payload 100 KiB dan frame terfragmentasi), ping→pong, batas
stream, frame kegedean memutus + reconnect, reconnect setelah koneksi
diputus Worker, file env wajib mode 600, dan penolakan `ws://` polos.

## Keamanan

- **Target tetap.** Agen hanya pernah menyambung ke `172.28.0.1:5555`
  (kecuali override env lokal oleh pemilik mesin sendiri). Siapa pun yang
  bisa membuka stream lewat Worker hanya sampai ke ADB itu, tidak bisa
  memutar agen jadi proxy ke alamat lain.
- **Token mesin adalah kunci ke ADB.** ADB di 5555 tidak punya autentikasi
  sendiri, jadi token ini setara akses penuh ke HP. Di server token hanya
  disimpan sebagai hash; di container token ada di file env mode 600 milik
  user agen. Jangan commit file env asli, jangan kirim token lewat chat,
  dan putar (rotate) token bila diduga bocor.
- **Cloudflare bisa melihat isi sesi.** WSS mengenkripsi jalur agen↔Worker
  dan klien↔Worker, tetapi Worker (dan Cloudflare sebagai platform)
  menangani frame dalam bentuk plaintext di tengah. **E2EE belum ada** —
  jangan anggap isi sesi ADB rahasia dari Cloudflare.
- Agen tidak membuka port masuk apa pun; semua koneksi keluar.
