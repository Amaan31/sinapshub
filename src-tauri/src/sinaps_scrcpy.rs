//! Sinaps Hub Gelombang L: layar live + sentuh di Kendalikan lewat scrcpy-server resmi.
//!
//! - scrcpy-server v5.0.1 (Genymobile, Apache-2.0, lihat `resources/scrcpy/NOTICE`) dibundel apa adanya
//!   (SHA-256 sama dengan `install_release.sh` rilis v5.0.1) dan dikirim ke `/data/local/tmp` lewat
//!   layanan adb `sync:` hanya bila isinya di perangkat berbeda.
//! - Server dijalankan dengan `exec:CLASSPATH=... app_process / com.genymobile.scrcpy.Server 5.0.1 ...`
//!   mode `tunnel_forward=true`: perangkat mendengar di `localabstract:scrcpy_<scid>`; kita membuka
//!   socket video lalu kontrol, masing-masing di koneksi adb sendiri (kunci yang sama dari brankas PIN).
//! - Video H.264 (Annex B) diurai di sini (codec id → sesi → paket 12 byte header) lalu dikirim ke
//!   frontend sebagai pesan biner pendek; frontend mendekode dengan WebCodecs `VideoDecoder`.
//! - Kontrol: pesan biner scrcpy (sentuh, tombol, teks Unicode) diserialisasi persis seperti
//!   `app/src/control_msg.c` (diuji terhadap byte yang sama dengan `test_control_msg_serialize.c`).
//! - Berhenti: semua stream ditutup → server scrcpy keluar sendiri (pembersihan bawaannya).
//!
//! Format protokol dibaca dari sumber rilis 5.0.1 (Options.java, DesktopConnection.java, Streamer.java,
//! ControlMessageReader.java, app/src/demuxer.c, app/src/server.c).
use crate::sinaps_adb::{self, StreamConn};
use rsa::RsaPrivateKey;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};

pub const SCRCPY_VERSION: &str = "5.0.1";
pub const DEVICE_SERVER_PATH: &str = "/data/local/tmp/scrcpy-server.jar";
pub const SERVER_SHA256: &str = "764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536";
// Jar disimpan di repo sebagai teks base64 (resources/scrcpy/scrcpy-server-v5.0.1.b64);
// build.rs mendekodenya ke OUT_DIR dan menggagalkan build bila SHA-256 tidak sama dengan SERVER_SHA256.
pub static SERVER_JAR: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/scrcpy-server-v5.0.1"));

pub const CODEC_H264: u32 = 0x6832_3634; // "h264"
const PACKET_FLAG_CONFIG: u64 = 1 << 62;
const PACKET_FLAG_KEY_FRAME: u64 = 1 << 61;
const PTS_MASK: u64 = PACKET_FLAG_KEY_FRAME - 1;
pub const INJECT_TEXT_MAX: usize = 300;
const SYNC_DATA_MAX: usize = 64 * 1024;

// ---------------------------------------------------------------------------------------------
// Fungsi murni (diuji di harness).
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Opts {
  pub max_size: u16,
  pub bit_rate: u32,
  pub max_fps: u16,
}

impl Default for Opts {
  fn default() -> Self {
    Opts { max_size: 1280, bit_rate: 4_000_000, max_fps: 30 }
  }
}

impl Opts {
  /// Setelan per jalur. Relay lewat Cloudflare (POCO → Worker → Mi 9 SE) jauh lebih
  /// sempit dan berliku daripada adb langsung LAN/Tailscale: 4 Mbps membuat antrean
  /// frame basi menumpuk di agen/Worker/app dan delay kendali membengkak (laporan
  /// Amaan 18 Des 2026). W3 1024px/1,5 Mbps/30fps pun masih di atas kapasitas jalur
  /// nyata: push jar 734 KiB lewat relay terukur ~15 detik (~0,4 Mbps efektif,
  /// 20 Des 2026), jadi video 1,5 Mbps tidak pernah terkejar — gambar diam dan
  /// sentuh ikut tertahan. Relay diturunkan ke 800px/600 kbps/20fps. Langsung tetap tajam.
  pub fn for_address(address: &str) -> Self {
    if address.starts_with("relay:") {
      Opts { max_size: 800, bit_rate: 600_000, max_fps: 20 }
    } else {
      Opts::default()
    }
  }
}

