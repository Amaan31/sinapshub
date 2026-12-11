//! Sinaps Hub Gelombang G: klien SSH (russh, backend ring) untuk terminal di tab Perangkat dan untuk
//! agen yang menjalankan perintah di mesin pinjaman.
//!
//! - Kunci app Ed25519: kunci privat disimpan terenkripsi (sinaps_secrets, AES-256-GCM) di
//!   `ssh-key-ed25519.enc`; tidak pernah keluar dari Rust. Yang ditampilkan hanya kunci publik
//!   OpenSSH + sidik jari SHA256.
//! - Password: hanya dipakai saat koneksi (dikirim frontend dari brankas PIN), tidak disimpan di sini.
//! - Kunci host: TOFU per `host:port` di `ssh-known-hosts.json`. Belum dikenal → `SSH_HOSTKEY_UNKNOWN`
//!   (UI minta Amaan memeriksa sidik jari). Berubah → `SSH_HOSTKEY_CHANGED` dan hanya bisa diganti
//!   lewat `trust_host(.., replace=true)`.
//! - Algoritme yang aktif (sengaja minimal): kex curve25519-sha256, host key & kunci user ssh-ed25519,
//!   cipher chacha20-poly1305 / aes-gcm / aes-ctr. Server yang hanya punya host key RSA/ECDSA belum
//!   didukung (OpenSSH bawaan Ubuntu selalu membuat host key Ed25519).
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use russh::client;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect, Sig};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify};

pub const KEY_FILE: &str = "ssh-key-ed25519.enc";
pub const HOSTS_FILE: &str = "ssh-known-hosts.json";
pub const KEY_COMMENT: &str = "sinaps@hub";
pub const DEFAULT_TIMEOUT_MS: u64 = 60_000;
pub const MAX_TIMEOUT_MS: u64 = 30 * 60_000;
pub const DEFAULT_MAX_OUTPUT: usize = 64 * 1024;
pub const MAX_OUTPUT: usize = 1024 * 1024;
pub const MAX_SHELLS: usize = 4;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init(app_data_dir: &Path) {
  let _ = DATA_DIR.set(app_data_dir.to_path_buf());
}

pub fn data_dir() -> Result<&'static Path, String> {
  DATA_DIR.get().map(|p| p.as_path()).ok_or_else(|| "SSH_NOT_READY".to_string())
}

fn write_private(path: &Path, content: &[u8]) -> Result<(), String> {
  let tmp = path.with_extension("tmp");
  let mut opts = std::fs::OpenOptions::new();
  opts.write(true).create(true).truncate(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.mode(0o600);
  }
  {
    use std::io::Write;
    let mut f = opts.open(&tmp).map_err(|e| format!("SSH_WRITE: {e}"))?;
    f.write_all(content).and_then(|_| f.sync_all()).map_err(|e| format!("SSH_WRITE: {e}"))?;
  }
  std::fs::rename(&tmp, path).map_err(|e| format!("SSH_WRITE: {e}"))
}

// ------------------------------------------------------------------------------------------------
// Kunci app
// ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
  pub exists: bool,
  pub public_key: Option<String>,
  pub fingerprint: Option<String>,
  pub error: Option<String>,
}

pub fn fingerprint(key: &PublicKey) -> String {
  key.fingerprint(HashAlg::Sha256).to_string()
}

pub fn public_openssh(key: &PrivateKey) -> Result<String, String> {
  let mut public = key.public_key().clone();
  public.set_comment(KEY_COMMENT);
  public.to_openssh().map_err(|e| format!("SSH_KEY_INVALID: {e}"))
}

pub fn generate_key() -> Result<PrivateKey, String> {
  use rand::RngCore;
  let mut seed = [0u8; 32];
  rand::rngs::OsRng.fill_bytes(&mut seed);
  let mut key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
  seed.fill(0);
  key.set_comment(KEY_COMMENT);
  Ok(key)
}

fn key_path(dir: &Path) -> PathBuf {
  dir.join(KEY_FILE)
}

fn store_path(dir: &Path) -> PathBuf {
  // Sama dengan sinaps_adb: key AES ada di samping accounts.json (`.sinaps-secrets.key`).
  dir.join("accounts.json")
}

