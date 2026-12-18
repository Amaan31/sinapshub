//! Sinaps Hub: klien adb mini (tanpa biner adb) untuk tombol "Kendalikan" di tab Perangkat.
//!
//! Tahap 1 (yang ada di file ini):
//! - Transport adb lewat TCP biasa ke `host:port` (mode `adb tcpip` / `service.adb.tcp.port`, mis. 5555):
//!   CNXN → AUTH (tanda tangan token RSA-2048, lalu kunci publik → dialog "Izinkan USB debugging?"
//!   di perangkat) → OPEN/WRTE/OKAY/CLSE, satu stream sekaligus.
//! - Layar: `exec:screencap -p` (PNG) diambil berulang oleh frontend; sentuh/geser/ketik/tombol lewat
//!   `exec:input ...`. Koordinat dikirim frontend sebagai pecahan 0..1 dan diskalakan di sini ke ukuran
//!   PNG terakhir (ikut rotasi) atau `wm size` sebelum frame pertama.
//!
//! Belum didukung (jujur): port "Wireless debugging" Android 11+ yang meminta TLS (paket STLS) dan
//! pairing kode 6 digit (SPAKE2 + TLS 1.3). Perangkat yang meminta STLS dijawab dengan kode
//! `ADB_TLS_REQUIRED`. Lihat RENCANA-KENDALIKAN-ADB.md.
//!
//! Gelombang O: alamat `relay:<machineId>` memakai stream virtual di atas WSS ke Cloudflare
//! Worker (sinaps_relay), ujung agen adbd TCP polos — STLS tidak berlaku di jalur ini.
//!
//! Kunci privat tidak pernah keluar dari Rust dan tidak pernah ditulis ke log; penyimpanannya
//! (terenkripsi) diurus pemanggil di lib.rs lewat sinaps_secrets.
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rsa::traits::PublicKeyParts;
use rsa::{BigUint, Pkcs1v15Sign, RsaPrivateKey, RsaPublicKey};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Mutex;

pub const A_CNXN: u32 = 0x4e58_4e43;
pub const A_AUTH: u32 = 0x4854_5541;
pub const A_OPEN: u32 = 0x4e45_504f;
pub const A_OKAY: u32 = 0x5941_4b4f;
pub const A_CLSE: u32 = 0x4553_4c43;
pub const A_WRTE: u32 = 0x4554_5257;
pub const A_STLS: u32 = 0x534c_5453;

pub const A_VERSION: u32 = 0x0100_0001;
pub const A_STLS_VERSION: u32 = 0x0100_0000;
pub const MAX_PAYLOAD: u32 = 256 * 1024;
/// Batas paket yang diterima (perangkat lama/baru bisa menegosiasikan hingga 1 MiB).
const MAX_INCOMING: u32 = 1024 * 1024;

const AUTH_TOKEN: u32 = 1;
const AUTH_SIGNATURE: u32 = 2;
const AUTH_RSAPUBLICKEY: u32 = 3;

const RSA_BITS: usize = 2048;
const RSA_WORDS: usize = RSA_BITS / 32;
pub const PUBKEY_BLOB_LEN: usize = 4 + 4 + RSA_WORDS * 4 * 2 + 4;
const KEY_NAME: &str = "sinaps@hub";

const SCREENCAP_CAP: usize = 32 * 1024 * 1024;
const SMALL_CAP: usize = 256 * 1024;

static DATA_DIR: OnceLock<std::path::PathBuf> = OnceLock::new();

/// Dipanggil sekali saat app mulai: folder data app (tempat file kunci terenkripsi).
pub fn init(app_data_dir: &std::path::Path) {
  let _ = DATA_DIR.set(app_data_dir.to_path_buf());
}

pub fn data_dir() -> Option<&'static std::path::Path> {
  DATA_DIR.get().map(|p| p.as_path())
}

// ---------------------------------------------------------------------------------------------
// Bagian murni: paket, kunci, parser, skala. Diuji unit.
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Packet {
  pub cmd: u32,
  pub arg0: u32,
  pub arg1: u32,
  pub data: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
  pub cmd: u32,
  pub arg0: u32,
  pub arg1: u32,
  pub len: u32,
  pub checksum: u32,
}

pub fn checksum(data: &[u8]) -> u32 {
  data.iter().fold(0u32, |acc, b| acc.wrapping_add(u32::from(*b)))
}

pub fn encode_packet(p: &Packet) -> Vec<u8> {
  let mut out = Vec::with_capacity(24 + p.data.len());
  for v in [p.cmd, p.arg0, p.arg1, p.data.len() as u32, checksum(&p.data), p.cmd ^ 0xffff_ffff] {
    out.extend_from_slice(&v.to_le_bytes());
  }
  out.extend_from_slice(&p.data);
  out
}

pub fn decode_header(raw: &[u8; 24]) -> Result<Header, String> {
  let w = |i: usize| u32::from_le_bytes([raw[i], raw[i + 1], raw[i + 2], raw[i + 3]]);
  let h = Header { cmd: w(0), arg0: w(4), arg1: w(8), len: w(12), checksum: w(16) };
  if w(20) != h.cmd ^ 0xffff_ffff {
    return Err("ADB_BAD_PACKET: magic mismatch".into());
  }
  if h.len > MAX_INCOMING {
    return Err(format!("ADB_BAD_PACKET: payload too large ({})", h.len));
  }
  Ok(h)
}

/// Sejak versi 0x01000001 adbd tidak memeriksa checksum dan mengirim 0. Paket AUTH datang
/// SEBELUM CNXN perangkat, jadi versi peer belum diketahui (peer_version = 0) padahal kita
/// sudah mengiklankan A_VERSION: checksum 0 harus diterima di tahap itu, kalau tidak handshake
/// mati sebelum tanda tangan/kunci publik terkirim dan dialog Izinkan tidak pernah muncul
/// (terbukti di Mi 9 SE 18 Des 2026: AUTH token checksum_field=0, jumlah data != 0).
/// Checksum bukan-nol yang salah tetap ditolak; peer lama yang versinya sudah diketahui
/// (< A_VERSION) tetap dituntut checksum cocok persis.
pub fn checksum_ok(h: &Header, data: &[u8], peer_version: u32) -> bool {
  if peer_version >= A_VERSION {
    return true;
  }
  if peer_version == 0 && h.checksum == 0 {
    return true;
  }
  h.checksum == checksum(data)
}

/// Struct RSAPublicKey milik mincrypt Android (dipakai adbd untuk `adb_keys`):
/// u32 len(=64), u32 n0inv, u32 n[64] LE, u32 rr[64] LE, u32 exponent.
pub fn adb_pubkey_blob(n: &BigUint, e: u32) -> Result<Vec<u8>, String> {
  if n.bits() != RSA_BITS {
    return Err(format!("modulus must be {RSA_BITS} bits"));
  }
  let n_le = n.to_bytes_le();
  let n0 = u32::from_le_bytes([n_le[0], n_le[1], n_le[2], n_le[3]]);
  if n0 & 1 == 0 {
    return Err("modulus must be odd".into());
  }
  let n0inv = inverse_mod_2_32(n0).wrapping_neg();
  let r = BigUint::from(1u8) << RSA_BITS;
  let rr = (&r * &r) % n;
  let mut out = Vec::with_capacity(PUBKEY_BLOB_LEN);
  out.extend_from_slice(&(RSA_WORDS as u32).to_le_bytes());
  out.extend_from_slice(&n0inv.to_le_bytes());
  push_le_words(&mut out, n);
  push_le_words(&mut out, &rr);
  out.extend_from_slice(&e.to_le_bytes());
  Ok(out)
}

fn push_le_words(out: &mut Vec<u8>, v: &BigUint) {
  let mut bytes = v.to_bytes_le();
  bytes.resize(RSA_WORDS * 4, 0);
  out.extend_from_slice(&bytes);
}

/// Invers perkalian modulo 2^32 dari bilangan ganjil (iterasi Newton).
pub fn inverse_mod_2_32(a: u32) -> u32 {
  let mut x = a; // benar untuk 3 bit
  for _ in 0..5 {
    x = x.wrapping_mul(2u32.wrapping_sub(a.wrapping_mul(x)));
  }
  x
}

fn exponent_u32(e: &BigUint) -> Result<u32, String> {
  let bytes = e.to_bytes_le();
  if bytes.len() > 4 {
    return Err("exponent too large".into());
  }
  let mut w = [0u8; 4];
  w[..bytes.len()].copy_from_slice(&bytes);
  Ok(u32::from_le_bytes(w))
}