/// scid 31 bit (server menolak nilai negatif selain -1).
pub fn new_scid() -> u32 {
  rand::random::<u32>() & 0x7fff_ffff
}

pub fn socket_name(scid: u32) -> String {
  format!("scrcpy_{scid:08x}")
}

/// Layanan adb untuk menjalankan server. `cleanup=false`: bawaan scrcpy menghapus
/// jar server dari /data/local/tmp saat sesi berakhir, jadi tiap sesi berikutnya
/// harus push ulang 734 KiB — lewat relay itu terukur ~15 detik sebelum gambar
/// pertama (20 Des 2026). Jar dibiarkan di perangkat; ensure_server memeriksa
/// SHA-256-nya tiap sesi, jadi versi lama/asing tetap diganti.
pub fn server_service(scid: u32, o: &Opts) -> String {
  format!(
    "exec:CLASSPATH={DEVICE_SERVER_PATH} app_process / com.genymobile.scrcpy.Server {SCRCPY_VERSION} scid={scid:08x} log_level=info \
     audio=false max_size={} max_fps={} video_bit_rate={} video_codec_options=i-frame-interval=2 tunnel_forward=true control=true clipboard_autosync=false \
     cleanup=false send_device_meta=false send_dummy_byte=false",
    o.max_size, o.max_fps, o.bit_rate
  )
}

/// Isi stream `sync:` untuk `adb push` satu berkas: SEND path,mode → DATA* → DONE mtime.
pub fn sync_send_bytes(path: &str, mode: u32, data: &[u8], mtime: u32) -> Vec<u8> {
  let mut out = Vec::with_capacity(data.len() + 64);
  let spec = format!("{path},{mode}");
  out.extend_from_slice(b"SEND");
  out.extend_from_slice(&(spec.len() as u32).to_le_bytes());
  out.extend_from_slice(spec.as_bytes());
  for part in data.chunks(SYNC_DATA_MAX) {
    out.extend_from_slice(b"DATA");
    out.extend_from_slice(&(part.len() as u32).to_le_bytes());
    out.extend_from_slice(part);
  }
  out.extend_from_slice(b"DONE");
  out.extend_from_slice(&mtime.to_le_bytes());
  out
}

/// Balasan `sync:` setelah DONE: `OKAY` atau `FAIL` + pesan.
pub fn parse_sync_reply(buf: &[u8]) -> Result<(), String> {
  if buf.len() < 8 {
    return Err("SCRCPY_PUSH_FAILED: balasan pendek".into());
  }
  match &buf[..4] {
    b"OKAY" => Ok(()),
    b"FAIL" => {
      let n = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
      let msg = String::from_utf8_lossy(&buf[8..buf.len().min(8 + n)]).into_owned();
      Err(format!("SCRCPY_PUSH_FAILED: {msg}"))
    }
    _ => Err("SCRCPY_PUSH_FAILED: balasan tak dikenal".into()),
  }
}

