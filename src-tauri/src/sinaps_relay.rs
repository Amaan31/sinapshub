//! Sinaps Hub Gelombang O: klien relay Kendalikan lewat Cloudflare Worker (tanpa Tailscale).
//!
//! Protokol (terkunci, sama dengan Worker + agen di container):
//! - Satu koneksi WSS per mesin: `GET <worker>/v1/relay/ws?machine=<id>&role=app` dengan header
//!   `Authorization: Bearer <token perangkat>`. Galat HTTP sebelum upgrade: 401 token ditolak,
//!   503 agen offline, 409 sesi app lain sedang aktif, 429 rem/kuota.
//! - Frame biner termultipleks: `[u32 BE streamId][u8 type][payload]`,
//!   type 1=open, 2=data, 3=close, 4=error. Tiap stream = satu koneksi TCP ke adbd di ujung agen
//!   (scrcpy membuka beberapa stream: shell, video, kontrol — semua lewat satu WSS ini).
//! - Di ujung agen adbd adalah TCP polos (port `adb tcpip`), jadi STLS tidak berlaku di relay.
//!
//! Kejujuran keamanan: relay lewat Cloudflare; Cloudflare secara teori bisa melihat isi sesi
//! (layar + sentuhan) saat meneruskannya. Enkripsi ujung-ke-ujung belum ada. Teks ini juga
//! ditampilkan di UI (tab Perangkat + layar Kendalikan).
//!
//! Token perangkat hanya hidup di memori Rust (konfigurasi per alamat `relay:<id>`), tidak pernah
//! ditulis ke log dan tidak pernah dikembalikan ke UI.
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{mpsc, watch, Mutex};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Error as WsError, Message};

pub const FRAME_OPEN: u8 = 1;
pub const FRAME_DATA: u8 = 2;
pub const FRAME_CLOSE: u8 = 3;
pub const FRAME_ERROR: u8 = 4;

/// Satu frame data keluar maksimum 64 KiB (payload adb terbesar 256 KiB dipecah jadi beberapa frame).
const MAX_FRAME_PAYLOAD: usize = 64 * 1024;
/// Frame masuk dengan payload lebih besar dari ini dianggap rusak; stream-nya ditutup.
const MAX_INCOMING_PAYLOAD: usize = 2 * 1024 * 1024;
/// Antrean frame keluar bersama (semua stream): penuh = penulis menunggu (backpressure).
/// Kecil saja (16): antrean besar hanya menumpuk data basi dan menambah delay kendali;
/// pesan kontrol kecil tidak boleh mengantre di belakang puluhan frame video.
const OUT_QUEUE: usize = 16;
/// Antrean data masuk per stream: penuh = stream ditutup dengan galat (pembaca terlalu
/// lambat). 16 frame (W3) terlalu kecil untuk ledakan frame kunci + WebView tersendat
/// sesaat: stream video mati "reader too slow" dan gambar diam (20 Des 2026).
/// 64 frame (±4 MiB) menahan ledakan itu; delay dijaga dekoder drop-to-latest di
/// frontend, bukan dengan membunuh stream. Byte adb tidak bisa dibuang di tengah
/// (protokol rusak), jadi antrean memang harus menampung atau gagal jelas.
const IN_QUEUE: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Konfigurasi relay dari frontend (workerUrl = alamat Worker kantor, token = token perangkat
/// dari brankas PIN). Disimpan global per alamat `relay:<id>` saat `sinaps_adb_connect` dipanggil;
/// stream berikutnya (scrcpy) memakai simpanan ini.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayConfig {
  pub worker_url: String,
  pub token: String,
}

fn configs() -> &'static StdMutex<HashMap<String, RelayConfig>> {
  static C: OnceLock<StdMutex<HashMap<String, RelayConfig>>> = OnceLock::new();
  C.get_or_init(|| StdMutex::new(HashMap::new()))
}

pub fn set_config(address: &str, cfg: RelayConfig) {
  if let Ok(mut map) = configs().lock() {
    map.insert(address.to_string(), cfg);
  }
}