/// Isi paket AUTH RSAPUBLICKEY: base64(blob) + " nama\0".
pub fn adb_pubkey_string(public: &RsaPublicKey) -> Result<String, String> {
  let e = exponent_u32(public.e())?;
  let blob = adb_pubkey_blob(public.n(), e)?;
  Ok(format!("{} {KEY_NAME}", B64.encode(blob)))
}

/// Sidik jari singkat kunci publik (SHA-256 dari blob, 16 heksa pertama) untuk ditampilkan.
pub fn pubkey_fingerprint(public: &RsaPublicKey) -> Result<String, String> {
  let e = exponent_u32(public.e())?;
  let blob = adb_pubkey_blob(public.n(), e)?;
  let digest = Sha256::digest(&blob);
  Ok(digest.iter().take(8).map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":"))
}

/// adbd memverifikasi dengan RSA_verify(NID_sha1, token, 20, ...): PKCS#1 v1.5 dengan DigestInfo
/// SHA-1, di mana token 20 byte diperlakukan sebagai hash.
pub fn sign_token(key: &RsaPrivateKey, token: &[u8]) -> Result<Vec<u8>, String> {
  if token.len() != 20 {
    return Err(format!("ADB_BAD_PACKET: auth token length {}", token.len()));
  }
  key.sign(Pkcs1v15Sign::new::<Sha1>(), token).map_err(|e| format!("sign: {e}"))
}

pub fn generate_key() -> Result<RsaPrivateKey, String> {
  let mut rng = rand::rngs::OsRng;
  RsaPrivateKey::new_with_exp(&mut rng, RSA_BITS, &BigUint::from(65537u32)).map_err(|e| format!("keygen: {e}"))
}

pub fn key_to_der(key: &RsaPrivateKey) -> Result<Vec<u8>, String> {
  use rsa::pkcs8::EncodePrivateKey;
  Ok(key.to_pkcs8_der().map_err(|e| format!("encode key: {e}"))?.as_bytes().to_vec())
}

pub fn key_from_der(der: &[u8]) -> Result<RsaPrivateKey, String> {
  use rsa::pkcs8::DecodePrivateKey;
  let key = RsaPrivateKey::from_pkcs8_der(der).map_err(|_| "ADB_KEY_INVALID".to_string())?;
  if key.n().bits() != RSA_BITS {
    return Err("ADB_KEY_INVALID".into());
  }
  Ok(key)
}

/// Normalisasi alamat yang diisi pengguna: `host[:port]` (port bawaan 5555) atau alamat relay
/// Gelombang O `relay:<machineId>` (lewat Cloudflare Worker, lihat sinaps_relay). Menolak skema/jalur lain.
pub fn normalize_address(input: &str) -> Result<String, String> {
  let s = input.trim();
  if let Some(id) = s.strip_prefix("relay:") {
    return if crate::sinaps_relay::valid_machine_id(id) {
      Ok(format!("relay:{id}"))
    } else {
      Err("ADB_BAD_ADDRESS".into())
    };
  }
  let s = s.strip_prefix("adb://").unwrap_or(s);
  if s.is_empty() || s.len() > 253 + 6 {
    return Err("ADB_BAD_ADDRESS".into());
  }
  if s.contains("://") || s.contains('/') || s.contains('@') || s.chars().any(|c| c.is_whitespace()) {
    return Err("ADB_BAD_ADDRESS".into());
  }
  let (host, port) = if let Some(rest) = s.strip_prefix('[') {
    let end = rest.find(']').ok_or("ADB_BAD_ADDRESS")?;
    let host = &rest[..end];
    let after = &rest[end + 1..];
    let port = match after.strip_prefix(':') {
      Some(p) => p,
      None if after.is_empty() => "5555",
      None => return Err("ADB_BAD_ADDRESS".into()),
    };
    (format!("[{host}]"), port)
  } else {
    match s.rsplit_once(':') {
      Some((h, p)) if !h.contains(':') => (h.to_string(), p),
      Some(_) => return Err("ADB_BAD_ADDRESS".into()), // IPv6 tanpa kurung
      None => (s.to_string(), "5555"),
    }
  };
  let host_ok = !host.is_empty()
    && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'));
  let port: u16 = port.parse().map_err(|_| "ADB_BAD_ADDRESS".to_string())?;
  if !host_ok || port == 0 {
    return Err("ADB_BAD_ADDRESS".into());
  }
  Ok(format!("{host}:{port}"))
}

/// Alamat port pairing ("Sambungkan dengan kode"): port wajib diisi (berubah tiap kali dialog dibuka).
pub fn normalize_pair_address(input: &str) -> Result<String, String> {
  let s = input.trim();
  if s.starts_with("relay:") {
    // Pairing kode hanya untuk port Wireless debugging langsung; relay ke adbd TCP polos.
    return Err("ADB_BAD_ADDRESS".into());
  }
  let s = s.strip_prefix("adb://").unwrap_or(s);
  let has_port = if let Some(rest) = s.strip_prefix('[') {
    rest.find(']').map(|e| rest[e + 1..].starts_with(':')).unwrap_or(false)
  } else {
    matches!(s.rsplit_once(':'), Some((h, _)) if !h.contains(':'))
  };
  if !has_port {
    return Err("ADB_PAIR_NEED_PORT".into());
  }
  normalize_address(s)
}

/// Keluaran `wm size`: "Physical size: 1080x2340" dan mungkin "Override size: 720x1560" (dipakai bila ada).
pub fn parse_wm_size(out: &str) -> Option<(u32, u32)> {
  let grab = |label: &str| {
    out.lines().find_map(|l| {
      let rest = l.trim().strip_prefix(label)?.trim();
      let (w, h) = rest.split_once('x')?;
      let w: u32 = w.trim().parse().ok()?;
      let h: u32 = h.trim().parse().ok()?;
      (w > 0 && h > 0).then_some((w, h))
    })
  };
  grab("Override size:").or_else(|| grab("Physical size:"))
}

const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

/// `exec:` tidak memakai PTY, tapi stderr bisa ikut di depan. Ambil mulai dari tanda tangan PNG.
pub fn extract_png(out: &[u8]) -> Option<&[u8]> {
  let start = out.windows(PNG_SIG.len()).position(|w| w == PNG_SIG)?;
  let png = &out[start..];
  png_size(png).map(|_| png)
}

pub fn png_size(png: &[u8]) -> Option<(u32, u32)> {
  if png.len() < 24 || png[..8] != PNG_SIG || &png[12..16] != b"IHDR" {
    return None;
  }
  let w = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
  let h = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
  (w > 0 && h > 0 && w <= 16384 && h <= 16384).then_some((w, h))
}

/// Pecahan 0..1 dari layar → piksel perangkat.
pub fn scale_point(fx: f64, fy: f64, size: (u32, u32)) -> Result<(u32, u32), String> {
  if !fx.is_finite() || !fy.is_finite() {
    return Err("ADB_BAD_INPUT".into());
  }
  let conv = |f: f64, n: u32| {
    let max = n.saturating_sub(1) as f64;
    (f.clamp(0.0, 1.0) * max).round() as u32
  };
  Ok((conv(fx, size.0), conv(fy, size.1)))
}