pub fn read_key_in(dir: &Path) -> Result<Option<PrivateKey>, String> {
  let sealed = match std::fs::read_to_string(key_path(dir)) {
    Ok(s) => s,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(e) => return Err(format!("SSH_KEY_READ: {e}")),
  };
  let pem = crate::sinaps_secrets::open_text(&store_path(dir), sealed.trim()).ok_or_else(|| "SSH_KEY_LOCKED".to_string())?;
  PrivateKey::from_openssh(pem.as_bytes()).map(Some).map_err(|_| "SSH_KEY_INVALID".to_string())
}

pub fn create_key_in(dir: &Path) -> Result<PrivateKey, String> {
  // Satu pembuatan kunci pada satu waktu: dua panggilan bersamaan tidak boleh menghasilkan dua
  // kunci berbeda (yang kalah menimpa kunci yang sudah dipasang di authorized_keys).
  static CREATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
  let _guard = CREATE.lock().unwrap_or_else(|p| p.into_inner());
  if let Some(k) = read_key_in(dir)? {
    return Ok(k);
  }
  let key = generate_key()?;
  let pem = key.to_openssh(russh::keys::ssh_key::LineEnding::LF).map_err(|e| format!("SSH_KEY_INVALID: {e}"))?;
  let sealed = crate::sinaps_secrets::seal_text(&store_path(dir), pem.as_str())?;
  std::fs::create_dir_all(dir).map_err(|e| format!("SSH_WRITE: {e}"))?;
  write_private(&key_path(dir), sealed.as_bytes())?;
  Ok(key)
}

pub fn key_status_in(dir: &Path) -> KeyStatus {
  match read_key_in(dir) {
    Ok(Some(k)) => KeyStatus {
      exists: true,
      public_key: public_openssh(&k).ok(),
      fingerprint: Some(fingerprint(k.public_key())),
      error: None,
    },
    Ok(None) => KeyStatus::default(),
    Err(e) => KeyStatus { exists: true, error: Some(e), ..Default::default() },
  }
}

pub fn delete_key_in(dir: &Path) -> Result<(), String> {
  match std::fs::remove_file(key_path(dir)) {
    Ok(()) => Ok(()),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(e) => Err(format!("SSH_WRITE: {e}")),
  }
}

// ------------------------------------------------------------------------------------------------
// Kunci host (TOFU)
// ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostEntry {
  pub fingerprint: String,
  pub algorithm: String,
  pub trusted_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct HostsFile {
  #[serde(default)]
  entries: BTreeMap<String, HostEntry>,
}

pub fn host_id(host: &str, port: u16) -> String {
  let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
  if h.contains(':') {
    format!("[{h}]:{port}")
  } else {
    format!("{h}:{port}")
  }
}

fn hosts_lock() -> &'static StdMutex<()> {
  static L: OnceLock<StdMutex<()>> = OnceLock::new();
  L.get_or_init(|| StdMutex::new(()))
}

fn read_hosts(dir: &Path) -> HostsFile {
  std::fs::read_to_string(dir.join(HOSTS_FILE))
    .ok()
    .and_then(|s| serde_json::from_str(&s).ok())
    .unwrap_or_default()
}

pub fn known_host(dir: &Path, id: &str) -> Option<HostEntry> {
  let _g = hosts_lock().lock().unwrap_or_else(|e| e.into_inner());
  read_hosts(dir).entries.get(id).cloned()
}

/// Simpan sidik jari host. Bila sudah ada sidik lain dan `replace` false → `SSH_HOSTKEY_CHANGED`.
pub fn trust_host(dir: &Path, id: &str, fingerprint: &str, algorithm: &str, replace: bool, now_ms: u64) -> Result<(), String> {
  if !fingerprint.starts_with("SHA256:") || fingerprint.len() < 20 {
    return Err("SSH_BAD_INPUT: fingerprint".into());
  }
  let _g = hosts_lock().lock().unwrap_or_else(|e| e.into_inner());
  let mut f = read_hosts(dir);
  if let Some(old) = f.entries.get(id) {
    if old.fingerprint != fingerprint && !replace {
      return Err(format!("SSH_HOSTKEY_CHANGED: old={} new={}", old.fingerprint, fingerprint));
    }
  }
  f.entries.insert(id.to_string(), HostEntry { fingerprint: fingerprint.into(), algorithm: algorithm.into(), trusted_at: now_ms });
  std::fs::create_dir_all(dir).map_err(|e| format!("SSH_WRITE: {e}"))?;
  write_private(&dir.join(HOSTS_FILE), serde_json::to_string_pretty(&f).unwrap_or_default().as_bytes())
}