fn config_for(address: &str) -> Option<RelayConfig> {
  configs().lock().ok()?.get(address).cloned()
}

/// Id mesin relay, sama persis dengan validasi Worker (`isMachineId`):
/// `^[a-z0-9][a-z0-9-]{0,31}$`. Id di luar pola ini pasti ditolak Worker HTTP 400,
/// jadi ditolak jelas di app sebelum menyambung (Gelombang W).
pub fn valid_machine_id(id: &str) -> bool {
  !id.is_empty()
    && id.len() <= 32
    && id.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `relay:<id>` → `<id>` bila bentuknya sah.
pub fn machine_id_of(address: &str) -> Option<&str> {
  let id = address.strip_prefix("relay:")?;
  valid_machine_id(id).then_some(id)
}

/// Alamat WSS dari alamat Worker. `https://` → `wss://`; `http://`/`ws://` hanya untuk localhost
/// (pengembangan). Token tidak ikut di URL (header Authorization), jadi tidak bocor ke log URL.
pub fn ws_url(worker_url: &str, machine: &str) -> Result<String, String> {
  if !valid_machine_id(machine) {
    return Err("RELAY_NOT_CONFIGURED: machine id".into());
  }
  let raw = worker_url.trim().trim_end_matches('/');
  let (scheme, rest) = match raw.split_once("://") {
    Some(("https", r)) => ("wss", r),
    Some(("wss", r)) => ("wss", r),
    Some(("http", r)) => ("ws", r),
    Some(("ws", r)) => ("ws", r),
    _ => return Err("RELAY_NOT_CONFIGURED: worker url".into()),
  };
  if rest.is_empty() || rest.contains(['?', '#', '@']) || rest.chars().any(|c| c.is_whitespace()) {
    return Err("RELAY_NOT_CONFIGURED: worker url".into());
  }
  let host = rest.split('/').next().unwrap_or("");
  let host_only = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
  let local = matches!(host_only, "localhost" | "127.0.0.1" | "[::1]");
  if scheme == "ws" && !local {
    return Err("RELAY_NOT_CONFIGURED: worker url must be https".into());
  }
  Ok(format!("{scheme}://{rest}/v1/relay/ws?machine={machine}&role=app"))
}

/// Petakan status HTTP sebelum upgrade WSS ke kode galat yang jelas untuk UI.
/// Gelombang W: status + kode sebab Worker (`error` di body JSON) ikut dibawa apa
/// adanya, mis. `RELAY_UNAUTHORIZED: HTTP 401 unauthorized`, tidak dibuang UI.
pub fn http_error_code(status: u16) -> String {
  http_error_detail(status, "")
}

pub fn http_error_detail(status: u16, body: &str) -> String {
  let base = match status {
    401 | 403 => "RELAY_UNAUTHORIZED",
    503 => "RELAY_AGENT_OFFLINE",
    409 => "RELAY_BUSY",
    429 => "RELAY_QUOTA",
    _ => "RELAY_CLOSED",
  };
  // Ambil field "error" dari body JSON Worker tanpa parser penuh; hanya teks aman.
  let reason = body
    .split("\"error\"")
    .nth(1)
    .and_then(|rest| rest.split('"').nth(1))
    .map(|r| sanitize_reason(r.as_bytes()))
    .filter(|r| !r.is_empty());
  match reason {
    Some(r) => format!("{base}: HTTP {status} {r}"),
    None => format!("{base}: HTTP {status}"),
  }
}

pub fn encode_frame(stream_id: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
  let mut out = Vec::with_capacity(5 + payload.len());
  out.extend_from_slice(&stream_id.to_be_bytes());
  out.push(kind);
  out.extend_from_slice(payload);
  out
}

/// Frame biner → (streamId, type, payload). `None` bila terlalu pendek / type tidak dikenal.
pub fn decode_frame(raw: &[u8]) -> Option<(u32, u8, &[u8])> {
  if raw.len() < 5 {
    return None;
  }
  let id = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]);
  let kind = raw[4];
  if !matches!(kind, FRAME_OPEN | FRAME_DATA | FRAME_CLOSE | FRAME_ERROR) {
    return None;
  }
  Some((id, kind, &raw[5..]))
}