pub fn sha256_hex(data: &[u8]) -> String {
  Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

/// `sha256sum` di perangkat sudah memuat versi server yang sama?
pub fn device_has_server(sha256sum_output: &[u8]) -> bool {
  // Token pertama keluaran `sha256sum <file>` harus sama persis dengan hash jar.
  String::from_utf8_lossy(sha256sum_output).split_whitespace().next().is_some_and(|h| h.eq_ignore_ascii_case(SERVER_SHA256))
}

pub const AKEY_ACTION_DOWN: u8 = 0;
pub const AKEY_ACTION_UP: u8 = 1;
pub const MOTION_DOWN: u8 = 0;
pub const MOTION_UP: u8 = 1;
pub const MOTION_MOVE: u8 = 2;

pub fn msg_keycode(action: u8, keycode: u32, repeat: u32, meta: u32) -> Vec<u8> {
  let mut v = vec![0u8, action];
  v.extend_from_slice(&keycode.to_be_bytes());
  v.extend_from_slice(&repeat.to_be_bytes());
  v.extend_from_slice(&meta.to_be_bytes());
  v
}

/// Potong UTF-8 di batas karakter (seperti sc_str_utf8_truncation_index).
pub fn utf8_truncate(s: &str, max: usize) -> &str {
  if s.len() <= max {
    return s;
  }
  let mut i = max;
  while !s.is_char_boundary(i) {
    i -= 1;
  }
  &s[..i]
}

pub fn msg_text(text: &str) -> Vec<u8> {
  let t = utf8_truncate(text, INJECT_TEXT_MAX);
  let mut v = vec![1u8];
  v.extend_from_slice(&(t.len() as u32).to_be_bytes());
  v.extend_from_slice(t.as_bytes());
  v
}

/// sc_float_to_u16fp.
pub fn pressure_u16(f: f32) -> u16 {
  let f = f.clamp(0.0, 1.0);
  let u = (f * 65536.0) as u32;
  u.min(0xffff) as u16
}

#[allow(clippy::too_many_arguments)]
pub fn msg_touch(action: u8, pointer_id: u64, x: i32, y: i32, w: u16, h: u16, pressure: f32, action_button: u32, buttons: u32) -> Vec<u8> {
  let mut v = vec![2u8, action];
  v.extend_from_slice(&pointer_id.to_be_bytes());
  v.extend_from_slice(&x.to_be_bytes());
  v.extend_from_slice(&y.to_be_bytes());
  v.extend_from_slice(&w.to_be_bytes());
  v.extend_from_slice(&h.to_be_bytes());
  v.extend_from_slice(&pressure_u16(pressure).to_be_bytes());
  v.extend_from_slice(&action_button.to_be_bytes());
  v.extend_from_slice(&buttons.to_be_bytes());
  v
}

pub fn msg_back_or_screen_on(action: u8) -> Vec<u8> {
  vec![4u8, action]
}

/// Masukan dari frontend. Koordinat pecahan 0..1 terhadap frame video terakhir.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlInput {
  /// action: "down" | "move" | "up"
  Touch { action: String, x: f64, y: f64, #[serde(default)] pointer: u32 },
  /// name: back | home | recents | enter | del | power ...
  Key { name: String },
  Text { text: String },
}

/// Ubah masukan frontend menjadi satu atau lebih pesan kontrol scrcpy.
pub fn control_bytes(input: &ControlInput, size: (u32, u32)) -> Result<Vec<Vec<u8>>, String> {
  match input {
    ControlInput::Touch { action, x, y, pointer } => {
      let (w, h) = size;
      if w == 0 || h == 0 {
        return Err("SCRCPY_NO_FRAME".into());
      }
      if !(0.0..=1.0).contains(x) || !(0.0..=1.0).contains(y) {
        return Err("ADB_BAD_INPUT: koordinat".into());
      }
      let act = match action.as_str() {
        "down" => MOTION_DOWN,
        "move" => MOTION_MOVE,
        "up" => MOTION_UP,
        _ => return Err("ADB_BAD_INPUT: aksi".into()),
      };
      let px = ((x * w as f64) as i32).min(w as i32 - 1);
      let py = ((y * h as f64) as i32).min(h as i32 - 1);
      let pressure = if act == MOTION_UP { 0.0 } else { 1.0 };
      Ok(vec![msg_touch(act, *pointer as u64, px, py, w.min(0xffff) as u16, h.min(0xffff) as u16, pressure, 0, 0)])
    }
    ControlInput::Key { name } => {
      if name == "back" {
        // Seperti klien scrcpy: tombol Back sekaligus menyalakan layar bila mati.
        return Ok(vec![msg_back_or_screen_on(AKEY_ACTION_DOWN), msg_back_or_screen_on(AKEY_ACTION_UP)]);
      }
      let code = sinaps_adb::keycode(name).ok_or_else(|| "ADB_BAD_INPUT: tombol".to_string())?;
      Ok(vec![msg_keycode(AKEY_ACTION_DOWN, code, 0, 0), msg_keycode(AKEY_ACTION_UP, code, 0, 0)])
    }
    ControlInput::Text { text } => {
      if text.is_empty() {
        return Ok(vec![]);
      }
      let mut out = Vec::new();
      let mut rest = text.as_str();
      while !rest.is_empty() {
        let part = utf8_truncate(rest, INJECT_TEXT_MAX);
        out.push(msg_text(part));
        rest = &rest[part.len()..];
      }
      Ok(out)
    }
  }
}

/// String codec WebCodecs ("avc1.PPCCLL") dari SPS dalam paket config Annex B.
pub fn avc_codec_string(config: &[u8]) -> Option<String> {
  let mut i = 0;
  while i + 3 < config.len() {
    let sc = if config[i..].starts_with(&[0, 0, 1]) {
      3
    } else if config[i..].starts_with(&[0, 0, 0, 1]) {
      4
    } else {
      i += 1;
      continue;
    };
    let nal = i + sc;
    if nal + 3 < config.len() && config[nal] & 0x1f == 7 {
      return Some(format!("avc1.{:02x}{:02x}{:02x}", config[nal + 1], config[nal + 2], config[nal + 3]));
    }
    i = nal;
  }
  None
}

#[derive(Debug, Clone, PartialEq)]
pub enum VideoEvent {
  Codec(u32),
  /// 0 = dimatikan perangkat, 1 = galat konfigurasi.
  Disabled(u32),
  Session { width: u32, height: u32 },
  Config(Vec<u8>),
  Frame { key: bool, pts: u64, data: Vec<u8> },
}

#[derive(Debug, PartialEq)]
enum DemuxState {
  CodecId,
  Header,
  Body { config: bool, key: bool, pts: u64, len: usize },
  Done,
}

/// Pengurai stream video scrcpy bertahap (data datang potongan WRTE sembarang ukuran).
pub struct Demuxer {
  buf: Vec<u8>,
  state: DemuxState,
  max_packet: usize,
}

impl Default for Demuxer {
  fn default() -> Self {
    Demuxer { buf: Vec::new(), state: DemuxState::CodecId, max_packet: 16 * 1024 * 1024 }
  }
}

impl Demuxer {
  pub fn push(&mut self, data: &[u8]) -> Result<Vec<VideoEvent>, String> {
    self.buf.extend_from_slice(data);
    let mut out = Vec::new();
    let mut pos = 0;
    loop {
      let avail = self.buf.len() - pos;
      match self.state {
        DemuxState::Done => break,
        DemuxState::CodecId => {
          if avail < 4 {
            break;
          }
          let id = u32::from_be_bytes(self.buf[pos..pos + 4].try_into().unwrap());
          pos += 4;
          if id == 0 || id == 1 {
            out.push(VideoEvent::Disabled(id));
            self.state = DemuxState::Done;
          } else {
            out.push(VideoEvent::Codec(id));
            self.state = DemuxState::Header;
          }
        }
        DemuxState::Header => {
          if avail < 12 {
            break;
          }
          let h = &self.buf[pos..pos + 12];
          pos += 12;
          if h[0] & 0x80 != 0 {
            let width = u32::from_be_bytes(h[4..8].try_into().unwrap());
            let height = u32::from_be_bytes(h[8..12].try_into().unwrap());
            out.push(VideoEvent::Session { width, height });
          } else {
            let pf = u64::from_be_bytes(h[0..8].try_into().unwrap());
            let len = u32::from_be_bytes(h[8..12].try_into().unwrap()) as usize;
            if len == 0 || len > self.max_packet {
              return Err(format!("SCRCPY_BAD_STREAM: paket {len} byte"));
            }
            let config = pf & PACKET_FLAG_CONFIG != 0;
            let key = pf & PACKET_FLAG_KEY_FRAME != 0;
            self.state = DemuxState::Body { config, key, pts: pf & PTS_MASK, len };
          }
        }
        DemuxState::Body { config, key, pts, len } => {
          if avail < len {
            break;
          }
          let data = self.buf[pos..pos + len].to_vec();
          pos += len;
          out.push(if config { VideoEvent::Config(data) } else { VideoEvent::Frame { key, pts, data } });
          self.state = DemuxState::Header;
        }
      }
    }
    self.buf.drain(..pos);
    Ok(out)
  }
}

/// Pesan biner ke frontend (Channel): byte pertama = jenis.
pub const EV_SESSION: u8 = 1;
pub const EV_CONFIG: u8 = 2;
pub const EV_FRAME: u8 = 3;
pub const EV_END: u8 = 15;

pub fn ev_session(w: u32, h: u32) -> Vec<u8> {
  let mut v = vec![EV_SESSION];
  v.extend_from_slice(&w.to_be_bytes());
  v.extend_from_slice(&h.to_be_bytes());
  v
}

pub fn ev_config(codec: &str) -> Vec<u8> {
  let mut v = vec![EV_CONFIG];
  v.extend_from_slice(codec.as_bytes());
  v
}

pub fn ev_frame(key: bool, pts: u64, prefix: &[u8], data: &[u8]) -> Vec<u8> {
  let mut v = Vec::with_capacity(10 + prefix.len() + data.len());
  v.push(EV_FRAME);
  v.push(key as u8);
  v.extend_from_slice(&pts.to_be_bytes());
  v.extend_from_slice(prefix);
  v.extend_from_slice(data);
  v
}

pub fn ev_end(reason: &str) -> Vec<u8> {
  let mut v = vec![EV_END];
  v.extend_from_slice(reason.as_bytes());
  v
}

/// Menyusun event frontend dari event demuxer (config SPS/PPS ditempel di depan frame kunci
/// berikutnya, seperti klien scrcpy, supaya VideoDecoder Annex B punya parameter set).
#[derive(Default)]
pub struct Framer {
  config: Vec<u8>,
  size: (u32, u32),
}

impl Framer {
  pub fn size(&self) -> (u32, u32) {
    self.size
  }

  pub fn handle(&mut self, ev: VideoEvent) -> Result<Option<Vec<u8>>, String> {
    Ok(match ev {
      VideoEvent::Codec(id) if id == CODEC_H264 => None,
      VideoEvent::Codec(id) => return Err(format!("SCRCPY_BAD_CODEC: {id:08x}")),
      VideoEvent::Disabled(code) => return Err(format!("SCRCPY_VIDEO_DISABLED: {code}")),
      VideoEvent::Session { width, height } => {
        self.size = (width, height);
        Some(ev_session(width, height))
      }
      VideoEvent::Config(data) => {
        let codec = avc_codec_string(&data).ok_or_else(|| "SCRCPY_BAD_STREAM: SPS".to_string())?;
        self.config = data;
        Some(ev_config(&codec))
      }
      VideoEvent::Frame { key, pts, data } => {
        let prefix: &[u8] = if key { &self.config } else { &[] };
        Some(ev_frame(key, pts, prefix, &data))
      }
    })
  }
}

// ---------------------------------------------------------------------------------------------
// Bagian jaringan.
// ---------------------------------------------------------------------------------------------

/// Penerima pesan biner; mengembalikan false bila frontend sudah tidak mendengar.
pub type Sink = Arc<dyn Fn(Vec<u8>) -> bool + Send + Sync>;

struct Live {
  control: mpsc::Sender<Vec<u8>>,
  size: Arc<std::sync::Mutex<(u32, u32)>>,
  stop: watch::Sender<bool>,
  address: String,
}

fn lives() -> &'static Mutex<HashMap<u64, Live>> {
  static L: OnceLock<Mutex<HashMap<u64, Live>>> = OnceLock::new();
  L.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

const LONG_WAIT: Duration = Duration::from_secs(24 * 3600);

/// Kirim server ke perangkat bila belum ada/berbeda. Mengembalikan stream yang masih bisa dipakai ulang.
async fn ensure_server(address: &str, key: &RsaPrivateKey) -> Result<StreamConn, String> {
  let mut s = sinaps_adb::open_stream(address, key, &format!("exec:sha256sum {DEVICE_SERVER_PATH} 2>/dev/null")).await?;
  let out = s.read_to_end(4096, Duration::from_secs(15)).await.unwrap_or_default();
  if device_has_server(&out) {
    return Ok(s);
  }
  let mut s = s.reopen("sync:").await?;
  let mtime = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as u32).unwrap_or(0);
  s.write(&sync_send_bytes(DEVICE_SERVER_PATH, 0o100644, SERVER_JAR, mtime)).await?;
  let mut reply = Vec::new();
  while reply.len() < 8 {
    match s.read(Duration::from_secs(30)).await? {
      Some(d) => reply.extend_from_slice(&d),
      None => break,
    }
  }
  parse_sync_reply(&reply)?;
  Ok(s)
}