pub fn forget_host(dir: &Path, id: &str) -> Result<bool, String> {
  let _g = hosts_lock().lock().unwrap_or_else(|e| e.into_inner());
  let mut f = read_hosts(dir);
  let had = f.entries.remove(id).is_some();
  if had {
    write_private(&dir.join(HOSTS_FILE), serde_json::to_string_pretty(&f).unwrap_or_default().as_bytes())?;
  }
  Ok(had)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyCheck {
  /// "trusted" | "unknown" | "changed"
  pub status: String,
  pub host_id: String,
  pub fingerprint: String,
  pub algorithm: String,
  pub old_fingerprint: Option<String>,
}

// ------------------------------------------------------------------------------------------------
// Koneksi
// ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Target {
  pub host: String,
  pub port: u16,
  pub user: String,
}

pub enum Auth {
  AppKey(Arc<PrivateKey>),
  Password(String),
  /// Hanya tukar kunci (untuk memeriksa kunci host), tanpa login.
  None,
}

#[derive(Default)]
struct Seen {
  fingerprint: String,
  algorithm: String,
}

pub struct ClientHandler {
  expected: Option<String>,
  seen: Arc<StdMutex<Seen>>,
  accept_any: bool,
}

impl client::Handler for ClientHandler {
  type Error = russh::Error;

  async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
    let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
      return Ok(false);
    };
    let fp = fingerprint(key);
    let ok = self.accept_any || self.expected.as_deref() == Some(fp.as_str());
    if let Ok(mut s) = self.seen.lock() {
      s.fingerprint = fp;
      s.algorithm = key.algorithm().as_str().to_string();
    }
    Ok(ok)
  }
}

pub type Session = client::Handle<ClientHandler>;

fn client_config() -> Arc<client::Config> {
  Arc::new(client::Config {
    inactivity_timeout: Some(Duration::from_secs(3600)),
    keepalive_interval: Some(Duration::from_secs(20)),
    keepalive_max: 3,
    nodelay: true,
    ..Default::default()
  })
}

async fn raw_connect(dir: &Path, t: &Target, accept_any: bool) -> Result<(Session, String, String), String> {
  if t.host.trim().is_empty() || t.port == 0 {
    return Err("SSH_BAD_INPUT: host/port".into());
  }
  let id = host_id(&t.host, t.port);
  let expected = known_host(dir, &id).map(|e| e.fingerprint);
  let seen = Arc::new(StdMutex::new(Seen::default()));
  let handler = ClientHandler { expected: expected.clone(), seen: seen.clone(), accept_any };
  let addr = (t.host.trim().trim_start_matches('[').trim_end_matches(']').to_string(), t.port);
  let res = tokio::time::timeout(CONNECT_TIMEOUT, client::connect(client_config(), addr, handler)).await;
  let (fp, algo) = seen.lock().map(|s| (s.fingerprint.clone(), s.algorithm.clone())).unwrap_or_default();
  match res {
    Err(_) => Err("SSH_CONNECT_TIMEOUT".into()),
    Ok(Ok(h)) => Ok((h, fp, algo)),
    Ok(Err(e)) => {
      if !fp.is_empty() && !accept_any && expected.as_deref() != Some(fp.as_str()) {
        return Err(match expected {
          Some(old) => format!("SSH_HOSTKEY_CHANGED: old={old} new={fp}"),
          None => format!("SSH_HOSTKEY_UNKNOWN: {fp} {algo}"),
        });
      }
      Err(match e {
        russh::Error::IO(io) => format!("SSH_CONNECT_FAILED: {io}"),
        russh::Error::NoCommonAlgo { kind, .. } => format!("SSH_NO_COMMON_ALGO: {kind:?}"),
        other => format!("SSH_CONNECT_FAILED: {other}"),
      })
    }
  }
}

/// Lihat kunci host server tanpa login.
pub async fn check_host(dir: &Path, host: &str, port: u16) -> Result<HostKeyCheck, String> {
  let t = Target { host: host.into(), port, user: String::new() };
  let id = host_id(host, port);
  let known = known_host(dir, &id);
  let (h, fp, algo) = raw_connect(dir, &t, true).await?;
  let _ = h.disconnect(Disconnect::ByApplication, "", "en").await;
  let status = match &known {
    Some(k) if k.fingerprint == fp => "trusted",
    Some(_) => "changed",
    None => "unknown",
  };
  Ok(HostKeyCheck { status: status.into(), host_id: id, fingerprint: fp, algorithm: algo, old_fingerprint: known.map(|k| k.fingerprint) })
}