/// Alasan galat dari agen/Worker: hanya teks tercetak, dipotong, supaya aman ditampilkan.
fn sanitize_reason(payload: &[u8]) -> String {
  let text: String = String::from_utf8_lossy(payload)
    .chars()
    .filter(|c| (' '..='~').contains(c))
    .take(200)
    .collect();
  text.trim().to_string()
}

enum Inbound {
  Data(Vec<u8>),
  Close,
  Error(String),
}

struct Session {
  next_id: AtomicU32,
  streams: StdMutex<HashMap<u32, mpsc::Sender<Inbound>>>,
  out_tx: mpsc::Sender<Message>,
  alive: AtomicBool,
  shutdown: watch::Sender<bool>,
}

impl Session {
  fn is_alive(&self) -> bool {
    self.alive.load(Ordering::SeqCst)
  }

  /// Buka stream virtual baru (frame open). Tanpa ack di protokol: kegagalan di ujung agen
  /// datang sebagai frame error/close pada stream ini dan terlihat saat membaca.
  async fn open_stream(self: &Arc<Self>) -> Result<RelayStream, String> {
    if !self.is_alive() {
      return Err("RELAY_CLOSED".into());
    }
    let mut id = self.next_id.fetch_add(1, Ordering::SeqCst);
    if id == 0 {
      id = self.next_id.fetch_add(1, Ordering::SeqCst);
    }
    let (tx, rx) = mpsc::channel::<Inbound>(IN_QUEUE);
    {
      let mut map = self.streams.lock().map_err(|_| "RELAY_CLOSED".to_string())?;
      map.insert(id, tx);
    }
    let frame = Message::Binary(encode_frame(id, FRAME_OPEN, &[]).into());
    if self.out_tx.send(frame).await.is_err() {
      if let Ok(mut map) = self.streams.lock() {
        map.remove(&id);
      }
      return Err("RELAY_CLOSED".into());
    }
    Ok(RelayStream {
      id,
      session: Arc::clone(self),
      rx,
      read_chunk: Vec::new(),
      read_off: 0,
      eof: false,
      write_pending: None,
      write_reserve: None,
      closed: false,
    })
  }

  fn remove_stream(&self, id: u32) {
    if let Ok(mut map) = self.streams.lock() {
      map.remove(&id);
    }
  }