/// Teks untuk `input text`: hanya ASCII tercetak; spasi → %s; dibungkus kutip tunggal untuk sh.
pub fn escape_input_text(text: &str) -> Result<String, String> {
  if text.is_empty() || text.len() > 500 {
    return Err("ADB_TEXT_INVALID".into());
  }
  if !text.chars().all(|c| (' '..='~').contains(&c)) {
    return Err("ADB_TEXT_ASCII_ONLY".into());
  }
  let inner = text.replace(' ', "%s").replace('\'', "'\\''");
  Ok(format!("'{inner}'"))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InputAction {
  Tap { x: f64, y: f64 },
  #[serde(rename_all = "camelCase")]
  Swipe { x1: f64, y1: f64, x2: f64, y2: f64, duration_ms: u32 },
  Text { text: String },
  Key { key: String },
}

pub fn keycode(name: &str) -> Option<u32> {
  Some(match name {
    "back" => 4,
    "home" => 3,
    "recents" => 187, // KEYCODE_APP_SWITCH
    "enter" => 66,
    "delete" => 67,
    _ => return None,
  })
}

/// Perintah `exec:` untuk satu aksi.
pub fn input_command(action: &InputAction, size: (u32, u32)) -> Result<String, String> {
  Ok(match action {
    InputAction::Tap { x, y } => {
      let (px, py) = scale_point(*x, *y, size)?;
      format!("exec:input tap {px} {py}")
    }
    InputAction::Swipe { x1, y1, x2, y2, duration_ms } => {
      let (ax, ay) = scale_point(*x1, *y1, size)?;
      let (bx, by) = scale_point(*x2, *y2, size)?;
      let d = (*duration_ms).clamp(50, 3000);
      format!("exec:input swipe {ax} {ay} {bx} {by} {d}")
    }
    InputAction::Text { text } => format!("exec:input text {}", escape_input_text(text)?),
    InputAction::Key { key } => {
      let code = keycode(key).ok_or_else(|| "ADB_BAD_INPUT".to_string())?;
      format!("exec:input keyevent {code}")
    }
  })
}

// ---------------------------------------------------------------------------------------------
// Bagian jaringan.
// ---------------------------------------------------------------------------------------------

/// Sambungan polos, TLS (port Wireless debugging mewajibkan STLS), atau stream relay Gelombang O
/// (satu stream virtual di atas WSS bersama ke Worker; ujung agen = adbd TCP polos).
enum Io {
  Plain(TcpStream),
  Tls(Box<crate::sinaps_adb_pair::ClientTls>),
  Relay(Box<crate::sinaps_relay::RelayStream>),
  Gone,
}

impl tokio::io::AsyncRead for Io {
  fn poll_read(
    self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
    buf: &mut tokio::io::ReadBuf<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    match self.get_mut() {
      Io::Plain(s) => std::pin::Pin::new(s).poll_read(cx, buf),
      Io::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_read(cx, buf),
      Io::Relay(s) => std::pin::Pin::new(s.as_mut()).poll_read(cx, buf),
      Io::Gone => std::task::Poll::Ready(Err(std::io::ErrorKind::NotConnected.into())),
    }
  }
}

impl tokio::io::AsyncWrite for Io {
  fn poll_write(
    self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
    buf: &[u8],
  ) -> std::task::Poll<std::io::Result<usize>> {
    match self.get_mut() {
      Io::Plain(s) => std::pin::Pin::new(s).poll_write(cx, buf),
      Io::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_write(cx, buf),
      Io::Relay(s) => std::pin::Pin::new(s.as_mut()).poll_write(cx, buf),
      Io::Gone => std::task::Poll::Ready(Err(std::io::ErrorKind::NotConnected.into())),
    }
  }

  fn poll_flush(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
    match self.get_mut() {
      Io::Plain(s) => std::pin::Pin::new(s).poll_flush(cx),
      Io::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_flush(cx),
      Io::Relay(s) => std::pin::Pin::new(s.as_mut()).poll_flush(cx),
      Io::Gone => std::task::Poll::Ready(Ok(())),
    }
  }

  fn poll_shutdown(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
    match self.get_mut() {
      Io::Plain(s) => std::pin::Pin::new(s).poll_shutdown(cx),
      Io::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_shutdown(cx),
      Io::Relay(s) => std::pin::Pin::new(s.as_mut()).poll_shutdown(cx),
      Io::Gone => std::task::Poll::Ready(Ok(())),
    }
  }
}

struct Conn {
  stream: Io,
  peer_version: u32,
  next_id: u32,
  /// Alamat tujuan (untuk SNI/nama server TLS).
  address: String,
  tls: bool,
  /// true bila lewat relay: STLS tidak berlaku (adbd TCP polos di ujung agen).
  relay: bool,
  /// Batas payload WRTE dari CNXN perangkat (arg1); 4096 untuk adbd sangat lama.
  max_payload: u32,
}

impl Conn {
  /// STLS: balas STLS lalu jabat tangan TLS 1.3 dengan sertifikat kunci adb (alur host AOSP:
  /// `case A_STLS: send_tls_request(t); adb_auth_tls_handshake(t);`).
  async fn upgrade_tls(&mut self, key: &RsaPrivateKey) -> Result<(), String> {
    self.send(Packet { cmd: A_STLS, arg0: A_STLS_VERSION, arg1: 0, data: vec![] }).await?;
    let tcp = match std::mem::replace(&mut self.stream, Io::Gone) {
      Io::Plain(t) => t,
      other => {
        self.stream = other;
        return Err("ADB_BAD_PACKET: STLS ganda".into());
      }
    };
    let tls = crate::sinaps_adb_pair::tls_client(tcp, &self.address, key).await?;
    self.stream = Io::Tls(Box::new(tls));
    self.tls = true;
    Ok(())
  }
}

impl Conn {
  async fn send(&mut self, p: Packet) -> Result<(), String> {
    // Gelombang W: tulis yang menggantung tidak boleh menahan invoke selamanya.
    tokio::time::timeout(Duration::from_secs(10), self.stream.write_all(&encode_packet(&p)))
      .await
      .map_err(|_| "ADB_TIMEOUT: send".to_string())?
      .map_err(io_err)
  }

  async fn recv(&mut self, wait: Duration) -> Result<Packet, String> {
    tokio::time::timeout(wait, async {
      let mut raw = [0u8; 24];
      self.stream.read_exact(&mut raw).await.map_err(io_err)?;
      let h = decode_header(&raw)?;
      let mut data = vec![0u8; h.len as usize];
      self.stream.read_exact(&mut data).await.map_err(io_err)?;
      if !checksum_ok(&h, &data, self.peer_version) {
        return Err("ADB_BAD_PACKET: checksum".to_string());
      }
      Ok(Packet { cmd: h.cmd, arg0: h.arg0, arg1: h.arg1, data })
    })
    .await
    .map_err(|_| "ADB_TIMEOUT".to_string())?
  }

  /// Satu layanan `exec:...` sampai perangkat menutup stream. Keluaran dibatasi `cap` byte.
  async fn run(&mut self, service: &str, cap: usize) -> Result<Vec<u8>, String> {
    // Gelombang W: batas total; paket tak dikenal tidak memperpanjang tunggu selamanya.
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let local = self.next_id;
    self.next_id = self.next_id.wrapping_add(1).max(1);
    let mut name = service.as_bytes().to_vec();
    name.push(0);
    self.send(Packet { cmd: A_OPEN, arg0: local, arg1: 0, data: name }).await?;
    let remote = loop {
      if std::time::Instant::now() >= deadline {
        return Err("ADB_TIMEOUT".into());
      }
      let p = self.recv(Duration::from_secs(10)).await?;
      match p.cmd {
        A_OKAY if p.arg1 == local => break p.arg0,
        A_CLSE if p.arg1 == local => return Err("ADB_SERVICE_REFUSED".into()),
        _ => {}
      }
    };
    let mut out = Vec::new();
    loop {
      if std::time::Instant::now() >= deadline {
        return Err("ADB_TIMEOUT".into());
      }
      let p = self.recv(Duration::from_secs(20)).await?;
      if p.arg1 != local {
        continue;
      }
      match p.cmd {
        A_WRTE => {
          if out.len() + p.data.len() > cap {
            let _ = self.send(Packet { cmd: A_CLSE, arg0: local, arg1: remote, data: vec![] }).await;
            return Err("ADB_OUTPUT_TOO_LARGE".into());
          }
          out.extend_from_slice(&p.data);
          self.send(Packet { cmd: A_OKAY, arg0: local, arg1: remote, data: vec![] }).await?;
        }
        A_CLSE => {
          let _ = self.send(Packet { cmd: A_CLSE, arg0: local, arg1: remote, data: vec![] }).await;
          return Ok(out);
        }
        _ => {}
      }
    }
  }
}

/// Hasil `exec:` umum untuk agen (Gelombang G).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawExec {
  pub output: Vec<u8>,
  /// 64 byte terakhir (untuk penanda kode keluar walau output terpotong).
  pub tail: Vec<u8>,
  pub truncated: bool,
  pub timed_out: bool,
  pub cancelled: bool,
}