/// Sambung + login. Kunci host harus sudah dipercaya.
pub async fn connect(dir: &Path, t: &Target, auth: &Auth) -> Result<Session, String> {
  if t.user.trim().is_empty() {
    return Err("SSH_BAD_INPUT: user".into());
  }
  let (mut h, _, _) = raw_connect(dir, t, false).await?;
  let res = match auth {
    Auth::AppKey(k) => h.authenticate_publickey(t.user.trim(), PrivateKeyWithHashAlg::new(k.clone(), None)).await,
    Auth::Password(p) => h.authenticate_password(t.user.trim(), p.as_str()).await,
    Auth::None => return Err("SSH_AUTH_FAILED".into()),
  }
  .map_err(|e| format!("SSH_CONNECT_FAILED: {e}"))?;
  if !res.success() {
    let _ = h.disconnect(Disconnect::ByApplication, "", "en").await;
    return Err("SSH_AUTH_FAILED".into());
  }
  Ok(h)
}

// ------------------------------------------------------------------------------------------------
// exec sekali jalan
// ------------------------------------------------------------------------------------------------

/// Pembatalan dari luar (tombol stop / tombol darurat / kunci sementara dilepas).
#[derive(Clone, Default)]
pub struct Cancel(Arc<(AtomicBool, Notify, StdMutex<String>)>);

impl Cancel {
  pub fn new() -> Self {
    Self::default()
  }
  pub fn cancel(&self, reason: &str) {
    if let Ok(mut r) = self.0 .2.lock() {
      if r.is_empty() {
        *r = reason.to_string();
      }
    }
    self.0 .0.store(true, Ordering::SeqCst);
    self.0 .1.notify_waiters();
  }
  pub fn is_cancelled(&self) -> bool {
    self.0 .0.load(Ordering::SeqCst)
  }
  pub fn reason(&self) -> String {
    self.0 .2.lock().map(|r| r.clone()).unwrap_or_default()
  }
  async fn wait(&self) {
    loop {
      let n = self.0 .1.notified();
      if self.is_cancelled() {
        return;
      }
      n.await;
    }
  }
}

pub struct ExecOptions {
  pub timeout_ms: u64,
  pub max_output: usize,
  pub cancel: Cancel,
  /// Dipanggil tiap `tick_every` selama perintah berjalan (heartbeat kunci sementara). false → batalkan.
  pub tick: Option<Box<dyn FnMut() -> bool + Send>>,
  pub tick_every: Duration,
}

impl Default for ExecOptions {
  fn default() -> Self {
    Self { timeout_ms: DEFAULT_TIMEOUT_MS, max_output: DEFAULT_MAX_OUTPUT, cancel: Cancel::new(), tick: None, tick_every: Duration::from_secs(20) }
  }
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
  pub exit_code: Option<i64>,
  pub exit_signal: Option<String>,
  pub stdout: String,
  pub stderr: String,
  pub truncated: bool,
  pub timed_out: bool,
  pub cancelled: bool,
  pub cancel_reason: Option<String>,
  /// Sinyal TERM/KILL sudah dikirim ke server saat dibatalkan (server boleh mengabaikannya).
  pub signal_sent: bool,
  pub duration_ms: u64,
}

fn push_capped(buf: &mut Vec<u8>, data: &[u8], cap: usize, truncated: &mut bool) {
  let room = cap.saturating_sub(buf.len());
  if data.len() > room {
    *truncated = true;
  }
  buf.extend_from_slice(&data[..data.len().min(room)]);
}

pub fn clamp_timeout(ms: Option<u64>) -> u64 {
  ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(1_000, MAX_TIMEOUT_MS)
}

pub fn clamp_output(bytes: Option<usize>) -> usize {
  bytes.unwrap_or(DEFAULT_MAX_OUTPUT).clamp(1_024, MAX_OUTPUT)
}