  fn close(&self) {
    self.alive.store(false, Ordering::SeqCst);
    let _ = self.shutdown.send(true);
  }
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<Session>>> {
  static S: OnceLock<Mutex<HashMap<String, Arc<Session>>>> = OnceLock::new();
  S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Gelombang W (akar macet 18 Des 2026): di Android/iOS rustls terkompilasi dengan DUA
/// provider crypto sekaligus (ring dari tokio-tungstenite `rustls-tls-webpki-roots` +
/// aws-lc-rs dari reqwest/app). Tanpa provider bawaan terpasang, `ClientConfig::builder()`
/// di dalam tokio-tungstenite PANIC sebelum request apa pun terkirim; task command Tauri
/// mati dan invoke tidak pernah kembali, UI menggantung di "Menyambung…" selamanya.
/// Pasang aws-lc-rs sebagai provider bawaan sekali sebelum WSS pertama.
/// Wajib juga untuk WSS Muse (protocol_muse::connect_muse_noise): logcat POCO
/// 25 Des 2026 13:56 lease+hatch token OK lalu panic persis di sini, chat.stream
/// tidak pernah terkirim dan UI loading selamanya. Dipanggil saat startup (lib::run)
/// dan di awal connect_muse_noise sebagai jaring.
pub(crate) fn ensure_crypto_provider() {
  #[cfg(any(target_os = "android", target_os = "ios"))]
  {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
      let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
  }
}

/// ID stream awal per sesi WSS diacak (bukan selalu 1): stream sesi lama bisa
/// masih yatim di agen saat sesi app berganti (Worker tidak memberi tahu agen),
/// dan ID kecil yang sama akan ditabrak/diganti agen. Acak membuat tabrakan
/// praktis tidak terjadi; agen tetap mengganti stream duplikat sebagai jaring.
fn initial_stream_id() -> u32 {
  let nanos = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_nanos() as u64)
    .unwrap_or(0);
  let mixed = nanos ^ (nanos >> 32) ^ (u64::from(std::process::id()) << 16);
  // Jaga jarak dari wrap: sesi membuka belasan stream saja.
  ((mixed as u32) & 0x3fff_ffff) | 1
}

/// Sambungkan WSS baru ke Worker. Galat HTTP sebelum upgrade dipetakan ke kode RELAY_*;
/// token tidak pernah masuk pesan galat/log.
async fn connect_ws(cfg: &RelayConfig, machine: &str) -> Result<Arc<Session>, String> {
  let url = ws_url(&cfg.worker_url, machine)?;
  let token = cfg.token.trim();
  if token.is_empty() || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
    return Err("RELAY_NOT_CONFIGURED: token".into());
  }
  let mut req = url.as_str().into_client_request().map_err(|_| "RELAY_NOT_CONFIGURED: worker url".to_string())?;
  let auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "RELAY_NOT_CONFIGURED: token".to_string())?;
  req.headers_mut().insert("Authorization", auth);
  ensure_crypto_provider();
  let (ws, _resp) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(req))
    .await
    .map_err(|_| "RELAY_CLOSED: connect timeout".to_string())?
    .map_err(|e| match e {
      WsError::Http(resp) => {
        let status = resp.status().as_u16();
        let body = resp
          .body()
          .as_deref()
          .map(|b| std::str::from_utf8(b).unwrap_or(""))
          .unwrap_or("");
        http_error_detail(status, body)
      }
      // Pesan galat tungstenite tidak memuat header/token; cukup kode + ringkasan pendek.
      other => format!("RELAY_CLOSED: {}", sanitize_reason(other.to_string().as_bytes())),
    })?;
  let (mut write, mut read) = ws.split();
  let (out_tx, mut out_rx) = mpsc::channel::<Message>(OUT_QUEUE);
  let (shutdown, _) = watch::channel(false);
  let session = Arc::new(Session {
    next_id: AtomicU32::new(initial_stream_id()),
    streams: StdMutex::new(HashMap::new()),
    out_tx,
    alive: AtomicBool::new(true),
    shutdown,
  });

  // Penulis: satu-satunya yang menyentuh separuh tulis WSS; antrean terbatas = backpressure.
  {
    let session = Arc::clone(&session);
    let mut stop = session.shutdown.subscribe();
    tokio::spawn(async move {
      loop {
        tokio::select! {
          msg = out_rx.recv() => {
            let Some(msg) = msg else { break };
            // Gelombang W: kirim yang menggantung (jaringan mati diam-diam) tidak boleh
            // menahan antrean selamanya; lewat batas ini sesi ditutup jelas.
            match tokio::time::timeout(Duration::from_secs(15), write.send(msg)).await {
              Ok(Ok(())) => {}
              _ => break,
            }
          }
          _ = stop.changed() => {
            let _ = write.send(Message::Close(None)).await;
            break;
          }
        }
      }
      session.alive.store(false, Ordering::SeqCst);
      let _ = session.shutdown.send(true);
    });
  }

  // Pembaca: demultipleks frame ke stream masing-masing.
  {
    let session = Arc::clone(&session);
    let mut stop = session.shutdown.subscribe();
    tokio::spawn(async move {
      loop {
        let msg = tokio::select! {
          m = read.next() => m,
          _ = stop.changed() => break,
        };
        match msg {
          Some(Ok(Message::Binary(raw))) => {
            let Some((id, kind, payload)) = decode_frame(&raw) else { continue };
            match kind {
              FRAME_DATA => {
                if payload.len() > MAX_INCOMING_PAYLOAD {
                  deliver(&session, id, Inbound::Error("RELAY_CLOSED: frame too large".into()), true);
                } else if !payload.is_empty() {
                  deliver(&session, id, Inbound::Data(payload.to_vec()), false);
                }
              }
              FRAME_CLOSE => deliver(&session, id, Inbound::Close, true),
              FRAME_ERROR => {
                let reason = sanitize_reason(payload);
                let code = if reason.is_empty() { "RELAY_CLOSED".to_string() } else { format!("RELAY_CLOSED: {reason}") };
                deliver(&session, id, Inbound::Error(code), true);
              }
              _ => {} // open dari arah agen tidak dipakai
            }
          }
          Some(Ok(Message::Ping(data))) => {
            // Pong lewat antrean yang sama; bila antrean penuh kita sedang aktif mengirim data,
            // jadi pong yang terlewat tidak membuat sambungan terlihat mati.
            let _ = session.out_tx.try_send(Message::Pong(data));
          }
          Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
          Some(Ok(_)) => {} // teks/pong/frame mentah: abaikan
        }
      }
      session.alive.store(false, Ordering::SeqCst);
      // Semua stream yang masih terbuka gagal jelas, bukan menggantung.
      let senders: Vec<mpsc::Sender<Inbound>> = match session.streams.lock() {
        Ok(mut map) => map.drain().map(|(_, tx)| tx).collect(),
        Err(_) => Vec::new(),
      };
      for tx in senders {
        let _ = tx.try_send(Inbound::Error("RELAY_CLOSED".into()));
      }
      let _ = session.shutdown.send(true);
    });
  }

  Ok(session)
}