impl Conn {
  /// Seperti `run`, tapi output dipotong (bukan gagal) di `cap` byte, ada batas waktu total, dan
  /// `stop()` dicek tiap ~1 detik (true → stream ditutup).
  async fn run_capped(&mut self, service: &str, cap: usize, timeout: Duration, stop: &mut (dyn FnMut() -> bool + Send)) -> Result<RawExec, String> {
    let local = self.next_id;
    self.next_id = self.next_id.wrapping_add(1).max(1);
    let mut name = service.as_bytes().to_vec();
    name.push(0);
    self.send(Packet { cmd: A_OPEN, arg0: local, arg1: 0, data: name }).await?;
    let remote = loop {
      let p = self.recv(Duration::from_secs(10)).await?;
      match p.cmd {
        A_OKAY if p.arg1 == local => break p.arg0,
        A_CLSE if p.arg1 == local => return Err("ADB_SERVICE_REFUSED".into()),
        _ => {}
      }
    };
    let deadline = std::time::Instant::now() + timeout;
    let mut res = RawExec::default();
    loop {
      if std::time::Instant::now() >= deadline || stop() {
        if std::time::Instant::now() >= deadline {
          res.timed_out = true;
        } else {
          res.cancelled = true;
        }
        let _ = self.send(Packet { cmd: A_CLSE, arg0: local, arg1: remote, data: vec![] }).await;
        return Ok(res);
      }
      let p = match self.recv(Duration::from_secs(1)).await {
        Err(e) if e == "ADB_TIMEOUT" => continue,
        other => other?,
      };
      if p.arg1 != local {
        continue;
      }
      match p.cmd {
        A_WRTE => {
          let room = cap.saturating_sub(res.output.len());
          if p.data.len() > room {
            res.truncated = true;
          }
          res.output.extend_from_slice(&p.data[..p.data.len().min(room)]);
          res.tail.extend_from_slice(&p.data);
          if res.tail.len() > 64 {
            res.tail.drain(..res.tail.len() - 64);
          }
          self.send(Packet { cmd: A_OKAY, arg0: local, arg1: remote, data: vec![] }).await?;
        }
        A_CLSE => {
          let _ = self.send(Packet { cmd: A_CLSE, arg0: local, arg1: remote, data: vec![] }).await;
          return Ok(res);
        }
        _ => {}
      }
    }
  }
}

pub const EXIT_MARK: &str = "@@SINAPS_EXIT=";

/// Bungkus perintah agar stderr ikut dan kode keluar tercetak di akhir.
pub fn wrap_exec_command(command: &str) -> String {
  format!("exec:({command}\n) 2>&1; printf '\\n{EXIT_MARK}%s@@' $?")
}

/// Ambil kode keluar dari ekor output dan buang penandanya dari output.
pub fn split_exit_mark(output: &mut Vec<u8>, tail: &[u8]) -> Option<i64> {
  let tail_s = String::from_utf8_lossy(tail);
  let pos = tail_s.rfind(EXIT_MARK)?;
  let code = tail_s[pos + EXIT_MARK.len()..].trim_end_matches("@@").trim().parse().ok();
  let mark = format!("\n{EXIT_MARK}");
  let hay = String::from_utf8_lossy(output).into_owned();
  if let Some(p) = hay.rfind(&mark) {
    output.truncate(p);
  }
  code
}

/// Jalankan perintah shell (agen) pada sesi adb yang tersambung. Sesi dikunci selama perintah
/// berjalan (layar Kendalikan menunggu).
pub async fn exec_capped(address: &str, command: &str, cap: usize, timeout: Duration, mut stop: Box<dyn FnMut() -> bool + Send>) -> Result<(RawExec, Option<i64>), String> {
  let service = wrap_exec_command(command);
  with_session(address, move |s| {
    Box::pin(async move {
      let mut raw = s.conn.run_capped(&service, cap, timeout, stop.as_mut()).await?;
      let tail = raw.tail.clone();
      let code = split_exit_mark(&mut raw.output, &tail);
      Ok((raw, code))
    })
  })
  .await
}

pub async fn is_connected(address: &str) -> bool {
  match normalize_address(address) {
    Ok(a) => sessions().lock().await.contains_key(&a),
    Err(_) => false,
  }
}

fn io_err(e: std::io::Error) -> String {
  format!("ADB_IO: {e}")
}

/// Jabat tangan CNXN/AUTH. Mengembalikan banner perangkat.
async fn handshake(conn: &mut Conn, key: &RsaPrivateKey) -> Result<String, String> {
  conn
    .send(Packet { cmd: A_CNXN, arg0: A_VERSION, arg1: MAX_PAYLOAD, data: b"host::\0".to_vec() })
    .await?;
  let mut sent_sig = false;
  let mut sent_pub = false;
  // Gelombang W: batas total jabat tangan (termasuk menunggu Izinkan 60 dtk);
  // paket tak dikenal tidak memperpanjang tunggu selamanya.
  let deadline = std::time::Instant::now() + Duration::from_secs(80);
  loop {
    if std::time::Instant::now() >= deadline {
      return Err(if sent_pub { "ADB_AUTH_TIMEOUT".into() } else { "ADB_TIMEOUT".into() });
    }
    // Setelah kunci publik dikirim, pengguna perlu waktu untuk mengetuk "Izinkan" di perangkat.
    let wait = Duration::from_secs(if sent_pub { 60 } else { 10 });
    let p = match conn.recv(wait).await {
      Err(e) if e == "ADB_TIMEOUT" && sent_pub => return Err("ADB_AUTH_TIMEOUT".into()),
      // TLS 1.3: penolakan sertifikat klien oleh perangkat baru terlihat saat membaca sesudah
      // jabat tangan (alert/putus), bukan saat jabat tangan itu sendiri.
      // (recv hanya menghasilkan ADB_IO / ADB_BAD_PACKET / ADB_TIMEOUT; putus/EOF = ADB_IO.)
      Err(e) if conn.tls && (e.starts_with("ADB_IO") || e.starts_with("ADB_BAD_PACKET")) => {
        return Err(format!("ADB_TLS_UNAUTHORIZED: {e}"))
      }
      other => other?,
    };
    match p.cmd {
      A_CNXN => {
        conn.peer_version = p.arg0;
        if p.arg1 >= 1024 {
          conn.max_payload = p.arg1;
        }
        let banner = String::from_utf8_lossy(&p.data).trim_end_matches('\0').to_string();
        return Ok(banner);
      }
      A_STLS => {
        if conn.relay {
          // Agen relay menyambung ke adbd TCP polos; STLS berarti port di ujung agen adalah port
          // Wireless debugging (TLS), yang tidak didukung lewat relay.
          return Err("RELAY_TLS_UNSUPPORTED".into());
        }
        if conn.tls {
          return Err("ADB_BAD_PACKET: STLS ganda".into());
        }
        conn.upgrade_tls(key).await.map_err(|e| {
          // Perangkat memutus jabat tangan bila kunci app belum dipasangkan (adb_keys tidak memuatnya).
          if e.starts_with("ADB_TLS_HANDSHAKE_FAILED") { format!("ADB_TLS_UNAUTHORIZED: {e}") } else { e }
        })?;
      }
      A_AUTH if p.arg0 == AUTH_TOKEN => {
        if !sent_sig {
          let sig = sign_token(key, &p.data)?;
          conn.send(Packet { cmd: A_AUTH, arg0: AUTH_SIGNATURE, arg1: 0, data: sig }).await?;
          sent_sig = true;
        } else if !sent_pub {
          let mut data = adb_pubkey_string(&key.to_public_key())?.into_bytes();
          data.push(0);
          conn.send(Packet { cmd: A_AUTH, arg0: AUTH_RSAPUBLICKEY, arg1: 0, data }).await?;
          sent_pub = true;
        } else {
          return Err("ADB_AUTH_REJECTED".into());
        }
      }
      _ => {}
    }
  }
}