/// Jalankan satu perintah pada sesi yang sudah login. Output dibatasi per stream saat streaming
/// (byte, aman untuk data biner/tanpa baris baru); sisa output dibuang tapi tetap dibaca supaya kode
/// keluar terbaca.
pub async fn exec_on(session: &Session, command: &str, mut opts: ExecOptions) -> Result<ExecResult, String> {
  let start = Instant::now();
  let channel = session.channel_open_session().await.map_err(|e| format!("SSH_CHANNEL_FAILED: {e}"))?;
  let (mut rd, wr) = channel.split();
  wr.exec(true, command.as_bytes().to_vec()).await.map_err(|e| format!("SSH_EXEC_FAILED: {e}"))?;
  let mut out = Vec::new();
  let mut err = Vec::new();
  let mut res = ExecResult::default();
  let deadline = tokio::time::Instant::now() + Duration::from_millis(opts.timeout_ms.clamp(1, MAX_TIMEOUT_MS));
  let mut ticker = tokio::time::interval(opts.tick_every.max(Duration::from_millis(50)));
  ticker.tick().await;
  let cancel = opts.cancel.clone();
  let mut stop: Option<&'static str> = None;
  loop {
    tokio::select! {
      msg = rd.wait() => match msg {
        Some(ChannelMsg::Data { data }) => push_capped(&mut out, &data, opts.max_output, &mut res.truncated),
        Some(ChannelMsg::ExtendedData { data, .. }) => push_capped(&mut err, &data, opts.max_output, &mut res.truncated),
        Some(ChannelMsg::ExitStatus { exit_status }) => res.exit_code = Some(i64::from(exit_status)),
        Some(ChannelMsg::ExitSignal { signal_name, .. }) => res.exit_signal = Some(format!("{signal_name:?}")),
        Some(ChannelMsg::Close) | None => break,
        Some(_) => {}
      },
      _ = tokio::time::sleep_until(deadline) => { stop = Some("timeout"); }
      _ = cancel.wait() => { stop = Some("cancel"); }
      _ = ticker.tick() => {
        if let Some(t) = opts.tick.as_mut() {
          if !t() {
            cancel.cancel("lease_lost");
            stop = Some("cancel");
          }
        }
      }
    }
    if let Some(kind) = stop {
      if kind == "timeout" {
        res.timed_out = true;
      } else {
        res.cancelled = true;
        res.cancel_reason = Some(cancel.reason());
      }
      res.signal_sent = wr.signal(Sig::TERM).await.is_ok();
      let _ = wr.signal(Sig::KILL).await;
      let _ = wr.close().await;
      // Beri server sebentar untuk mengirim kode keluar; jangan menunggu lama.
      let _ = tokio::time::timeout(Duration::from_millis(500), async {
        while let Some(m) = rd.wait().await {
          match m {
            ChannelMsg::ExitStatus { exit_status } => res.exit_code = Some(i64::from(exit_status)),
            ChannelMsg::ExitSignal { signal_name, .. } => res.exit_signal = Some(format!("{signal_name:?}")),
            ChannelMsg::Close => break,
            _ => {}
          }
        }
      })
      .await;
      break;
    }
  }
  res.stdout = String::from_utf8_lossy(&out).into_owned();
  res.stderr = String::from_utf8_lossy(&err).into_owned();
  res.duration_ms = start.elapsed().as_millis() as u64;
  Ok(res)
}

pub async fn exec(dir: &Path, t: &Target, auth: &Auth, command: &str, opts: ExecOptions) -> Result<ExecResult, String> {
  let cancel = opts.cancel.clone();
  let session = tokio::select! {
    s = connect(dir, t, auth) => s?,
    _ = cancel.wait() => return Err("SSH_CANCELLED".into()),
  };
  let res = exec_on(&session, command, opts).await;
  let _ = session.disconnect(Disconnect::ByApplication, "", "en").await;
  res
}

// ------------------------------------------------------------------------------------------------
// Sesi interaktif (PTY) untuk terminal
// ------------------------------------------------------------------------------------------------

pub enum ShellEvent {
  Data { session_id: String, data: Vec<u8> },
  Closed { session_id: String, reason: String },
}

pub type ShellSink = Arc<dyn Fn(ShellEvent) + Send + Sync>;

enum ShellCmd {
  Data(Vec<u8>),
  Resize(u32, u32),
  Close,
}