/// Kirim ke satu stream. `last` = sesudah ini stream selesai (pengirim dibuang dari peta).
/// Antrean penuh pada data = pembaca terlalu lambat: stream ditutup dengan galat.
fn deliver(session: &Session, id: u32, msg: Inbound, last: bool) {
  let tx = {
    let Ok(mut map) = session.streams.lock() else { return };
    if last {
      map.remove(&id)
    } else {
      map.get(&id).cloned()
    }
  };
  let Some(tx) = tx else { return };
  if tx.try_send(msg).is_err() && !last {
    // Penuh (atau penerima sudah pergi): tutup stream ini saja, stream lain tetap jalan.
    session.remove_stream(id);
    let _ = tx.try_send(Inbound::Error("RELAY_CLOSED: reader too slow".into()));
  }
}

/// Ambil sesi WSS yang masih hidup untuk alamat ini, atau buat baru dari konfigurasi tersimpan.
async fn session_for(address: &str) -> Result<Arc<Session>, String> {
  let machine = machine_id_of(address).ok_or_else(|| "ADB_BAD_ADDRESS".to_string())?;
  {
    let mut map = sessions().lock().await;
    if let Some(s) = map.get(address) {
      if s.is_alive() {
        return Ok(Arc::clone(s));
      }
      map.remove(address);
    }
  }
  // Gelombang W: kunci peta TIDAK dipegang selama menyambung. Bila connect menggantung,
  // close_session/disconnect dan percobaan ulang tetap bisa jalan, tidak ikut terkunci.
  let cfg = config_for(address).ok_or_else(|| "RELAY_NOT_CONFIGURED".to_string())?;
  let session = connect_ws(&cfg, machine).await?;
  let mut map = sessions().lock().await;
  if let Some(existing) = map.get(address) {
    if existing.is_alive() {
      // Pembuka lain menang duluan: pakai sesinya, tutup sesi kita.
      let existing = Arc::clone(existing);
      drop(map);
      session.close();
      return Ok(existing);
    }
  }
  map.insert(address.to_string(), Arc::clone(&session));
  Ok(session)
}

/// Buka stream relay baru untuk alamat `relay:<id>` (konfigurasi harus sudah disimpan lewat
/// `sinaps_adb_connect` dengan parameter relay).
pub async fn open_stream(address: &str) -> Result<RelayStream, String> {
  session_for(address).await?.open_stream().await
}