struct Session {
  conn: Conn,
  size: Option<(u32, u32)>,
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
  static S: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
  S.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectInfo {
  pub address: String,
  pub banner: String,
  pub width: Option<u32>,
  pub height: Option<u32>,
  /// true bila sambungan memakai TLS (port Wireless debugging).
  pub tls: bool,
  /// true bila sambungan lewat relay Cloudflare (alamat `relay:<id>`).
  pub relay: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
  pub png_base64: String,
  pub width: u32,
  pub height: u32,
}

/// Sambungkan sesi Kendalikan. Untuk alamat `relay:<id>`, `relay` (workerUrl + token dari brankas)
/// disimpan global di Rust per alamat supaya stream berikutnya (scrcpy) memakai konfigurasi yang
/// sama; token tidak pernah dilog/dikembalikan ke UI. Tanpa `relay`, konfigurasi tersimpan dipakai
/// (galat RELAY_NOT_CONFIGURED bila belum pernah disimpan).
pub async fn connect(address: &str, key: &RsaPrivateKey, relay: Option<crate::sinaps_relay::RelayConfig>) -> Result<ConnectInfo, String> {
  let addr = normalize_address(address)?;
  let is_relay = crate::sinaps_relay::machine_id_of(&addr).is_some();
  if is_relay {
    if let Some(cfg) = relay {
      crate::sinaps_relay::set_config(&addr, cfg);
    }
  }
  sessions().lock().await.remove(&addr);
  // Gelombang W: batas keras seluruh tahap menyambung di backend (frontend punya
  // batasnya sendiri 100 dtk). Apa pun yang menggantung di bawah berakhir jelas.
  tokio::time::timeout(Duration::from_secs(95), connect_inner(&addr, is_relay, key))
    .await
    .map_err(|_| "RELAY_CLOSED: connect deadline".to_string())?
}

async fn connect_inner(addr: &str, is_relay: bool, key: &RsaPrivateKey) -> Result<ConnectInfo, String> {
  let addr = addr.to_string();
  let io = if is_relay {
    Io::Relay(Box::new(crate::sinaps_relay::open_stream(&addr).await?))
  } else {
    let stream = tokio::time::timeout(Duration::from_secs(8), TcpStream::connect(&addr))
      .await
      .map_err(|_| "ADB_CONNECT_TIMEOUT".to_string())?
      .map_err(|e| format!("ADB_CONNECT_FAILED: {e}"))?;
    let _ = stream.set_nodelay(true);
    Io::Plain(stream)
  };
  let mut conn = Conn { stream: io, peer_version: 0, next_id: 1, address: addr.clone(), tls: false, relay: is_relay, max_payload: 4096 };
  let banner = handshake(&mut conn, key).await?;
  let size = conn
    .run("exec:wm size", SMALL_CAP)
    .await
    .ok()
    .and_then(|o| parse_wm_size(&String::from_utf8_lossy(&o)));
  let tls = conn.tls;
  sessions().lock().await.insert(addr.clone(), Session { conn, size });
  Ok(ConnectInfo { address: addr, banner, width: size.map(|s| s.0), height: size.map(|s| s.1), tls, relay: is_relay })
}

pub async fn disconnect(address: &str) {
  if let Ok(addr) = normalize_address(address) {
    sessions().lock().await.remove(&addr);
    if crate::sinaps_relay::machine_id_of(&addr).is_some() {
      crate::sinaps_relay::close_session(&addr).await;
    }
  }
}

/// Jalankan aksi pada sesi; sesi dibuang bila koneksi rusak supaya klik berikutnya tidak menggantung.
async fn with_session<T>(
  address: &str,
  f: impl for<'a> FnOnce(&'a mut Session) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, String>> + Send + 'a>>,
) -> Result<T, String> {
  let addr = normalize_address(address)?;
  let mut map = sessions().lock().await;
  let session = map.get_mut(&addr).ok_or_else(|| "ADB_NOT_CONNECTED".to_string())?;
  let res = f(session).await;
  if let Err(e) = &res {
    if e.starts_with("ADB_IO") || e.starts_with("ADB_TIMEOUT") || e.starts_with("ADB_BAD_PACKET") || e.contains("RELAY_") {
      map.remove(&addr);
    }
  }
  res
}

pub async fn screencap(address: &str) -> Result<Frame, String> {
  with_session(address, |s| {
    Box::pin(async move {
      let out = s.conn.run("exec:screencap -p", SCREENCAP_CAP).await?;
      let png = extract_png(&out).ok_or_else(|| "ADB_SCREENCAP_FAILED".to_string())?;
      let (w, h) = png_size(png).ok_or_else(|| "ADB_SCREENCAP_FAILED".to_string())?;
      s.size = Some((w, h));
      Ok(Frame { png_base64: B64.encode(png), width: w, height: h })
    })
  })
  .await
}

pub async fn input(address: &str, action: InputAction) -> Result<(), String> {
  with_session(address, |s| {
    Box::pin(async move {
      let size = s.size.ok_or_else(|| "ADB_SIZE_UNKNOWN".to_string())?;
      let cmd = input_command(&action, size)?;
      let out = s.conn.run(&cmd, SMALL_CAP).await?;
      let text = String::from_utf8_lossy(&out);
      // `input` mencetak pesan saat gagal (mis. "Error:" / "Exception"); keluaran normal kosong.
      if text.contains("Exception") || text.trim_start().starts_with("Error") {
        return Err(format!("ADB_INPUT_FAILED: {}", text.chars().take(200).collect::<String>()));
      }
      Ok(())
    })
  })
  .await
}

// ======================= Sinaps Hub Gelombang F: ukur mesin (CPU/RAM/disk) =======================
// Dipakai kartu "Mesin kerja" akun. Yang diukur adalah SELURUH perangkat (kernel yang sama dengan
// container Ubuntu di dalamnya), bukan per akun. Nilai yang tidak bisa dibaca dikembalikan `None`.
const STATS_SEP: &str = "@@SINAPS@@";

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStats {
  pub mem_total_kb: Option<u64>,
  pub mem_available_kb: Option<u64>,
  pub load1: Option<f64>,
  pub cores: Option<u32>,
  pub disk_total_kb: Option<u64>,
  pub disk_used_kb: Option<u64>,
  pub disk_available_kb: Option<u64>,
}

pub fn stats_command() -> String {
  format!(
    "exec:cat /proc/meminfo; echo {STATS_SEP}; cat /proc/loadavg; echo {STATS_SEP}; cat /sys/devices/system/cpu/present; echo {STATS_SEP}; df -k /data"
  )
}

fn meminfo_kb(text: &str, key: &str) -> Option<u64> {
  text.lines().find_map(|l| {
    let rest = l.strip_prefix(key)?.strip_prefix(':')?;
    rest.split_whitespace().next()?.parse().ok()
  })
}

/// "0-7" → 8, "0" → 1, "0-3,6-7" → 6.
pub fn count_cpus(present: &str) -> Option<u32> {
  let s = present.trim();
  if s.is_empty() {
    return None;
  }
  let mut n = 0u32;
  for part in s.split(',') {
    let part = part.trim();
    match part.split_once('-') {
      Some((a, b)) => {
        let (a, b): (u32, u32) = (a.trim().parse().ok()?, b.trim().parse().ok()?);
        if b < a {
          return None;
        }
        n = n.checked_add(b - a + 1)?;
      }
      None => {
        part.parse::<u32>().ok()?;
        n = n.checked_add(1)?;
      }
    }
  }
  if n == 0 || n > 4096 { None } else { Some(n) }
}

/// Baris data `df -k` (toybox/busybox; baris boleh terlipat bila nama filesystem panjang):
/// ambil baris terakhir yang kolom ke-2 dari belakang berakhiran '%'.
pub fn parse_df(text: &str) -> Option<(u64, u64, u64)> {
  let joined = text.lines().skip(1).collect::<Vec<_>>().join(" ");
  let tok: Vec<&str> = joined.split_whitespace().collect();
  let pct = tok.iter().rposition(|t| t.ends_with('%') && t[..t.len() - 1].chars().all(|c| c.is_ascii_digit()))?;
  if pct < 3 {
    return None;
  }
  let total = tok[pct - 3].parse().ok()?;
  let used = tok[pct - 2].parse().ok()?;
  let avail = tok[pct - 1].parse().ok()?;
  Some((total, used, avail))
}

pub fn parse_stats(out: &str) -> DeviceStats {
  let parts: Vec<&str> = out.split(STATS_SEP).collect();
  let mut st = DeviceStats::default();
  if let Some(mem) = parts.first() {
    st.mem_total_kb = meminfo_kb(mem, "MemTotal");
    st.mem_available_kb = meminfo_kb(mem, "MemAvailable");
  }
  if let Some(load) = parts.get(1) {
    st.load1 = load.split_whitespace().next().and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite() && *v >= 0.0);
  }
  if let Some(cpu) = parts.get(2) {
    st.cores = count_cpus(cpu);
  }
  if let Some(df) = parts.get(3) {
    if let Some((t, u, a)) = parse_df(df.trim_start_matches(['\r', '\n'])) {
      st.disk_total_kb = Some(t);
      st.disk_used_kb = Some(u);
      st.disk_available_kb = Some(a);
    }
  }
  st
}

/// Baca CPU/RAM/disk perangkat lewat sesi adb yang sudah tersambung.
pub async fn stats(address: &str) -> Result<DeviceStats, String> {
  with_session(address, |s| {
    Box::pin(async move {
      let out = s.conn.run(&stats_command(), SMALL_CAP).await?;
      Ok(parse_stats(&String::from_utf8_lossy(&out)))
    })
  })
  .await
}

// ---------------------------------------------------------------------------------------------
// Gelombang L: stream adb panjang (layar live scrcpy). Tiap stream memakai koneksi TCP/TLS sendiri
// dengan kunci yang sama, jadi sesi Kendalikan (screencap/input) dan agen tidak ikut terkunci.
// ---------------------------------------------------------------------------------------------

/// Satu stream adb yang terbuka di atas koneksinya sendiri.
pub struct StreamConn {
  conn: Conn,
  local: u32,
  remote: u32,
  inbox: std::collections::VecDeque<Vec<u8>>,
  closed: bool,
}