fn shells() -> &'static StdMutex<HashMap<String, mpsc::UnboundedSender<ShellCmd>>> {
  static S: OnceLock<StdMutex<HashMap<String, mpsc::UnboundedSender<ShellCmd>>>> = OnceLock::new();
  S.get_or_init(|| StdMutex::new(HashMap::new()))
}

pub fn shell_count() -> usize {
  shells().lock().map(|m| m.len()).unwrap_or(0)
}

fn clamp_dim(v: u32, max: u32) -> u32 {
  v.clamp(2, max)
}

/// Buka shell interaktif. Output dikirim lewat `sink`; sesi hidup sampai `shell_close` atau server menutup.
pub async fn open_shell(dir: &Path, t: &Target, auth: &Auth, cols: u32, rows: u32, sink: ShellSink) -> Result<String, String> {
  if shell_count() >= MAX_SHELLS {
    return Err("SSH_TOO_MANY_SESSIONS".into());
  }
  let session = connect(dir, t, auth).await?;
  let channel = session.channel_open_session().await.map_err(|e| format!("SSH_CHANNEL_FAILED: {e}"))?;
  let (mut rd, wr) = channel.split();
  wr.request_pty(true, "xterm-256color", clamp_dim(cols, 1000), clamp_dim(rows, 500), 0, 0, &[])
    .await
    .map_err(|e| format!("SSH_PTY_FAILED: {e}"))?;
  wr.request_shell(true).await.map_err(|e| format!("SSH_SHELL_FAILED: {e}"))?;
  let id = uuid::Uuid::new_v4().simple().to_string();
  let (tx, mut rx) = mpsc::unbounded_channel::<ShellCmd>();
  {
    let mut map = shells().lock().map_err(|_| "SSH_INTERNAL".to_string())?;
    if map.len() >= MAX_SHELLS {
      return Err("SSH_TOO_MANY_SESSIONS".into());
    }
    map.insert(id.clone(), tx);
  }
  let sid = id.clone();
  tokio::spawn(async move {
    let reason = loop {
      tokio::select! {
        msg = rd.wait() => match msg {
          Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
            sink(ShellEvent::Data { session_id: sid.clone(), data: data.to_vec() });
          }
          Some(ChannelMsg::ExitStatus { exit_status }) => {
            // Tunggu Close; catat kode keluar sebagai alasan.
            let _ = exit_status;
          }
          Some(ChannelMsg::Close) | None => break "closed_by_server".to_string(),
          Some(_) => {}
        },
        cmd = rx.recv() => match cmd {
          Some(ShellCmd::Data(d)) => {
            if wr.data_bytes(d).await.is_err() {
              break "write_failed".to_string();
            }
          }
          Some(ShellCmd::Resize(c, r)) => { let _ = wr.window_change(clamp_dim(c, 1000), clamp_dim(r, 500), 0, 0).await; }
          Some(ShellCmd::Close) | None => {
            let _ = wr.close().await;
            break "closed".to_string();
          }
        }
      }
    };
    let _ = session.disconnect(Disconnect::ByApplication, "", "en").await;
    if let Ok(mut m) = shells().lock() {
      m.remove(&sid);
    }
    sink(ShellEvent::Closed { session_id: sid, reason });
  });
  Ok(id)
}

fn send_cmd(session_id: &str, cmd: ShellCmd) -> Result<(), String> {
  let map = shells().lock().map_err(|_| "SSH_INTERNAL".to_string())?;
  let tx = map.get(session_id).ok_or_else(|| "SSH_SESSION_NOT_FOUND".to_string())?;
  tx.send(cmd).map_err(|_| "SSH_SESSION_NOT_FOUND".to_string())
}

pub fn shell_write(session_id: &str, data: Vec<u8>) -> Result<(), String> {
  if data.len() > 64 * 1024 {
    return Err("SSH_BAD_INPUT: too much input".into());
  }
  send_cmd(session_id, ShellCmd::Data(data))
}

pub fn shell_resize(session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
  send_cmd(session_id, ShellCmd::Resize(cols, rows))
}

pub fn shell_close(session_id: &str) -> Result<(), String> {
  send_cmd(session_id, ShellCmd::Close)
}

pub fn decode_b64(data: &str) -> Result<Vec<u8>, String> {
  B64.decode(data).map_err(|_| "SSH_BAD_INPUT: base64".to_string())
}

pub fn encode_b64(data: &[u8]) -> String {
  B64.encode(data)
}