/// Putuskan WSS untuk alamat ini (dipanggil saat Kendalikan ditutup). Konfigurasi tetap disimpan
/// di memori Rust supaya Sambungkan lagi / ukur bisa memakai token yang sama tanpa UI mengirim ulang.
pub async fn close_session(address: &str) {
  let session = sessions().lock().await.remove(address);
  if let Some(s) = session {
    s.close();
  }
}

/// Satu stream virtual di atas WSS bersama; berperilaku seperti TcpStream untuk lapisan adb.
pub struct RelayStream {
  id: u32,
  session: Arc<Session>,
  rx: mpsc::Receiver<Inbound>,
  read_chunk: Vec<u8>,
  read_off: usize,
  eof: bool,
  /// Frame yang sudah dibentuk tapi belum masuk antrean keluar: (frame, jumlah byte payload).
  write_pending: Option<(Message, usize)>,
  /// Menunggu slot antrean keluar (backpressure); disimpan supaya urutan antrean tidak hilang.
  write_reserve: Option<
    Pin<Box<dyn std::future::Future<Output = Result<mpsc::OwnedPermit<Message>, mpsc::error::SendError<()>>> + Send>>,
  >,
  closed: bool,
}

fn closed_err() -> std::io::Error {
  std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "RELAY_CLOSED")
}

impl AsyncRead for RelayStream {
  fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
    loop {
      if self.read_off < self.read_chunk.len() {
        let n = (self.read_chunk.len() - self.read_off).min(buf.remaining());
        buf.put_slice(&self.read_chunk[self.read_off..self.read_off + n]);
        self.read_off += n;
        if self.read_off >= self.read_chunk.len() {
          self.read_chunk.clear();
          self.read_off = 0;
        }
        return Poll::Ready(Ok(()));
      }
      if self.eof {
        return Poll::Ready(Ok(()));
      }
      match self.rx.poll_recv(cx) {
        Poll::Ready(Some(Inbound::Data(data))) => {
          if data.is_empty() {
            continue;
          }
          self.read_chunk = data;
          self.read_off = 0;
        }
        Poll::Ready(Some(Inbound::Close)) | Poll::Ready(None) => {
          self.eof = true;
        }
        Poll::Ready(Some(Inbound::Error(code))) => {
          self.eof = true;
          return Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, code)));
        }
        Poll::Pending => return Poll::Pending,
      }
    }
  }
}

impl AsyncWrite for RelayStream {
  fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
    if self.closed {
      return Poll::Ready(Err(closed_err()));
    }
    if self.write_pending.is_none() {
      if buf.is_empty() {
        return Poll::Ready(Ok(0));
      }
      let n = buf.len().min(MAX_FRAME_PAYLOAD);
      let frame = Message::Binary(encode_frame(self.id, FRAME_DATA, &buf[..n]).into());
      self.write_pending = Some((frame, n));
      self.write_reserve = Some(Box::pin(self.session.out_tx.clone().reserve_owned()));
    }
    let reserve = self.write_reserve.as_mut().expect("write_reserve baru diisi");
    match reserve.as_mut().poll(cx) {
      Poll::Ready(Ok(permit)) => {
        self.write_reserve = None;
        let (frame, n) = self.write_pending.take().expect("write_pending baru diisi");
        permit.send(frame);
        Poll::Ready(Ok(n))
      }
      Poll::Ready(Err(_)) => {
        self.write_reserve = None;
        self.write_pending = None;
        Poll::Ready(Err(closed_err()))
      }
      Poll::Pending => Poll::Pending,
    }
  }

  /// Data sudah masuk antrean keluar terbatas dan penulis WSS mengurasnya segera; tidak ada
  /// buffer tambahan di stream ini selain frame yang sedang menunggu antrean.
  fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
    Poll::Ready(Ok(()))
  }

  fn poll_shutdown(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
    if !self.closed {
      self.closed = true;
      self.session.remove_stream(self.id);
      let frame = Message::Binary(encode_frame(self.id, FRAME_CLOSE, &[]).into());
      let _ = self.session.out_tx.try_send(frame);
    }
    Poll::Ready(Ok(()))
  }
}