/// Sambung + jabat tangan (CNXN/AUTH/STLS) tanpa mendaftarkan ke peta sesi. Alamat `relay:<id>`
/// membuka stream virtual baru di WSS bersama (konfigurasi dari sinaps_adb_connect terakhir).
async fn open_link(address: &str, key: &RsaPrivateKey) -> Result<Conn, String> {
  let addr = normalize_address(address)?;
  let is_relay = crate::sinaps_relay::machine_id_of(&addr).is_some();
  let io = if is_relay {
    Io::Relay(Box::new(crate::sinaps_relay::open_stream(&addr).await?))
  } else {
    let stream = tokio::time::timeout(Duration::from_secs(8), TcpStream::connect(&addr))
      .await
      .map_err(|_| "ADB_CONNECT_TIMEOUT".to_string())?
      .map_err(|e| format!("ADB_CONNECT_FAILED: {e}"))?;
    let _ = stream.set_nodelay(true);
    Io::Plain(stream)
  };
  let mut conn = Conn { stream: io, peer_version: 0, next_id: 1, address: addr, tls: false, relay: is_relay, max_payload: 4096 };
  handshake(&mut conn, key).await?;
  Ok(conn)
}

async fn open_on(mut conn: Conn, service: &str) -> Result<StreamConn, String> {
  let local = conn.next_id;
  conn.next_id = conn.next_id.wrapping_add(1).max(1);
  let mut name = service.as_bytes().to_vec();
  name.push(0);
  conn.send(Packet { cmd: A_OPEN, arg0: local, arg1: 0, data: name }).await?;
  let remote = loop {
    let p = conn.recv(Duration::from_secs(10)).await?;
    match p.cmd {
      A_OKAY if p.arg1 == local => break p.arg0,
      A_CLSE if p.arg1 == local => return Err("ADB_SERVICE_REFUSED".into()),
      _ => {}
    }
  };
  Ok(StreamConn { conn, local, remote, inbox: Default::default(), closed: false })
}

/// Buka koneksi baru lalu satu layanan (`exec:...`, `sync:`, `localabstract:...`).
pub async fn open_stream(address: &str, key: &RsaPrivateKey, service: &str) -> Result<StreamConn, String> {
  open_on(open_link(address, key).await?, service).await
}

impl StreamConn {
  /// Batas aman satu WRTE (payload perangkat, maksimum 64 KiB).
  pub fn chunk_size(&self) -> usize {
    (self.conn.max_payload as usize).clamp(1024, 64 * 1024)
  }

  pub fn is_closed(&self) -> bool {
    self.closed
  }

  /// Kirim data; tiap WRTE menunggu OKAY (aturan alir adb). Data masuk selama menunggu disimpan.
  pub async fn write(&mut self, data: &[u8]) -> Result<(), String> {
    if self.closed {
      return Err("ADB_STREAM_CLOSED".into());
    }
    let step = self.chunk_size();
    for part in data.chunks(step) {
      self.conn.send(Packet { cmd: A_WRTE, arg0: self.local, arg1: self.remote, data: part.to_vec() }).await?;
      loop {
        let p = self.conn.recv(Duration::from_secs(10)).await?;
        if p.arg1 != self.local {
          continue;
        }
        match p.cmd {
          A_OKAY => break,
          A_WRTE => {
            self.inbox.push_back(p.data);
            self.conn.send(Packet { cmd: A_OKAY, arg0: self.local, arg1: self.remote, data: vec![] }).await?;
          }
          A_CLSE => {
            self.closed = true;
            return Err("ADB_STREAM_CLOSED".into());
          }
          _ => {}
        }
      }
    }
    Ok(())
  }

  /// Data berikutnya; `Ok(None)` bila perangkat menutup stream. `ADB_TIMEOUT` bila `wait` habis.
  pub async fn read(&mut self, wait: Duration) -> Result<Option<Vec<u8>>, String> {
    if let Some(d) = self.inbox.pop_front() {
      return Ok(Some(d));
    }
    if self.closed {
      return Ok(None);
    }
    loop {
      let p = self.conn.recv(wait).await?;
      if p.arg1 != self.local {
        continue;
      }
      match p.cmd {
        A_WRTE => {
          self.conn.send(Packet { cmd: A_OKAY, arg0: self.local, arg1: self.remote, data: vec![] }).await?;
          return Ok(Some(p.data));
        }
        A_CLSE => {
          self.closed = true;
          let _ = self.conn.send(Packet { cmd: A_CLSE, arg0: self.local, arg1: self.remote, data: vec![] }).await;
          return Ok(None);
        }
        _ => {}
      }
    }
  }

  /// Baca sampai perangkat menutup stream (maks `cap` byte).
  pub async fn read_to_end(&mut self, cap: usize, wait: Duration) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(d) = self.read(wait).await? {
      if out.len() + d.len() > cap {
        return Err("ADB_OUTPUT_TOO_LARGE".into());
      }
      out.extend_from_slice(&d);
    }
    Ok(out)
  }

  /// Tutup stream ini dan buka layanan lain di koneksi yang sama (menghemat jabat tangan TLS).
  pub async fn reopen(mut self, service: &str) -> Result<StreamConn, String> {
    if !self.closed {
      self.close().await;
    }
    open_on(self.conn, service).await
  }

  pub async fn close(&mut self) {
    if !self.closed {
      self.closed = true;
      let _ = self.conn.send(Packet { cmd: A_CLSE, arg0: self.local, arg1: self.remote, data: vec![] }).await;
    }
  }

  /// Putus TCP/TLS sepenuhnya.
  pub async fn shutdown(mut self) {
    self.close().await;
    let _ = self.conn.stream.shutdown().await;
  }
}

#[cfg(test)]
mod stats_tests {
  use super::*;

  const SAMPLE: &str = "MemTotal:        5765432 kB\nMemFree:          200000 kB\nMemAvailable:    3600000 kB\nBuffers: 1 kB\n@@SINAPS@@\n2.47 1.90 1.50 3/1234 5678\n@@SINAPS@@\n0-7\n@@SINAPS@@\nFilesystem      1K-blocks     Used Available Use% Mounted on\n/dev/block/dm-6 113000000 60000000  53000000  54% /data\n";

  #[test]
  fn parses_full_sample() {
    let s = parse_stats(SAMPLE);
    assert_eq!(s.mem_total_kb, Some(5_765_432));
    assert_eq!(s.mem_available_kb, Some(3_600_000));
    assert_eq!(s.load1, Some(2.47));
    assert_eq!(s.cores, Some(8));
    assert_eq!((s.disk_total_kb, s.disk_used_kb, s.disk_available_kb), (Some(113_000_000), Some(60_000_000), Some(53_000_000)));
  }

  #[test]
  fn df_wrapped_and_garbage() {
    let wrapped = "Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/bootdevice/by-name/userdata\n  1000 400 600 40% /data\n";
    assert_eq!(parse_df(wrapped), Some((1000, 400, 600)));
    assert_eq!(parse_df("df: /data: Permission denied\n"), None);
    assert_eq!(parse_df(""), None);
  }

  #[test]
  fn cpus_and_missing_parts() {
    assert_eq!(count_cpus("0"), Some(1));
    assert_eq!(count_cpus("0-3,6-7\n"), Some(6));
    assert_eq!(count_cpus("x"), None);
    assert_eq!(count_cpus("3-1"), None);
    let s = parse_stats("cat: /proc/meminfo: Permission denied\n");
    assert_eq!(s, DeviceStats::default());
    assert!(stats_command().starts_with("exec:"));
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::OnceLock;

  fn test_key() -> &'static RsaPrivateKey {
    static K: OnceLock<RsaPrivateKey> = OnceLock::new();
    K.get_or_init(|| generate_key().unwrap())
  }

  #[test]
  fn packet_roundtrip_and_magic() {
    let p = Packet { cmd: A_OPEN, arg0: 7, arg1: 0, data: b"exec:wm size\0".to_vec() };
    let raw = encode_packet(&p);
    assert_eq!(raw.len(), 24 + p.data.len());
    let hdr: [u8; 24] = raw[..24].try_into().unwrap();
    let h = decode_header(&hdr).unwrap();
    assert_eq!((h.cmd, h.arg0, h.arg1, h.len), (A_OPEN, 7, 0, p.data.len() as u32));
    assert_eq!(h.checksum, checksum(&p.data));
    assert!(checksum_ok(&h, &raw[24..], 0));
    // magic rusak
    let mut bad = hdr;
    bad[20] ^= 1;
    assert!(decode_header(&bad).is_err());
    // payload terlalu besar
    let big = Packet { cmd: A_WRTE, arg0: 1, arg1: 2, data: vec![] };
    let mut raw2: [u8; 24] = encode_packet(&big)[..24].try_into().unwrap();
    raw2[12..16].copy_from_slice(&(MAX_INCOMING + 1).to_le_bytes());
    assert!(decode_header(&raw2).is_err());
  }