/// Buka `localabstract:` berulang sampai server siap mendengar (atau server keluar / batas waktu).
async fn open_socket(address: &str, key: &RsaPrivateKey, name: &str, server_ended: &AtomicBool, log: &std::sync::Mutex<String>) -> Result<StreamConn, String> {
  let deadline = std::time::Instant::now() + Duration::from_secs(10);
  loop {
    match sinaps_adb::open_stream(address, key, &format!("localabstract:{name}")).await {
      Ok(s) => return Ok(s),
      Err(e) if e == "ADB_SERVICE_REFUSED" => {}
      Err(e) => return Err(e),
    }
    if server_ended.load(Ordering::SeqCst) {
      let tail: String = log.lock().unwrap().chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
      return Err(format!("SCRCPY_SERVER_EXITED: {}", tail.trim()));
    }
    if std::time::Instant::now() >= deadline {
      return Err("SCRCPY_SERVER_TIMEOUT".into());
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
  }
}

/// Mulai layar live. `sink` menerima pesan biner (lihat EV_*). Mengembalikan id sesi.
pub async fn start(address: &str, key: &RsaPrivateKey, opts: Opts, sink: Sink) -> Result<u64, String> {
  let address = sinaps_adb::normalize_address(address)?;
  let scid = new_scid();
  let name = socket_name(scid);
  let server = ensure_server(&address, key).await?.reopen(&server_service(scid, &opts)).await?;

  let (stop_tx, stop_rx) = watch::channel(false);
  let ended = Arc::new(AtomicBool::new(false));
  let server_ended = Arc::new(AtomicBool::new(false));
  let log = Arc::new(std::sync::Mutex::new(String::new()));
  let finish = {
    let ended = ended.clone();
    let sink = sink.clone();
    let stop_tx = stop_tx.clone();
    Arc::new(move |reason: String| {
      if !ended.swap(true, Ordering::SeqCst) {
        let _ = sink(ev_end(&reason));
      }
      let _ = stop_tx.send(true);
    })
  };

  // Server: baca log sampai keluar atau diminta berhenti.
  {
    let mut rx = stop_rx.clone();
    let server_ended = server_ended.clone();
    let log = log.clone();
    let finish = finish.clone();
    let mut server = server;
    tokio::spawn(async move {
      loop {
        tokio::select! {
          _ = rx.changed() => break,
          r = server.read(LONG_WAIT) => match r {
            Ok(Some(d)) => {
              let mut l = log.lock().unwrap();
              l.push_str(&String::from_utf8_lossy(&d));
              if l.len() > 8192 { let cut = l.len() - 4096; let mut c = cut; while !l.is_char_boundary(c) { c += 1; } l.drain(..c); }
            }
            _ => {
              server_ended.store(true, Ordering::SeqCst);
              finish("SCRCPY_SERVER_EXITED".into());
              break;
            }
          }
        }
      }
      server.shutdown().await;
    });
  }

  let video = match open_socket(&address, key, &name, &server_ended, &log).await {
    Ok(v) => v,
    Err(e) => {
      let _ = stop_tx.send(true);
      return Err(e);
    }
  };
  let control = match open_socket(&address, key, &name, &server_ended, &log).await {
    Ok(c) => c,
    Err(e) => {
      let _ = stop_tx.send(true);
      video.shutdown().await;
      return Err(e);
    }
  };

  let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
  let size = Arc::new(std::sync::Mutex::new((0u32, 0u32)));
  let (ctl_tx, mut ctl_rx) = mpsc::channel::<Vec<u8>>(64);

  // Video.
  {
    let mut rx = stop_rx.clone();
    let size = size.clone();
    let finish = finish.clone();
    let sink = sink.clone();
    let mut video = video;
    tokio::spawn(async move {
      let mut demux = Demuxer::default();
      let mut framer = Framer::default();
      let reason = loop {
        tokio::select! {
          _ = rx.changed() => break None,
          r = video.read(LONG_WAIT) => match r {
            Ok(Some(d)) => {
              let evs = match demux.push(&d) { Ok(e) => e, Err(e) => break Some(e) };
              let mut fail = None;
              for ev in evs {
                match framer.handle(ev) {
                  Ok(Some(msg)) => {
                    *size.lock().unwrap() = framer.size();
                    if !sink(msg) { fail = Some("SCRCPY_VIEW_CLOSED".to_string()); break; }
                  }
                  Ok(None) => {}
                  Err(e) => { fail = Some(e); break; }
                }
              }
              if let Some(e) = fail { break Some(e); }
            }
            Ok(None) => break Some("SCRCPY_STREAM_ENDED".to_string()),
            Err(e) => break Some(e),
          }
        }
      };
      if let Some(r) = reason {
        finish(r);
      }
      video.shutdown().await;
    });
  }

  // Kontrol.
  {
    let mut rx = stop_rx.clone();
    let finish = finish.clone();
    let mut control = control;
    tokio::spawn(async move {
      loop {
        tokio::select! {
          _ = rx.changed() => break,
          m = ctl_rx.recv() => match m {
            Some(bytes) => if let Err(e) = control.write(&bytes).await { finish(e); break; },
            None => break,
          }
        }
      }
      control.shutdown().await;
    });
  }

  // Lepas pointer yang mungkin nyangkut "down" dari sesi sebelumnya (app ditinggal
  // di tengah sentuhan): InputDispatcher menolak DOWN berikutnya dengan
  // "pointers already down" dan touchscreen terasa mati (logcat 20 Des 2026).
  {
    let size = size.clone();
    let ctl = ctl_tx.clone();
    tokio::spawn(async move {
      for _ in 0..100 {
        let (w, h) = *size.lock().unwrap();
        if w > 0 && h > 0 {
          let _ = ctl
            .send(msg_touch(MOTION_UP, 0, (w / 2) as i32, (h / 2) as i32, w.min(0xffff) as u16, h.min(0xffff) as u16, 0.0, 0, 0))
            .await;
          break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
      }
    });
  }

  // Masukkan ke peta dulu, baru pasang pembersih: bila sesi sudah berhenti sebelum ini, pembersih
  // melihat nilai stop = true pada pengecekan pertamanya dan langsung menghapus entri.
  lives().lock().await.insert(id, Live { control: ctl_tx, size, stop: stop_tx, address });

  // Bersihkan entri peta saat berhenti dengan cara apa pun.
  {
    let mut rx = stop_rx.clone();
    tokio::spawn(async move {
      while !*rx.borrow() {
        if rx.changed().await.is_err() {
          break;
        }
      }
      lives().lock().await.remove(&id);
    });
  }

  Ok(id)
}

pub async fn control(id: u64, input: ControlInput) -> Result<(), String> {
  let (tx, size) = {
    let map = lives().lock().await;
    let l = map.get(&id).ok_or_else(|| "SCRCPY_NOT_RUNNING".to_string())?;
    let size = *l.size.lock().unwrap();
    (l.control.clone(), size)
  };
  for msg in control_bytes(&input, size)? {
    // Antrean kontrol penuh tidak boleh menggantung rantai sentuh frontend selamanya.
    tokio::time::timeout(Duration::from_secs(2), tx.send(msg))
      .await
      .map_err(|_| "SCRCPY_CONTROL_TIMEOUT".to_string())?
      .map_err(|_| "SCRCPY_NOT_RUNNING".to_string())?;
  }
  Ok(())
}

pub async fn stop(id: u64) {
  if let Some(l) = lives().lock().await.remove(&id) {
    let _ = l.stop.send(true);
  }
}

/// Hentikan semua layar live ke alamat ini (dipakai saat Kendalikan diputus).
pub async fn stop_address(address: &str) {
  let Ok(addr) = sinaps_adb::normalize_address(address) else { return };
  let mut map = lives().lock().await;
  let ids: Vec<u64> = map.iter().filter(|(_, l)| l.address == addr).map(|(k, _)| *k).collect();
  for id in ids {
    if let Some(l) = map.remove(&id) {
      let _ = l.stop.send(true);
    }
  }
}

pub async fn running() -> usize {
  lives().lock().await.len()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn relay_opts_lighter_than_direct() {
    let relay = Opts::for_address("relay:mi9se");
    assert_eq!(relay, Opts { max_size: 800, bit_rate: 600_000, max_fps: 20 });
    assert_eq!(Opts::for_address("192.168.1.2:5555"), Opts::default());
    let svc = server_service(1, &relay);
    assert!(svc.contains("max_size=800"), "{svc}");
    assert!(svc.contains("video_bit_rate=600000"), "{svc}");
    assert!(svc.contains("cleanup=false"), "{svc}");
    assert!(svc.contains("video_codec_options=i-frame-interval=2"), "{svc}");
    assert!(svc.contains("audio=false"), "{svc}");
  }
}