impl Drop for RelayStream {
  fn drop(&mut self) {
    if !self.closed {
      self.closed = true;
      self.session.remove_stream(self.id);
      // Beri tahu agen supaya koneksi TCP ke adbd ditutup; bila antrean penuh, WSS yang putus
      // nanti tetap membersihkannya di sisi Worker/agen.
      let frame = Message::Binary(encode_frame(self.id, FRAME_CLOSE, &[]).into());
      let _ = self.session.out_tx.try_send(frame);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn frame_roundtrip() {
    let raw = encode_frame(0x0102_0304, FRAME_DATA, b"halo");
    assert_eq!(&raw[..5], &[1, 2, 3, 4, FRAME_DATA]);
    let (id, kind, payload) = decode_frame(&raw).unwrap();
    assert_eq!((id, kind, payload), (0x0102_0304, FRAME_DATA, b"halo".as_slice()));
    assert!(decode_frame(&raw[..4]).is_none());
    assert!(decode_frame(&encode_frame(1, 99, b"x")).is_none());
    assert_eq!(decode_frame(&encode_frame(7, FRAME_OPEN, &[])).unwrap().2.len(), 0);
  }

  #[test]
  fn machine_ids() {
    assert_eq!(machine_id_of("relay:mi9se"), Some("my-server"));
    assert_eq!(machine_id_of("relay:mi-9se"), Some("mi-9se"));
    for bad in ["relay:", "relay:a b", "relay:a/b", "relay:a:b", "relay:Mi9se", "relay:mi_9se", "relay:mi.9se", "relay:-mi9se", "100.64.0.5:5555", "relay"] {
      assert_eq!(machine_id_of(bad), None, "{bad}");
    }
    assert!(valid_machine_id(&"x".repeat(32)));
    assert!(!valid_machine_id(&"x".repeat(33)));
  }

  #[test]
  fn ws_urls() {
    assert_eq!(
      ws_url("https://sinaps-kantor-mirror.example.workers.dev", "my-server").unwrap(),
      "wss://sinaps-kantor-mirror.example.workers.dev/v1/relay/ws?machine=my-server&role=app"
    );
    assert_eq!(
      ws_url("https://example.workers.dev/", "my-server").unwrap(),
      "wss://example.workers.dev/v1/relay/ws?machine=my-server&role=app"
    );
    assert_eq!(
      ws_url("http://127.0.0.1:8787", "my-server").unwrap(),
      "ws://127.0.0.1:8787/v1/relay/ws?machine=my-server&role=app"
    );
    for bad in ["http://example.workers.dev", "ftp://x", "https://", "https://a b", "https://x?y=1", ""] {
      assert!(ws_url(bad, "my-server").is_err(), "{bad}");
    }
  }

  #[test]
  fn http_codes() {
    assert_eq!(http_error_code(401), "RELAY_UNAUTHORIZED: HTTP 401");
    assert_eq!(http_error_code(503), "RELAY_AGENT_OFFLINE: HTTP 503");
    assert_eq!(http_error_code(409), "RELAY_BUSY: HTTP 409");
    assert_eq!(http_error_code(429), "RELAY_QUOTA: HTTP 429");
    assert_eq!(http_error_code(500), "RELAY_CLOSED: HTTP 500");
    assert_eq!(
      http_error_detail(401, "{\"ok\":false,\"error\":\"unauthorized\",\"message\":\"x\"}"),
      "RELAY_UNAUTHORIZED: HTTP 401 unauthorized"
    );
    assert_eq!(
      http_error_detail(503, "{\"ok\":false,\"error\":\"agent_offline\"}"),
      "RELAY_AGENT_OFFLINE: HTTP 503 agent_offline"
    );
  }

  #[test]
  fn initial_stream_id_in_range() {
    for _ in 0..100 {
      let id = initial_stream_id();
      assert!(id >= 1 && id <= 0x3fff_ffff, "{id}");
    }
  }

  #[test]
  fn reason_sanitized() {
    assert_eq!(sanitize_reason(b"adbd refused\x00\x1b[31m"), "adbd refused[31m");
    assert_eq!(sanitize_reason(&[0xff, 0xfe]), "");
  }
}