  #[test]
  fn cnxn_bytes_match_adb_layout() {
    let raw = encode_packet(&Packet { cmd: A_CNXN, arg0: A_VERSION, arg1: MAX_PAYLOAD, data: b"host::\0".to_vec() });
    assert_eq!(&raw[0..4], b"CNXN");
    assert_eq!(&raw[4..8], &[0x01, 0x00, 0x00, 0x01]);
    assert_eq!(&raw[20..24], &(A_CNXN ^ 0xffff_ffff).to_le_bytes());
    assert_eq!(&raw[24..], b"host::\0");
    assert_eq!(&encode_packet(&Packet { cmd: A_OKAY, arg0: 0, arg1: 0, data: vec![] })[0..4], b"OKAY");
    assert_eq!(&encode_packet(&Packet { cmd: A_STLS, arg0: 0, arg1: 0, data: vec![] })[0..4], b"STLS");
  }

  #[test]
  fn checksum_skipped_for_new_peers() {
    let h = Header { cmd: A_WRTE, arg0: 1, arg1: 2, len: 3, checksum: 0 };
    assert!(checksum_ok(&h, b"abc", A_VERSION));
    assert!(!checksum_ok(&h, b"abc", 0x0100_0000));
    assert_eq!(checksum(b"abc"), 97 + 98 + 99);
  }

  #[test]
  fn auth_checksum_zero_accepted_before_cnxn() {
    // Regresi 18 Des 2026: adbd modern mengirim AUTH token dengan checksum 0 sebelum CNXN
    // perangkat, saat peer_version masih 0. Menolaknya membunuh handshake sebelum dialog
    // "Izinkan USB debugging?" sempat muncul.
    let token = [7u8; 20];
    let h = Header { cmd: A_AUTH, arg0: AUTH_TOKEN, arg1: 0, len: 20, checksum: 0 };
    assert!(checksum_ok(&h, &token, 0));
    // Checksum bukan-nol yang salah tetap ditolak walau versi peer belum diketahui.
    let bad = Header { checksum: 12345, ..h };
    assert!(!checksum_ok(&bad, &token, 0));
    // Peer lama yang versinya sudah diketahui tetap dituntut checksum cocok.
    assert!(!checksum_ok(&h, &token, 0x0100_0000));
  }

  #[test]
  fn inverse_mod_2_32_works() {
    for a in [1u32, 3, 5, 0xffff_ffff, 0x1234_5679, 0x8000_0001] {
      assert_eq!(a.wrapping_mul(inverse_mod_2_32(a)), 1, "a={a:#x}");
    }
  }

  #[test]
  fn pubkey_blob_layout() {
    let key = test_key();
    let public = key.to_public_key();
    let blob = adb_pubkey_blob(public.n(), 65537).unwrap();
    assert_eq!(blob.len(), PUBKEY_BLOB_LEN);
    assert_eq!(PUBKEY_BLOB_LEN, 524);
    let word = |i: usize| u32::from_le_bytes(blob[i..i + 4].try_into().unwrap());
    assert_eq!(word(0), 64);
    // n0inv * n[0] == -1 mod 2^32
    assert_eq!(word(4).wrapping_mul(word(8)), 0xffff_ffff);
    // n kembali utuh dari kata little-endian
    assert_eq!(BigUint::from_bytes_le(&blob[8..8 + 256]), *public.n());
    // rr == 2^4096 mod n
    let rr = BigUint::from_bytes_le(&blob[264..264 + 256]);
    assert_eq!(rr, (BigUint::from(1u8) << 4096) % public.n());
    assert_eq!(word(520), 65537);
    let s = adb_pubkey_string(&public).unwrap();
    let (b64, name) = s.split_once(' ').unwrap();
    assert_eq!(name, KEY_NAME);
    assert_eq!(B64.decode(b64).unwrap(), blob);
    assert_eq!(pubkey_fingerprint(&public).unwrap().len(), 8 * 3 - 1);
  }

  #[test]
  fn token_signature_verifies_as_sha1_pkcs1() {
    let key = test_key();
    let token: Vec<u8> = (0u8..20).collect();
    let sig = sign_token(key, &token).unwrap();
    assert_eq!(sig.len(), 256);
    key.to_public_key().verify(Pkcs1v15Sign::new::<Sha1>(), &token, &sig).unwrap();
    // Struktur EMSA-PKCS1-v1_5 dengan DigestInfo SHA-1 (sama dengan RSA_sign(NID_sha1) di adb).
    let m = BigUint::from_bytes_be(&sig).modpow(&BigUint::from(65537u32), key.n());
    let mut em = m.to_bytes_be();
    while em.len() < 255 {
      em.insert(0, 0);
    }
    assert_eq!(em[0], 0x01);
    let digest_info: [u8; 15] = [0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14];
    assert_eq!(&em[em.len() - 35..em.len() - 20], &digest_info);
    assert_eq!(&em[em.len() - 20..], &token[..]);
    assert!(sign_token(key, &[0u8; 19]).is_err());
  }

  /// Cocokkan byte-per-byte dengan `adb keygen` resmi bila ADB_REF_DIR berisi k.der (PKCS#8) + k.pub.
  #[test]
  fn pubkey_matches_official_adb_keygen() {
    let Ok(dir) = std::env::var("ADB_REF_DIR") else { return };
    let der = std::fs::read(format!("{dir}/k.der")).unwrap();
    let official = std::fs::read_to_string(format!("{dir}/k.pub")).unwrap();
    let ours = adb_pubkey_string(&key_from_der(&der).unwrap().to_public_key()).unwrap();
    assert_eq!(ours.split(' ').next(), official.split(' ').next());
  }

  /// Perintah Tauri async butuh future yang Send.
  #[test]
  fn futures_are_send() {
    fn is_send<T: Send>(_: T) {}
    is_send(connect("127.0.0.1:1", test_key(), None));
    is_send(screencap("127.0.0.1:1"));
    is_send(input("127.0.0.1:1", InputAction::Key { key: "back".into() }));
    is_send(disconnect("127.0.0.1:1"));
  }

  #[test]
  fn key_der_roundtrip() {
    let key = test_key();
    let der = key_to_der(key).unwrap();
    let back = key_from_der(&der).unwrap();
    assert_eq!(back.n(), key.n());
    assert!(key_from_der(b"not a key").is_err());
  }

  #[test]
  fn address_normalization() {
    assert_eq!(normalize_address("100.88.202.60:5555").unwrap(), "100.88.202.60:5555");
    assert_eq!(normalize_address(" 100.88.202.60 ").unwrap(), "100.88.202.60:5555");
    assert_eq!(normalize_address("adb://mi9se.tail1234.ts.net:5037").unwrap(), "mi9se.tail1234.ts.net:5037");
    assert_eq!(normalize_address("[fd7a:115c::1]:5555").unwrap(), "[fd7a:115c::1]:5555");
    assert_eq!(normalize_address("[fd7a:115c::1]").unwrap(), "[fd7a:115c::1]:5555");
    assert_eq!(normalize_address("relay:mi9se").unwrap(), "relay:mi9se");
    assert_eq!(normalize_address(" relay:mi-9se ").unwrap(), "relay:mi-9se");
    for bad in ["", "http://1.2.3.4:5555", "1.2.3.4:0", "1.2.3.4:99999", "a b:1", "host/x", "fd7a::1", "u@h:1", "1.2.3.4:abc", "relay:", "relay:a b", "relay:a/b"] {
      assert!(normalize_address(bad).is_err(), "{bad}");
    }
  }

  #[test]
  fn wm_size_parser() {
    assert_eq!(parse_wm_size("Physical size: 1080x2340\n"), Some((1080, 2340)));
    assert_eq!(parse_wm_size("Physical size: 1080x2340\r\nOverride size: 720x1560\r\n"), Some((720, 1560)));
    assert_eq!(parse_wm_size("garbage"), None);
    assert_eq!(parse_wm_size("Physical size: 0x10"), None);
  }

  fn fake_png(w: u32, h: u32) -> Vec<u8> {
    let mut v = PNG_SIG.to_vec();
    v.extend_from_slice(&13u32.to_be_bytes());
    v.extend_from_slice(b"IHDR");
    v.extend_from_slice(&w.to_be_bytes());
    v.extend_from_slice(&h.to_be_bytes());
    v.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    v
  }

  #[test]
  fn png_parsing() {
    let png = fake_png(1080, 2340);
    assert_eq!(png_size(&png), Some((1080, 2340)));
    let mut noisy = b"WARNING: linker: something\n".to_vec();
    noisy.extend_from_slice(&png);
    let got = extract_png(&noisy).unwrap();
    assert_eq!(got, &png[..]);
    assert!(extract_png(b"screencap: error").is_none());
    assert_eq!(png_size(&fake_png(0, 10)), None);
  }

  #[test]
  fn coordinate_scaling() {
    assert_eq!(scale_point(0.0, 0.0, (1080, 2340)).unwrap(), (0, 0));
    assert_eq!(scale_point(1.0, 1.0, (1080, 2340)).unwrap(), (1079, 2339));
    assert_eq!(scale_point(0.5, 0.25, (1080, 2340)).unwrap(), (540, 585));
    assert_eq!(scale_point(-3.0, 9.0, (100, 200)).unwrap(), (0, 199));
    assert!(scale_point(f64::NAN, 0.0, (100, 200)).is_err());
  }

  #[test]
  fn input_text_escaping() {
    assert_eq!(escape_input_text("halo dunia").unwrap(), "'halo%sdunia'");
    assert_eq!(escape_input_text("it's").unwrap(), "'it'\\''s'");
    assert_eq!(escape_input_text("a;rm -rf $HOME`x`").unwrap(), "'a;rm%s-rf%s$HOME`x`'");
    assert!(escape_input_text("").is_err());
    assert!(escape_input_text("héllo").is_err());
    assert!(escape_input_text("a\nb").is_err());
  }

  #[test]
  fn input_commands() {
    let size = (1080, 2340);
    let tap: InputAction = serde_json::from_str(r#"{"kind":"tap","x":0.5,"y":0.5}"#).unwrap();
    assert_eq!(input_command(&tap, size).unwrap(), "exec:input tap 540 1170");
    let swipe: InputAction =
      serde_json::from_str(r#"{"kind":"swipe","x1":0.5,"y1":0.9,"x2":0.5,"y2":0.1,"durationMs":10}"#).unwrap();
    assert_eq!(input_command(&swipe, size).unwrap(), "exec:input swipe 540 2105 540 234 50");
    let key: InputAction = serde_json::from_str(r#"{"kind":"key","key":"recents"}"#).unwrap();
    assert_eq!(input_command(&key, size).unwrap(), "exec:input keyevent 187");
    let bad: InputAction = serde_json::from_str(r#"{"kind":"key","key":"power"}"#).unwrap();
    assert!(input_command(&bad, size).is_err());
    let text: InputAction = serde_json::from_str(r#"{"kind":"text","text":"ok go"}"#).unwrap();
    assert_eq!(input_command(&text, size).unwrap(), "exec:input text 'ok%sgo'");
  }

  /// Uji ujung-ke-ujung jabat tangan + layanan melawan adbd tiruan lokal (127.0.0.1), bukan perangkat nyata.
  #[tokio::test]
  async fn handshake_and_service_against_fake_adbd() {
    use tokio::net::TcpListener;
    let key = test_key().clone();
    let public = key.to_public_key();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let png = fake_png(720, 1600);
    let png_for_server = png.clone();
    let server = tokio::spawn(async move {
      let (stream, _) = listener.accept().await.unwrap();
      let mut c = Conn { stream: Io::Plain(stream), peer_version: A_VERSION, next_id: 1, address: "127.0.0.1:5555".into(), tls: false, relay: false, max_payload: 4096 };
      let p = c.recv(Duration::from_secs(5)).await.unwrap();
      assert_eq!(p.cmd, A_CNXN);
      let token = [9u8; 20];
      // adbd modern mengirim checksum 0 (termasuk AUTH sebelum CNXN perangkat);
      // tiruan ini harus sama, kalau tidak regresi checksum 18 Des 2026 tidak tertangkap.
      async fn send_zero_checksum(c: &mut Conn, p: Packet) {
        let mut raw = encode_packet(&p);
        raw[16..20].copy_from_slice(&0u32.to_le_bytes());
        c.stream.write_all(&raw).await.unwrap();
      }
      send_zero_checksum(&mut c, Packet { cmd: A_AUTH, arg0: AUTH_TOKEN, arg1: 0, data: token.to_vec() }).await;
      let sig = c.recv(Duration::from_secs(5)).await.unwrap();
      assert_eq!((sig.cmd, sig.arg0), (A_AUTH, AUTH_SIGNATURE));
      // Pura-pura kunci belum dikenal: minta kunci publik.
      send_zero_checksum(&mut c, Packet { cmd: A_AUTH, arg0: AUTH_TOKEN, arg1: 0, data: token.to_vec() }).await;
      let pk = c.recv(Duration::from_secs(5)).await.unwrap();
      assert_eq!((pk.cmd, pk.arg0), (A_AUTH, AUTH_RSAPUBLICKEY));
      assert_eq!(*pk.data.last().unwrap(), 0);
      public.verify(Pkcs1v15Sign::new::<Sha1>(), &token, &sig.data).unwrap();
      c.send(Packet { cmd: A_CNXN, arg0: A_VERSION, arg1: MAX_PAYLOAD, data: b"device::ro.product.model=Fake;\0".to_vec() })
        .await
        .unwrap();
      // Layani tiga stream: wm size, screencap (dipecah 2 WRTE), input tap.
      let mut served = Vec::new();
      for _ in 0..3 {
        let open = c.recv(Duration::from_secs(5)).await.unwrap();
        assert_eq!(open.cmd, A_OPEN);
        let svc = String::from_utf8_lossy(&open.data).trim_end_matches('\0').to_string();
        let local = open.arg0;
        let remote = 100 + local;
        c.send(Packet { cmd: A_OKAY, arg0: remote, arg1: local, data: vec![] }).await.unwrap();
        let body: Vec<u8> = match svc.as_str() {
          "exec:wm size" => b"Physical size: 1080x2400\n".to_vec(),
          "exec:screencap -p" => png_for_server.clone(),
          _ => vec![],
        };
        for chunk in body.chunks(10) {
          c.send(Packet { cmd: A_WRTE, arg0: remote, arg1: local, data: chunk.to_vec() }).await.unwrap();
          let ack = c.recv(Duration::from_secs(5)).await.unwrap();
          assert_eq!((ack.cmd, ack.arg0, ack.arg1), (A_OKAY, local, remote));
        }
        c.send(Packet { cmd: A_CLSE, arg0: remote, arg1: local, data: vec![] }).await.unwrap();
        let cl = c.recv(Duration::from_secs(5)).await.unwrap();
        assert_eq!(cl.cmd, A_CLSE);
        served.push(svc);
      }
      served
    });
    let info = connect(&addr, &key, None).await.unwrap();
    assert_eq!(info.banner, "device::ro.product.model=Fake;");
    assert_eq!((info.width, info.height), (Some(1080), Some(2400)));
    let frame = screencap(&addr).await.unwrap();
    assert_eq!((frame.width, frame.height), (720, 1600));
    assert_eq!(B64.decode(frame.png_base64).unwrap(), png);
    // Setelah frame, skala ikut ukuran PNG (720x1600), bukan wm size.
    input(&addr, InputAction::Tap { x: 1.0, y: 0.0 }).await.unwrap();
    let served = server.await.unwrap();
    assert_eq!(served, vec!["exec:wm size", "exec:screencap -p", "exec:input tap 719 0"]);
    disconnect(&addr).await;
    assert_eq!(screencap(&addr).await.unwrap_err(), "ADB_NOT_CONNECTED");
  }

  #[tokio::test]
  async fn stls_reply_then_tls_attempt() {
    use tokio::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let got = tokio::spawn(async move {
      let (stream, _) = listener.accept().await.unwrap();
      let mut c = Conn { stream: Io::Plain(stream), peer_version: A_VERSION, next_id: 1, address: "127.0.0.1:5555".into(), tls: false, relay: false, max_payload: 4096 };
      let _ = c.recv(Duration::from_secs(5)).await.unwrap();
      c.send(Packet { cmd: A_STLS, arg0: A_STLS_VERSION, arg1: 0, data: vec![] }).await.unwrap();
      // Host harus membalas STLS (versi 0x01000000) sebelum memulai TLS; lalu kita putus.
      let reply = c.recv(Duration::from_secs(5)).await.unwrap();
      (reply.cmd, reply.arg0)
    });
    let err = connect(&addr, test_key(), None).await.unwrap_err();
    assert_eq!(got.await.unwrap(), (A_STLS, A_STLS_VERSION));
    assert!(err.starts_with("ADB_TLS_"), "{err}");
  }
}
