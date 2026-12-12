//! Sinaps Hub Gelombang K: API Muse — akun Muse yang sudah login di Sinaps Hub dilayani sebagai
//! endpoint OpenAI-compatible (disetujui Amaan 12 Des 2026 08:46, revisi 08:47 dan 08:52 WIB).
//!
//! Desain diport dari muse2api (MIT): github.com/czg86389-hub/muse2api (`app.py`: endpoint,
//! prompt gambar/video, antrean paralel, retry sibuk, rotasi akun) dan github.com/www222fff/muse2api
//! (`core/prompt.py` meratakan riwayat pesan, `core/tools.py` emulasi tool calling, `auth/keys.py`
//! API key hash-saja + verifikasi waktu-konstan).
//!
//! Aturan:
//! - Bawaan MATI (satu sakelar di Hub). Dengar di 127.0.0.1 (bawaan) atau 127.0.0.1 + IP tailnet
//!   perangkat (100.64.0.0/10). Tidak pernah 0.0.0.0; koneksi dari luar loopback/tailnet ditolak.
//! - API key per klien, wajib. Yang disimpan hanya hash SHA-256 + prefix tampilan; teks key hanya
//!   keluar sekali saat dibuat. Membuat/mengganti key butuh PIN backend. Key bisa dicabut satu-satu.
//! - Semua akun Muse yang login boleh dipakai (bisa dikecualikan). Paralel total bawaan 8 (sama
//!   dengan bawaan muse2api `MUSE2API_CONCURRENCY`), per akun bawaan tanpa batas (0).
//! - Rotasi akun hanya untuk kuota/sibuk/jawaban kosong (`sinaps_muse_policy::failure_action`).
//!   Penolakan lain diteruskan apa adanya. Video selalu lewat koneksi langsung perangkat dan
//!   penolakan wilayah tidak memicu pindah akun/proxy.
//! - Emulasi tool calling NYALA bawaan (eksperimental; rapuh untuk loop agen panjang — lihat
//!   dokumentasi). Log permintaan lokal di memori tanpa isi prompt.
//! - `run_on_account` / `run_auto` dipakai fitur Master dari dalam app tanpa key dan tanpa server.
#![allow(dead_code)]

use crate::sinaps_mcp_http as http;
use crate::sinaps_muse_policy::{self as policy, FailureAction, FailureKind, JobKind, Route};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub const CONFIG_FILE: &str = "sinaps-muse-api.json";
pub const DEFAULT_PORT: u16 = 19744;
pub const KEY_PREFIX: &str = "sk-sinaps-";
const MAX_KEYS: usize = 32;
const LOG_CAP: usize = 200;
const MEDIA_CAP: usize = 24;
const MEDIA_TTL_MS: u64 = 60 * 60 * 1000;
const QUOTA_COOLDOWN_MS: u64 = 30 * 60 * 1000;
const SLOT_WAIT_MS: u64 = 120_000;
const MAX_IMAGES: usize = 8;
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
pub const MODELS: &[(&str, &str)] = &[
  ("muse-spark", "Muse Spark (chat/code)"),
  ("muse-image", "Muse image generation / editing"),
  ("muse-video", "Muse video generation"),
];

pub fn now_ms() -> u64 {
  std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// Pengaturan & API key
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BindMode {
  #[default]
  Loopback,
  Tailnet,
}

fn default_port() -> u16 {
  DEFAULT_PORT
}
fn default_total() -> u32 {
  0
}
fn default_true() -> bool {
  true
}
fn default_busy_retries() -> u32 {
  1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
  pub id: String,
  pub label: String,
  pub hash: String,
  pub prefix: String,
  pub created_ms: u64,
  #[serde(default)]
  pub last_used_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseApiConfig {
  #[serde(default)]
  pub enabled: bool,
  #[serde(default = "default_port")]
  pub port: u16,
  #[serde(default)]
  pub bind: BindMode,
  /// Akun Muse yang TIDAK boleh dipakai API (bawaan kosong = semua akun yang login boleh).
  #[serde(default)]
  pub excluded_accounts: Vec<String>,
  /// Paralel total (0 = tanpa batas, bawaan). Pengguna boleh membatasi sendiri di kartu.
  #[serde(default = "default_total")]
  pub max_parallel_total: u32,
  /// Paralel per akun (0 = tanpa batas, bawaan).
  #[serde(default)]
  pub max_parallel_per_account: u32,
  #[serde(default = "default_true")]
  pub tool_emulation: bool,
  #[serde(default = "default_busy_retries")]
  pub busy_retries: u32,
  #[serde(default)]
  pub keys: Vec<ApiKey>,
}

impl Default for MuseApiConfig {
  fn default() -> Self {
    Self {
      enabled: false,
      port: DEFAULT_PORT,
      bind: BindMode::Loopback,
      excluded_accounts: Vec::new(),
      max_parallel_total: 0,
      max_parallel_per_account: 0,
      tool_emulation: true,
      busy_retries: 1,
      keys: Vec::new(),
    }
  }
}

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

fn config_lock() -> &'static Mutex<MuseApiConfig> {
  static C: OnceLock<Mutex<MuseApiConfig>> = OnceLock::new();
  C.get_or_init(|| {
    let cfg = DATA_DIR
      .get()
      .and_then(|d| std::fs::read_to_string(d.join(CONFIG_FILE)).ok())
      .and_then(|s| serde_json::from_str::<MuseApiConfig>(&s).ok())
      .unwrap_or_default();
    Mutex::new(cfg)
  })
}

pub fn init(data_dir: &Path) {
  let _ = DATA_DIR.set(data_dir.to_path_buf());
  let _ = config_lock();
}

pub fn config() -> MuseApiConfig {
  config_lock().lock().map(|c| c.clone()).unwrap_or_default()
}

fn save_config(cfg: &MuseApiConfig) -> Result<(), String> {
  if let Ok(mut c) = config_lock().lock() {
    *c = cfg.clone();
  }
  let Some(d) = DATA_DIR.get() else { return Ok(()) };
  std::fs::create_dir_all(d).map_err(|e| format!("MUSEAPI_WRITE: {e}"))?;
  let tmp = d.join(format!("{CONFIG_FILE}.tmp"));
  std::fs::write(&tmp, serde_json::to_vec_pretty(cfg).unwrap_or_default()).map_err(|e| format!("MUSEAPI_WRITE: {e}"))?;
  std::fs::rename(&tmp, d.join(CONFIG_FILE)).map_err(|e| format!("MUSEAPI_WRITE: {e}"))
}

type PinVerifier = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

fn pin_verifier() -> &'static Mutex<Option<PinVerifier>> {
  static P: OnceLock<Mutex<Option<PinVerifier>>> = OnceLock::new();
  P.get_or_init(|| Mutex::new(None))
}

/// Pemeriksa PIN backend (lib.rs memasang `sinaps_mcp_machines::verify_pin`).
pub fn set_pin_verifier(f: PinVerifier) {
  if let Ok(mut g) = pin_verifier().lock() {
    *g = Some(f);
  }
}

fn verify_pin(pin: &str) -> Result<(), String> {
  let f = pin_verifier().lock().ok().and_then(|g| g.clone()).ok_or_else(|| "MCPM_PIN_NOT_SET".to_string())?;
  f(pin)
}

fn sha256_hex(s: &str) -> String {
  use sha2::{Digest, Sha256};
  Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Buat API key baru untuk satu klien. Teks key dikembalikan SEKALI; yang disimpan hanya hash.
pub fn create_key(pin: &str, label: &str) -> Result<String, String> {
  verify_pin(pin)?;
  create_key_unchecked(label)
}

fn create_key_unchecked(label: &str) -> Result<String, String> {
  let tok = format!("{KEY_PREFIX}{}", http::generate_token());
  let mut cfg = config();
  if cfg.keys.len() >= MAX_KEYS {
    return Err("MUSEAPI_TOO_MANY_KEYS".into());
  }
  let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
  let label: String = label.trim().chars().take(40).collect();
  cfg.keys.push(ApiKey {
    id,
    label: if label.is_empty() { "client".into() } else { label },
    hash: sha256_hex(&tok),
    prefix: format!("{}…", &tok[..KEY_PREFIX.len() + 4]),
    created_ms: now_ms(),
    last_used_ms: 0,
  });
  save_config(&cfg)?;
  Ok(tok)
}

/// Ganti key (key lama langsung tidak berlaku). Butuh PIN.
pub fn rotate_key(pin: &str, id: &str) -> Result<String, String> {
  verify_pin(pin)?;
  let mut cfg = config();
  let Some(pos) = cfg.keys.iter().position(|k| k.id == id) else { return Err("MUSEAPI_KEY_NOT_FOUND".into()) };
  let label = cfg.keys.remove(pos).label;
  save_config(&cfg)?;
  create_key_unchecked(&label)
}

/// Cabut satu key.
pub fn revoke_key(id: &str) -> Result<bool, String> {
  let mut cfg = config();
  let before = cfg.keys.len();
  cfg.keys.retain(|k| k.id != id);
  let changed = cfg.keys.len() != before;
  if changed {
    save_config(&cfg)?;
  }
  Ok(changed)
}

/// Id key yang cocok (semua key dibandingkan, waktu-konstan per key, tanpa keluar lebih awal).
fn key_id_for(presented: &str) -> Option<String> {
  if presented.is_empty() {
    return None;
  }
  let h = sha256_hex(presented);
  let mut found = None;
  for k in config().keys.iter() {
    if http::constant_time_eq(&h, &k.hash) {
      found = Some(k.id.clone());
    }
  }
  found
}

fn touch_key(id: &str) {
  if let Ok(mut c) = config_lock().lock() {
    if let Some(k) = c.keys.iter_mut().find(|k| k.id == id) {
      k.last_used_ms = now_ms();
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyView {
  pub id: String,
  pub label: String,
  pub prefix: String,
  pub created_ms: u64,
  pub last_used_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseApiStatus {
  pub enabled: bool,
  pub running: bool,
  pub port: u16,
  pub bind: BindMode,
  pub endpoints: Vec<String>,
  pub last_error: Option<String>,
  pub excluded_accounts: Vec<String>,
  pub max_parallel_total: u32,
  pub max_parallel_per_account: u32,
  pub tool_emulation: bool,
  pub keys: Vec<KeyView>,
  pub accounts: Vec<AccountInfo>,
  pub in_flight: u32,
  pub log: Vec<LogEntry>,
}

// ---------------------------------------------------------------------------------------------
// Driver (app nyata: sinaps_muse_api_driver.rs; uji: driver tiruan)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
  pub id: String,
  pub label: String,
}

#[derive(Debug, Clone)]
pub struct InputImage {
  pub mime: String,
  pub data_base64: String,
}

#[derive(Debug, Clone)]
pub struct SendJob {
  pub kind: JobKind,
  pub route: Route,
  pub prompt: String,
  pub images: Vec<InputImage>,
}

#[derive(Debug, Clone, Default)]
pub struct MediaOut {
  pub kind: String,
  pub mime: String,
  pub data_base64: Option<String>,
  pub url: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DriverReply {
  pub text: String,
  pub media: Vec<MediaOut>,
}

pub trait MuseDriver: Send + Sync {
  /// Akun Muse yang sedang login.
  fn accounts(&self) -> Vec<AccountInfo>;
  /// Kirim satu giliran ke akun ini. `progress` menerima teks balasan kumulatif.
  /// `job.route == DeviceDirect` WAJIB dikirim tanpa proxy/pool/relay akun.
  fn send<'a>(&'a self, account_id: &'a str, job: &'a SendJob, progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> BoxFuture<'a, Result<DriverReply, String>>;
  /// Ambil gambar dari URL publik (dengan penjaga SSRF di app).
  fn fetch_image<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<InputImage, String>>;
}

fn driver_cell() -> &'static Mutex<Option<Arc<dyn MuseDriver>>> {
  static D: OnceLock<Mutex<Option<Arc<dyn MuseDriver>>>> = OnceLock::new();
  D.get_or_init(|| Mutex::new(None))
}

pub fn set_driver(d: Arc<dyn MuseDriver>) {
  if let Ok(mut g) = driver_cell().lock() {
    *g = Some(d);
  }
}

fn driver() -> Option<Arc<dyn MuseDriver>> {
  driver_cell().lock().ok().and_then(|g| g.clone())
}

// ---------------------------------------------------------------------------------------------
// Penjadwal: slot paralel, pemilihan akun, cooldown kuota
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct Sched {
  inflight: HashMap<String, u32>,
  total: u32,
  cooldown_until: HashMap<String, u64>,
  rr: usize,
}

fn sched() -> &'static Mutex<Sched> {
  static S: OnceLock<Mutex<Sched>> = OnceLock::new();
  S.get_or_init(|| Mutex::new(Sched::default()))
}

fn sched_notify() -> &'static tokio::sync::Notify {
  static N: OnceLock<tokio::sync::Notify> = OnceLock::new();
  N.get_or_init(tokio::sync::Notify::new)
}

pub struct Lease {
  pub account: String,
}

impl Drop for Lease {
  fn drop(&mut self) {
    if let Ok(mut s) = sched().lock() {
      if let Some(n) = s.inflight.get_mut(&self.account) {
        *n = n.saturating_sub(1);
        if *n == 0 {
          s.inflight.remove(&self.account);
        }
      }
      s.total = s.total.saturating_sub(1);
    }
    sched_notify().notify_waiters();
  }
}

pub fn in_flight_total() -> u32 {
  sched().lock().map(|s| s.total).unwrap_or(0)
}

pub fn reset_scheduler_for_tests() {
  if let Ok(mut s) = sched().lock() {
    *s = Sched::default();
  }
}

enum Pick {
  Got(Lease),
  Wait,
  NoneLeft,
}

fn try_pick(candidates: &[String], cfg: &MuseApiConfig) -> Pick {
  let now = now_ms();
  let Ok(mut s) = sched().lock() else { return Pick::NoneLeft };
  s.cooldown_until.retain(|_, until| *until > now);
  let usable: Vec<&String> = candidates.iter().filter(|a| !s.cooldown_until.contains_key(*a)).collect();
  if usable.is_empty() {
    return Pick::NoneLeft;
  }
  if cfg.max_parallel_total > 0 && s.total >= cfg.max_parallel_total {
    return Pick::Wait;
  }
  let start = s.rr;
  let mut best: Option<(&String, u32, usize)> = None;
  for (i, acc) in usable.iter().enumerate() {
    let n = s.inflight.get(*acc).copied().unwrap_or(0);
    if cfg.max_parallel_per_account > 0 && n >= cfg.max_parallel_per_account {
      continue;
    }
    // Paling sedikit dipakai; seri → giliran (round-robin) mulai dari `rr`.
    let order = (i + usable.len() - (start % usable.len())) % usable.len();
    if best.map(|(_, bn, bo)| n < bn || (n == bn && order < bo)).unwrap_or(true) {
      best = Some((acc, n, order));
    }
  }
  let Some((acc, _, _)) = best else { return Pick::Wait };
  let acc = acc.clone();
  *s.inflight.entry(acc.clone()).or_insert(0) += 1;
  s.total += 1;
  s.rr = s.rr.wrapping_add(1);
  Pick::Got(Lease { account: acc })
}

fn mark_cooldown(account: &str) {
  if let Ok(mut s) = sched().lock() {
    s.cooldown_until.insert(account.to_string(), now_ms() + QUOTA_COOLDOWN_MS);
  }
}

async fn acquire(candidates: &[String], cfg: &MuseApiConfig) -> Result<Lease, ApiError> {
  let deadline = now_ms() + SLOT_WAIT_MS;
  loop {
    let notified = sched_notify().notified();
    match try_pick(candidates, cfg) {
      Pick::Got(l) => return Ok(l),
      Pick::NoneLeft => return Err(ApiError::NoAccounts),
      Pick::Wait => {
        let left = deadline.saturating_sub(now_ms());
        if left == 0 {
          return Err(ApiError::Busy("all Muse accounts are busy (parallel limit)".into()));
        }
        let _ = tokio::time::timeout(Duration::from_millis(left.min(1000)), notified).await;
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Menjalankan pekerjaan + rotasi
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum ApiError {
  BadRequest(String),
  Unauthorized,
  NotFound,
  NoAccounts,
  Busy(String),
  /// Muse menolak/gagal; pesan diteruskan apa adanya.
  Muse { kind: FailureKind, message: String, account: String },
  Internal(String),
}

impl ApiError {
  pub fn status(&self) -> &'static str {
    match self {
      ApiError::BadRequest(_) => "400 Bad Request",
      ApiError::Unauthorized => "401 Unauthorized",
      ApiError::NotFound => "404 Not Found",
      ApiError::NoAccounts => "503 Service Unavailable",
      ApiError::Busy(_) => "503 Service Unavailable",
      ApiError::Muse { kind: FailureKind::Quota, .. } => "429 Too Many Requests",
      ApiError::Muse { kind: FailureKind::Busy, .. } => "503 Service Unavailable",
      ApiError::Muse { kind: FailureKind::Auth, .. } => "502 Bad Gateway",
      ApiError::Muse { .. } => "502 Bad Gateway",
      ApiError::Internal(_) => "500 Internal Server Error",
    }
  }
  pub fn code(&self) -> String {
    match self {
      ApiError::BadRequest(_) => "invalid_request".into(),
      ApiError::Unauthorized => "invalid_api_key".into(),
      ApiError::NotFound => "not_found".into(),
      ApiError::NoAccounts => "no_muse_account".into(),
      ApiError::Busy(_) => "busy".into(),
      ApiError::Muse { kind, .. } => format!("muse_{}", serde_json::to_value(kind).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default()),
      ApiError::Internal(_) => "internal".into(),
    }
  }
  pub fn message(&self) -> String {
    match self {
      ApiError::BadRequest(m) | ApiError::Busy(m) | ApiError::Internal(m) => m.clone(),
      ApiError::Unauthorized => "Missing or invalid API key".into(),
      ApiError::NotFound => "Not found".into(),
      ApiError::NoAccounts => "No signed-in Muse account is available for the API".into(),
      ApiError::Muse { message, .. } => message.clone(),
    }
  }
  pub fn body(&self) -> Value {
    json!({ "error": { "message": self.message(), "type": self.code(), "code": self.code() } })
  }
}

#[derive(Debug, Clone)]
pub struct JobResult {
  pub reply: DriverReply,
  pub account: String,
  /// Akun yang dicoba sebelumnya beserta alasannya (untuk label perpindahan).
  pub switches: Vec<(String, FailureKind)>,
}

#[derive(Clone, Copy)]
pub struct Tuning {
  pub busy_delay_ms: u64,
}

fn tuning() -> &'static Mutex<Tuning> {
  static T: OnceLock<Mutex<Tuning>> = OnceLock::new();
  T.get_or_init(|| Mutex::new(Tuning { busy_delay_ms: 5_000 }))
}

pub fn set_tuning_for_tests(t: Tuning) {
  if let Ok(mut g) = tuning().lock() {
    *g = t;
  }
}

/// Teks kegagalan bila balasan tidak memenuhi pekerjaan (None = berhasil).
fn reply_failure(job: &SendJob, r: &DriverReply) -> Option<(FailureKind, String)> {
  match job.kind {
    JobKind::Chat => {
      if r.text.trim().is_empty() && r.media.is_empty() {
        return Some((FailureKind::Busy, "Muse returned an empty reply".into()));
      }
      None
    }
    JobKind::Image | JobKind::Video => {
      let want = if job.kind == JobKind::Video { "video" } else { "image" };
      if r.media.iter().any(|m| m.kind == want) {
        return None;
      }
      if r.text.trim().is_empty() {
        return Some((FailureKind::Busy, "Muse returned an empty reply".into()));
      }
      let line = policy::media_refusal_line(&r.text, job.kind == JobKind::Video).unwrap_or_else(|| r.text.trim().chars().take(1200).collect());
      let kind = match policy::classify_failure(&r.text) {
        FailureKind::Other => FailureKind::Other,
        k => k,
      };
      Some((kind, line))
    }
  }
}

/// Satu akun saja, tanpa rotasi (dipakai Master: Master sendiri yang merotasi anggota).
pub async fn run_on_account(account: &str, job: &SendJob, progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> Result<DriverReply, ApiError> {
  let d = driver().ok_or(ApiError::NoAccounts)?;
  let job = SendJob { route: policy::route_for(job.kind), ..job.clone() };
  match d.send(account, &job, progress).await {
    Ok(r) => match reply_failure(&job, &r) {
      None => Ok(r),
      Some((kind, message)) => Err(ApiError::Muse { kind, message, account: account.to_string() }),
    },
    Err(e) => Err(ApiError::Muse { kind: policy::classify_failure(&e), message: e, account: account.to_string() }),
  }
}

/// Pilih akun otomatis + rotasi untuk kuota/sibuk/kosong.
pub async fn run_auto(job: &SendJob, progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> Result<JobResult, ApiError> {
  let d = driver().ok_or(ApiError::NoAccounts)?;
  let cfg = config();
  let job = SendJob { route: policy::route_for(job.kind), ..job.clone() };
  let excluded: HashSet<&String> = cfg.excluded_accounts.iter().collect();
  let mut tried: HashSet<String> = HashSet::new();
  let mut switches: Vec<(String, FailureKind)> = Vec::new();
  let mut last_err: Option<ApiError> = None;
  loop {
    let candidates: Vec<String> = d.accounts().into_iter().map(|a| a.id).filter(|a| !excluded.contains(a) && !tried.contains(a)).collect();
    let lease = match acquire(&candidates, &cfg).await {
      Ok(l) => l,
      Err(ApiError::NoAccounts) => return Err(last_err.unwrap_or(ApiError::NoAccounts)),
      Err(e) => return Err(e),
    };
    let acc = lease.account.clone();
    let mut busy_used = 0u32;
    loop {
      let res = d.send(&acc, &job, progress.clone()).await;
      let (kind, message) = match res {
        Ok(r) => match reply_failure(&job, &r) {
          None => return Ok(JobResult { reply: r, account: acc, switches }),
          Some(f) => f,
        },
        Err(e) => (policy::classify_failure(&e), e),
      };
      match policy::failure_action(kind, busy_used, cfg.busy_retries) {
        FailureAction::RetrySameAccount => {
          busy_used += 1;
          let delay = tuning().lock().map(|t| t.busy_delay_ms).unwrap_or(5_000);
          tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        FailureAction::NextAccount => {
          if kind == FailureKind::Quota {
            mark_cooldown(&acc);
          }
          tried.insert(acc.clone());
          switches.push((acc.clone(), kind));
          last_err = Some(ApiError::Muse { kind, message, account: acc.clone() });
          break;
        }
        FailureAction::Stop => return Err(ApiError::Muse { kind, message, account: acc }),
      }
    }
    drop(lease);
  }
}

// ---------------------------------------------------------------------------------------------
// Log permintaan (tanpa isi prompt)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
  pub at_ms: u64,
  pub key_id: String,
  pub endpoint: String,
  pub account: String,
  pub status: String,
  pub ms: u64,
}

fn log_buf() -> &'static Mutex<VecDeque<LogEntry>> {
  static L: OnceLock<Mutex<VecDeque<LogEntry>>> = OnceLock::new();
  L.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn push_log(e: LogEntry) {
  if let Ok(mut l) = log_buf().lock() {
    l.push_back(e);
    while l.len() > LOG_CAP {
      l.pop_front();
    }
  }
}

pub fn recent_log(n: usize) -> Vec<LogEntry> {
  log_buf().lock().map(|l| l.iter().rev().take(n).cloned().collect()).unwrap_or_default()
}

// ---------------------------------------------------------------------------------------------
// Media (gambar/video hasil) — memori, id acak, kedaluwarsa 1 jam
// ---------------------------------------------------------------------------------------------

struct MediaItem {
  mime: String,
  bytes: Vec<u8>,
  at_ms: u64,
}

fn media_store() -> &'static Mutex<HashMap<String, MediaItem>> {
  static M: OnceLock<Mutex<HashMap<String, MediaItem>>> = OnceLock::new();
  M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn b64() -> base64::engine::GeneralPurpose {
  base64::engine::general_purpose::STANDARD
}

fn put_media(mime: &str, bytes: Vec<u8>) -> String {
  let id = http::generate_token();
  if let Ok(mut m) = media_store().lock() {
    let now = now_ms();
    m.retain(|_, v| now.saturating_sub(v.at_ms) < MEDIA_TTL_MS);
    while m.len() >= MEDIA_CAP {
      let Some(oldest) = m.iter().min_by_key(|(_, v)| v.at_ms).map(|(k, _)| k.clone()) else { break };
      m.remove(&oldest);
    }
    m.insert(id.clone(), MediaItem { mime: mime.to_string(), bytes, at_ms: now });
  }
  id
}

/// (data_base64, url) untuk satu media hasil: data disimpan dan diberi URL lokal.
fn media_payload(m: &MediaOut, base_url: &str) -> (Option<String>, Option<String>) {
  use base64::Engine;
  let data = m.data_base64.clone().or_else(|| {
    m.url.as_deref().and_then(|u| u.strip_prefix("data:")).and_then(|rest| rest.split_once(";base64,")).map(|(_, d)| d.to_string())
  });
  match data {
    Some(d) => {
      let url = b64().decode(d.as_bytes()).ok().map(|bytes| format!("{base_url}/v1/media/{}", put_media(&m.mime, bytes)));
      (Some(d), url.or_else(|| m.url.clone().filter(|u| u.starts_with("http"))))
    }
    None => (None, m.url.clone()),
  }
}

// ---------------------------------------------------------------------------------------------
// Meratakan pesan (port www222fff core/prompt.py) + emulasi tool calling (core/tools.py)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct FlatPrompt {
  pub text: String,
  pub images: Vec<String>,
}

fn role_label(role: &str) -> String {
  match role {
    "system" | "developer" => "System".into(),
    "user" => "User".into(),
    "assistant" => "Assistant".into(),
    "tool" => "Tool Result".into(),
    other => {
      let mut c = other.chars();
      c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
    }
  }
}

fn content_to_text(content: &Value, images: &mut Vec<String>) -> String {
  match content {
    Value::Null => String::new(),
    Value::String(s) => s.clone(),
    Value::Array(parts) => {
      let mut out: Vec<String> = Vec::new();
      for p in parts {
        let Some(o) = p.as_object() else {
          out.push(p.to_string());
          continue;
        };
        let ty = o.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match ty {
          "text" | "input_text" | "output_text" => out.push(o.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string()),
          "image_url" | "input_image" => {
            let r = o.get("image_url").map(|v| v.get("url").cloned().unwrap_or_else(|| v.clone()));
            if let Some(u) = r.and_then(|v| v.as_str().map(String::from)).filter(|u| !u.is_empty()) {
              images.push(u);
            }
          }
          _ => {}
        }
      }
      out.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")
    }
    other => other.to_string(),
  }
}

fn tool_call_line(tc: &Value) -> Option<String> {
  let f = tc.get("function").unwrap_or(tc);
  let name = f.get("name")?.as_str()?;
  let args = match f.get("arguments") {
    Some(Value::String(s)) => s.clone(),
    Some(v) => v.to_string(),
    None => "{}".into(),
  };
  Some(format!("<tool_call>\n{{\"name\": \"{name}\", \"arguments\": {args}}}\n</tool_call>"))
}

fn message_text(m: &Value, images: &mut Vec<String>) -> String {
  let mut parts: Vec<String> = Vec::new();
  let c = content_to_text(m.get("content").unwrap_or(&Value::Null), images);
  if !c.trim().is_empty() {
    parts.push(c.trim().to_string());
  }
  if let Some(tcs) = m.get("tool_calls").and_then(|v| v.as_array()) {
    parts.extend(tcs.iter().filter_map(tool_call_line));
  }
  if m.get("role").and_then(|r| r.as_str()) == Some("tool") {
    let name = m.get("name").or_else(|| m.get("tool_call_id")).and_then(|v| v.as_str()).unwrap_or("tool");
    return format!("[Tool Output ({name})]\n{}", parts.join("\n"));
  }
  parts.join("\n\n")
}

/// Alat dalam bentuk Chat Completions (`{type, function:{...}}`) atau Responses (`{type, name, ...}`).
fn tool_fn(t: &Value) -> &Value {
  t.get("function").unwrap_or(t)
}

pub fn tool_names(tools: &[Value]) -> Vec<String> {
  tools.iter().filter_map(|t| tool_fn(t).get("name").and_then(|n| n.as_str()).map(String::from)).collect()
}

pub fn format_tools_prompt(tools: &[Value]) -> String {
  if tools.is_empty() {
    return String::new();
  }
  let mut lines: Vec<String> = vec!["[Available Tools]".into(), "".into(), "Tools available to invoke:".into(), "".into()];
  for t in tools {
    let f = tool_fn(t);
    lines.push(format!("- Tool: `{}`", f.get("name").and_then(|n| n.as_str()).unwrap_or("")));
    if let Some(d) = f.get("description").and_then(|d| d.as_str()).filter(|d| !d.is_empty()) {
      lines.push(format!("  Description: {d}"));
    }
    let params = f.get("parameters").cloned().unwrap_or(Value::Null);
    let req: Vec<&str> = params.get("required").and_then(|r| r.as_array()).map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
    if let Some(props) = params.get("properties").and_then(|p| p.as_object()).filter(|p| !p.is_empty()) {
      lines.push("  Parameters:".into());
      for (name, spec) in props {
        let ty = spec.get("type").and_then(|t| t.as_str()).unwrap_or("any");
        let desc = spec.get("description").and_then(|t| t.as_str()).unwrap_or("");
        let tag = if req.contains(&name.as_str()) { " (required)" } else { "" };
        lines.push(format!("    * {name} ({ty}{tag}): {desc}"));
      }
    }
    lines.push(String::new());
  }
  lines.extend(
    [
      "[Tool Calling Instructions]",
      "When a tool is needed to answer the user:",
      "1. Invoke an available tool rather than guessing its result.",
      "2. To invoke a tool, output a tool call block in EXACTLY this format:",
      "<tool_call>",
      "{\"name\": \"<tool_name>\", \"arguments\": {<arguments>}}",
      "</tool_call>",
      "3. You can also format as a JSON code block:",
      "```json",
      "{\"tool_calls\": [{\"name\": \"<tool_name>\", \"arguments\": {<arguments>}}]}",
      "```",
      "4. The client runs the tool and returns its output in a `[Tool Output]` block; base your answer on that output.",
      "5. When all needed information is already in context, answer directly.",
    ]
    .iter()
    .map(|s| s.to_string()),
  );
  lines.join("\n")
}

/// Riwayat OpenAI → satu prompt untuk chat Muse (Muse tidak punya role system).
pub fn flatten_messages(messages: &[Value], tools: &[Value]) -> FlatPrompt {
  let mut images = Vec::new();
  let mut turns: Vec<(String, String)> = Vec::new();
  for m in messages {
    let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("user").to_string();
    let text = message_text(m, &mut images);
    if !text.trim().is_empty() {
      turns.push((role, text.trim().to_string()));
    }
  }
  if turns.is_empty() {
    return FlatPrompt { text: String::new(), images };
  }
  let tool_section = format_tools_prompt(tools);
  let system: Vec<&str> = turns.iter().filter(|(r, _)| r == "system" || r == "developer").map(|(_, t)| t.as_str()).collect();
  let rest: Vec<&(String, String)> = turns.iter().filter(|(r, _)| r != "system" && r != "developer").collect();
  let instructions = if system.is_empty() { String::new() } else { format!("<system_instructions>\n{}\n</system_instructions>", system.join("\n\n")) };
  if rest.is_empty() && tool_section.is_empty() {
    return FlatPrompt { text: instructions, images };
  }
  let body = if rest.len() == 1 && rest[0].0 == "user" && tool_section.is_empty() {
    rest[0].1.clone()
  } else {
    let mut blocks: Vec<String> = Vec::new();
    if !tool_section.is_empty() {
      blocks.push(format!("[System]\n{tool_section}"));
    }
    for (role, text) in &rest {
      blocks.push(format!("[{}]\n{}", role_label(role), text));
    }
    blocks.push(
      "[Instruction]\nContinue the conversation above and reply as the Assistant to the last User message. If tool execution results are present in [Tool Result] above, formulate a comprehensive summary of the tool results for the user. Do not repeat web-sandbox disclaimers. If another tool call is needed, format it as specified. Output only the reply."
        .into(),
    );
    blocks.join("\n\n")
  };
  let text = if instructions.is_empty() { body } else { format!("{instructions}\n\n{body}") };
  FlatPrompt { text, images }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
  pub id: String,
  pub name: String,
  pub arguments: String,
}

fn normalize_tool_name(name: &str, available: &[String]) -> Option<String> {
  if name.is_empty() {
    return None;
  }
  if available.is_empty() {
    return Some(name.to_string());
  }
  let low = name.to_ascii_lowercase();
  if let Some(n) = available.iter().find(|a| a.to_ascii_lowercase() == low) {
    return Some(n.clone());
  }
  let alias = match low.as_str() {
    "bash" | "sh" | "shell" | "exec" | "cmd" | "run" => "terminal",
    "read" | "cat" => "read_file",
    "write" => "write_file",
    _ => return None,
  };
  available.iter().find(|a| a.to_ascii_lowercase() == alias).cloned()
}

fn calls_from_payload(v: &Value, available: &[String]) -> Vec<ToolCall> {
  let items: Vec<&Value> = if v.get("name").is_some() && !v.get("tool_calls").map(|t| t.is_array()).unwrap_or(false) {
    vec![v]
  } else if let Some(a) = v.get("tool_calls").and_then(|t| t.as_array()) {
    a.iter().collect()
  } else if let Some(a) = v.as_array() {
    a.iter().collect()
  } else {
    Vec::new()
  };
  items
    .into_iter()
    .filter_map(|it| {
      let name = it.get("name")?.as_str()?;
      let name = normalize_tool_name(name, available)?;
      let args = it.get("arguments").or_else(|| it.get("parameters")).cloned().unwrap_or(json!({}));
      let arguments = match args {
        Value::String(s) => s,
        other => other.to_string(),
      };
      Some(ToolCall { id: format!("call_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]), name, arguments })
    })
    .collect()
}

fn spans(text: &str, open: &str, close: &str, json_fence: bool) -> Vec<(usize, usize, String)> {
  let mut out = Vec::new();
  let mut pos = 0;
  while let Some(rel) = text[pos..].find(open) {
    let start = pos + rel;
    let mut body_start = start + open.len();
    if json_fence && text[body_start..].starts_with("json") {
      let tag_end = body_start + 4;
      if text[tag_end..].chars().next().map(|c| c.is_whitespace()).unwrap_or(true) {
        body_start = tag_end;
      }
    }
    let Some(erel) = text[body_start..].find(close) else { break };
    let end = body_start + erel;
    let inner = text[body_start..end].trim().to_string();
    pos = end + close.len();
    if json_fence && !inner.starts_with('{') {
      continue;
    }
    out.push((start, pos, inner));
  }
  out
}

/// Cari panggilan tool di keluaran model: blok `<tool_call>`, blok ```json, atau JSON polos.
/// Mengembalikan (panggilan, sisa teks).
pub fn extract_tool_calls(text: &str, available: &[String]) -> (Vec<ToolCall>, String) {
  for (open, close, fence) in [("<tool_call>", "</tool_call>", false), ("```", "```", true)] {
    let sp = spans(text, open, close, fence);
    if sp.is_empty() {
      continue;
    }
    let mut calls = Vec::new();
    let mut rest = String::new();
    let mut prev = 0;
    for (s, e, inner) in &sp {
      if let Ok(v) = serde_json::from_str::<Value>(inner) {
        calls.extend(calls_from_payload(&v, available));
      }
      rest.push_str(&text[prev..*s]);
      prev = *e;
    }
    rest.push_str(&text[prev..]);
    if !calls.is_empty() {
      return (calls, rest.trim().to_string());
    }
  }
  let t = text.trim();
  if t.starts_with('{') && t.ends_with('}') {
    if let Ok(v) = serde_json::from_str::<Value>(t) {
      let calls = calls_from_payload(&v, available);
      if !calls.is_empty() {
        return (calls, String::new());
      }
    }
  }
  (Vec::new(), text.to_string())
}

// ---------------------------------------------------------------------------------------------
// Prompt gambar/video (port build_image_prompt / build_video_prompt muse2api, versi Inggris)
// ---------------------------------------------------------------------------------------------

fn aspect_hint(aspect: &str, size: &str) -> Option<&'static str> {
  let a = aspect.trim().to_ascii_lowercase();
  let s = size.trim().to_ascii_lowercase();
  let has = |keys: &[&str]| keys.iter().any(|k| a.contains(k) || s.contains(k));
  if has(&["9:16", "9/16", "portrait", "720x1280", "1080x1920", "1024x1792"]) {
    Some("Composition: strict 9:16 vertical portrait frame (taller than wide). Do not make it landscape.")
  } else if has(&["16:9", "16/9", "landscape", "1280x720", "1920x1080", "1792x1024"]) {
    Some("Composition: 16:9 widescreen landscape frame.")
  } else if has(&["1:1", "square", "1024x1024", "512x512"]) {
    Some("Composition: 1:1 square frame.")
  } else if has(&["4:3", "4/3"]) {
    Some("Composition: 4:3 frame.")
  } else if has(&["3:4", "3/4"]) {
    Some("Composition: 3:4 frame.")
  } else {
    None
  }
}

pub fn build_image_prompt(prompt: &str, refs: usize, aspect: &str, size: &str) -> String {
  let p = prompt.trim();
  let mut parts = vec![if refs > 1 {
    format!("Using the {refs} reference images attached to this message (only these attachments), generate/edit one image: {p}")
  } else if refs == 1 {
    format!("Using the reference image attached to this message, generate/edit one image: {p}")
  } else {
    format!("Create a brand-new image from text only (no reference image is provided; do not look up earlier albums or ask for an original), generate one image: {p}")
  }];
  if let Some(h) = aspect_hint(aspect, size) {
    parts.push(h.into());
  }
  parts.join("\n")
}

pub fn build_video_prompt(prompt: &str, refs: usize, aspect: &str, size: &str, seconds: u32) -> String {
  let p = prompt.trim();
  let lead = if refs > 1 {
    format!("Generate a video using the {refs} reference images attached to this message (the first one is the main starting frame; use only these attachments)")
  } else if refs == 1 {
    "Generate a video using the attached image as the first frame (use only this attachment)".to_string()
  } else {
    "Generate a brand-new video from text only".to_string()
  };
  let mut parts = vec![format!("{lead}, about {seconds} seconds long: {p}")];
  if let Some(h) = aspect_hint(aspect, size) {
    parts.push(h.into());
  }
  parts.join("\n")
}

// ---------------------------------------------------------------------------------------------
// Gambar masukan
// ---------------------------------------------------------------------------------------------

fn parse_data_url(u: &str) -> Option<InputImage> {
  let rest = u.strip_prefix("data:")?;
  let (meta, data) = rest.split_once(',')?;
  let mime = meta.strip_suffix(";base64")?.to_string();
  Some(InputImage { mime: if mime.is_empty() { "application/octet-stream".into() } else { mime }, data_base64: data.trim().to_string() })
}

async fn resolve_images(refs: &[String]) -> Result<Vec<InputImage>, ApiError> {
  if refs.len() > MAX_IMAGES {
    return Err(ApiError::BadRequest(format!("at most {MAX_IMAGES} images")));
  }
  let mut out = Vec::new();
  for r in refs {
    let img = if r.starts_with("data:") {
      parse_data_url(r).ok_or_else(|| ApiError::BadRequest("invalid data URL".into()))?
    } else if r.starts_with("https://") || r.starts_with("http://") {
      let d = driver().ok_or(ApiError::NoAccounts)?;
      d.fetch_image(r).await.map_err(ApiError::BadRequest)?
    } else {
      // base64 polos
      InputImage { mime: "image/png".into(), data_base64: r.clone() }
    };
    if img.data_base64.len() / 4 * 3 > MAX_IMAGE_BYTES {
      return Err(ApiError::BadRequest("image is larger than 20 MiB".into()));
    }
    out.push(img);
  }
  Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Handler OpenAI
// ---------------------------------------------------------------------------------------------

pub struct Ctx {
  pub base_url: String,
  pub key_id: String,
}

fn est_tokens(s: &str) -> u64 {
  (s.chars().count() as u64).div_ceil(4)
}

fn new_id(prefix: &str) -> String {
  format!("{prefix}{}", &uuid::Uuid::new_v4().simple().to_string()[..24])
}

/// Emulasi tool calling aktif untuk permintaan ini?
fn tools_for(body: &Value) -> Vec<Value> {
  if !config().tool_emulation {
    return Vec::new();
  }
  if body.get("tool_choice").and_then(|c| c.as_str()) == Some("none") {
    return Vec::new();
  }
  body.get("tools").and_then(|t| t.as_array()).cloned().unwrap_or_default()
}

pub struct ChatPrepared {
  pub job: SendJob,
  pub tools: Vec<Value>,
  pub model: String,
}

pub async fn prepare_chat(body: &Value) -> Result<ChatPrepared, ApiError> {
  let messages = body.get("messages").and_then(|m| m.as_array()).ok_or_else(|| ApiError::BadRequest("messages is required".into()))?;
  let tools = tools_for(body);
  let flat = flatten_messages(messages, &tools);
  if flat.text.trim().is_empty() && flat.images.is_empty() {
    return Err(ApiError::BadRequest("messages is empty".into()));
  }
  let images = resolve_images(&flat.images).await?;
  Ok(ChatPrepared {
    job: SendJob { kind: JobKind::Chat, route: Route::AccountDefault, prompt: flat.text, images },
    tools,
    model: body.get("model").and_then(|m| m.as_str()).unwrap_or("muse-spark").to_string(),
  })
}

pub fn chat_completion_body(model: &str, prompt: &str, text: &str, tools: &[Value]) -> Value {
  let names = tool_names(tools);
  let (calls, rest) = if tools.is_empty() { (Vec::new(), text.to_string()) } else { extract_tool_calls(text, &names) };
  let mut message = json!({ "role": "assistant", "content": if calls.is_empty() { Value::String(rest.clone()) } else if rest.is_empty() { Value::Null } else { Value::String(rest.clone()) } });
  if !calls.is_empty() {
    message["tool_calls"] = Value::Array(calls.iter().map(|c| json!({ "id": c.id, "type": "function", "function": { "name": c.name, "arguments": c.arguments } })).collect());
  }
  json!({
    "id": new_id("chatcmpl-"),
    "object": "chat.completion",
    "created": now_ms() / 1000,
    "model": model,
    "choices": [{ "index": 0, "message": message, "finish_reason": if calls.is_empty() { "stop" } else { "tool_calls" } }],
    "usage": { "prompt_tokens": est_tokens(prompt), "completion_tokens": est_tokens(text), "total_tokens": est_tokens(prompt) + est_tokens(text) }
  })
}

/// Input `/v1/responses` → pesan gaya Chat Completions.
pub fn responses_to_messages(body: &Value) -> Vec<Value> {
  let mut out = Vec::new();
  if let Some(ins) = body.get("instructions").and_then(|i| i.as_str()).filter(|s| !s.trim().is_empty()) {
    out.push(json!({ "role": "system", "content": ins }));
  }
  match body.get("input") {
    Some(Value::String(s)) => out.push(json!({ "role": "user", "content": s })),
    Some(Value::Array(items)) => {
      for it in items {
        match it.get("type").and_then(|t| t.as_str()).unwrap_or("message") {
          "function_call" => out.push(json!({ "role": "assistant", "tool_calls": [{ "id": it.get("call_id"), "type": "function", "function": { "name": it.get("name"), "arguments": it.get("arguments") } }] })),
          "function_call_output" => out.push(json!({ "role": "tool", "tool_call_id": it.get("call_id"), "content": it.get("output").map(|o| o.as_str().map(String::from).unwrap_or_else(|| o.to_string())) })),
          _ => out.push(json!({ "role": it.get("role").and_then(|r| r.as_str()).unwrap_or("user"), "content": it.get("content").cloned().unwrap_or(Value::Null) })),
        }
      }
    }
    _ => {}
  }
  out
}

pub fn responses_body(resp_id: &str, model: &str, prompt: &str, text: &str, tools: &[Value]) -> Value {
  let names = tool_names(tools);
  let (calls, rest) = if tools.is_empty() { (Vec::new(), text.to_string()) } else { extract_tool_calls(text, &names) };
  let mut output: Vec<Value> = Vec::new();
  if !rest.is_empty() || calls.is_empty() {
    output.push(json!({ "type": "message", "id": new_id("msg_"), "status": "completed", "role": "assistant", "content": [{ "type": "output_text", "text": rest, "annotations": [] }] }));
  }
  for c in &calls {
    output.push(json!({ "type": "function_call", "id": new_id("fc_"), "call_id": c.id, "name": c.name, "arguments": c.arguments, "status": "completed" }));
  }
  json!({
    "id": resp_id, "object": "response", "created_at": now_ms() / 1000, "status": "completed", "model": model,
    "output": output, "output_text": rest,
    "usage": { "input_tokens": est_tokens(prompt), "output_tokens": est_tokens(text), "total_tokens": est_tokens(prompt) + est_tokens(text) }
  })
}

fn image_items(reply: &DriverReply, want: &str, b64_json: bool, base_url: &str, prompt: &str) -> Vec<Value> {
  reply
    .media
    .iter()
    .filter(|m| m.kind == want)
    .map(|m| {
      let (data, url) = media_payload(m, base_url);
      if b64_json && data.is_some() {
        json!({ "b64_json": data, "revised_prompt": prompt })
      } else {
        json!({ "url": url, "revised_prompt": prompt })
      }
    })
    .collect()
}

async fn images_generate(ctx: &Ctx, body: &Value, refs: Vec<String>) -> (Result<Value, ApiError>, String) {
  let prompt = body.get("prompt").and_then(|p| p.as_str()).unwrap_or("").to_string();
  if prompt.trim().is_empty() && refs.is_empty() {
    return (Err(ApiError::BadRequest("prompt is required".into())), String::new());
  }
  let images = match resolve_images(&refs).await {
    Ok(i) => i,
    Err(e) => return (Err(e), String::new()),
  };
  let s = |k: &str| body.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
  let full = build_image_prompt(if prompt.trim().is_empty() { "Use the reference image to create a new image" } else { &prompt }, images.len(), &s("aspect_ratio"), &s("size"));
  let job = SendJob { kind: JobKind::Image, route: Route::AccountDefault, prompt: full, images };
  match run_auto(&job, None).await {
    Ok(r) => {
      let items = image_items(&r.reply, "image", s("response_format") == "b64_json", &ctx.base_url, &prompt);
      (Ok(json!({ "created": now_ms() / 1000, "data": items })), r.account)
    }
    Err(e) => (Err(e), String::new()),
  }
}

#[derive(Debug, Clone, Serialize)]
pub struct VideoTask {
  pub id: String,
  pub status: String,
  pub progress: u32,
  pub created_at: u64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<Value>,
  #[serde(skip)]
  pub media_id: Option<String>,
}

fn video_tasks() -> &'static Mutex<HashMap<String, VideoTask>> {
  static V: OnceLock<Mutex<HashMap<String, VideoTask>>> = OnceLock::new();
  V.get_or_init(|| Mutex::new(HashMap::new()))
}

fn set_task(id: &str, f: impl FnOnce(&mut VideoTask)) {
  if let Ok(mut m) = video_tasks().lock() {
    if let Some(t) = m.get_mut(id) {
      f(t);
    }
  }
}

pub fn get_video_task(id: &str) -> Option<VideoTask> {
  video_tasks().lock().ok().and_then(|m| m.get(id).cloned())
}

async fn video_create(ctx: &Ctx, body: &Value) -> Result<Value, ApiError> {
  let prompt = body.get("prompt").and_then(|p| p.as_str()).unwrap_or("").to_string();
  if prompt.trim().is_empty() {
    return Err(ApiError::BadRequest("prompt is required".into()));
  }
  let mut refs: Vec<String> = body.get("images").and_then(|i| i.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
  for k in ["input_reference", "image", "image_url"] {
    if let Some(v) = body.get(k).and_then(|x| x.as_str()) {
      refs.push(v.to_string());
    }
  }
  let images = resolve_images(&refs).await?;
  let s = |k: &str| body.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
  let secs = body.get("seconds").or_else(|| body.get("duration")).and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|x| x.parse().ok()))).unwrap_or(6).clamp(1, 60) as u32;
  let full = build_video_prompt(&prompt, images.len(), &s("aspect_ratio"), &s("size"), secs);
  let id = new_id("video_");
  let task = VideoTask { id: id.clone(), status: "queued".into(), progress: 10, created_at: now_ms() / 1000, url: None, error: None, media_id: None };
  if let Ok(mut m) = video_tasks().lock() {
    if m.len() > 200 {
      let old: Vec<String> = m.values().filter(|t| t.status != "queued" && t.status != "in_progress").map(|t| t.id.clone()).take(100).collect();
      for k in old {
        m.remove(&k);
      }
    }
    m.insert(id.clone(), task.clone());
  }
  let base = ctx.base_url.clone();
  let tid = id.clone();
  // Route::DeviceDirect dipaksa oleh run_auto lewat policy::route_for(Video).
  let job = SendJob { kind: JobKind::Video, route: Route::DeviceDirect, prompt: full, images };
  tokio::spawn(async move {
    set_task(&tid, |t| {
      t.status = "in_progress".into();
      t.progress = 15;
    });
    match run_auto(&job, None).await {
      Ok(r) => {
        let m = r.reply.media.iter().find(|m| m.kind == "video").cloned().unwrap_or_default();
        let (_, url) = media_payload(&m, &base);
        let media_id = url.as_deref().and_then(|u| u.rsplit('/').next()).map(String::from);
        set_task(&tid, |t| {
          t.status = "completed".into();
          t.progress = 100;
          t.url = url;
          t.media_id = media_id;
        });
      }
      Err(e) => set_task(&tid, |t| {
        t.status = "failed".into();
        t.error = Some(json!({ "code": e.code(), "message": e.message() }));
      }),
    }
  });
  Ok(json!({ "id": id, "object": "video", "status": "queued", "progress": 10, "created_at": task.created_at, "model": body.get("model").and_then(|m| m.as_str()).unwrap_or("muse-video") }))
}

// ---------------------------------------------------------------------------------------------
// multipart/form-data (untuk /v1/images/edits)
// ---------------------------------------------------------------------------------------------

pub struct Part {
  pub name: String,
  pub filename: Option<String>,
  pub content_type: Option<String>,
  pub data: Vec<u8>,
}

pub fn parse_multipart(content_type: &str, body: &[u8]) -> Result<Vec<Part>, String> {
  let boundary = content_type
    .split(';')
    .map(|s| s.trim())
    .find_map(|s| s.strip_prefix("boundary="))
    .map(|b| b.trim_matches('"').to_string())
    .ok_or("missing boundary")?;
  let delim = format!("--{boundary}").into_bytes();
  let find = |hay: &[u8], needle: &[u8], from: usize| -> Option<usize> { hay.get(from..)?.windows(needle.len()).position(|w| w == needle).map(|p| p + from) };
  let mut parts = Vec::new();
  let mut pos = find(body, &delim, 0).ok_or("no parts")? + delim.len();
  loop {
    if body.get(pos..pos + 2) == Some(b"--") {
      break;
    }
    pos += 2; // CRLF
    let head_end = find(body, b"\r\n\r\n", pos).ok_or("bad part header")?;
    let head = String::from_utf8_lossy(&body[pos..head_end]).to_string();
    let data_start = head_end + 4;
    let mut next_delim = delim.clone();
    next_delim.splice(0..0, b"\r\n".iter().copied());
    let data_end = find(body, &next_delim, data_start).ok_or("unterminated part")?;
    let (mut name, mut filename, mut ctype) = (String::new(), None, None);
    for line in head.lines() {
      let low = line.to_ascii_lowercase();
      if low.starts_with("content-disposition:") {
        for attr in line.split(';').skip(1) {
          if let Some((k, v)) = attr.trim().split_once('=') {
            let v = v.trim_matches('"').to_string();
            match k.trim() {
              "name" => name = v,
              "filename" => filename = Some(v),
              _ => {}
            }
          }
        }
      } else if low.starts_with("content-type:") {
        ctype = Some(line[13..].trim().to_string());
      }
    }
    parts.push(Part { name, filename, content_type: ctype, data: body[data_start..data_end].to_vec() });
    pos = data_end + next_delim.len();
  }
  Ok(parts)
}

// ---------------------------------------------------------------------------------------------
// Server HTTP
// ---------------------------------------------------------------------------------------------

struct Runtime {
  stops: Vec<tokio::sync::oneshot::Sender<()>>,
}

fn runtime() -> &'static tokio::sync::Mutex<Runtime> {
  static R: OnceLock<tokio::sync::Mutex<Runtime>> = OnceLock::new();
  R.get_or_init(|| tokio::sync::Mutex::new(Runtime { stops: Vec::new() }))
}

static RUNNING: AtomicBool = AtomicBool::new(false);

fn last_error_cell() -> &'static Mutex<Option<String>> {
  static L: OnceLock<Mutex<Option<String>>> = OnceLock::new();
  L.get_or_init(|| Mutex::new(None))
}

fn listen_addrs() -> &'static Mutex<Vec<String>> {
  static L: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
  L.get_or_init(|| Mutex::new(Vec::new()))
}

/// Alamat 100.64.0.0/10 (CGNAT, dipakai Tailscale).
pub fn is_tailnet_ip(ip: &IpAddr) -> bool {
  match ip {
    IpAddr::V4(v4) => {
      let o = v4.octets();
      o[0] == 100 && (64..=127).contains(&o[1])
    }
    // fd7a:115c:a1e0::/48 = prefiks IPv6 Tailscale
    IpAddr::V6(v6) => {
      let s = v6.segments();
      s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
    }
  }
}

/// Peer yang boleh tersambung: loopback selalu; tailnet hanya pada mode Tailnet.
pub fn peer_allowed(peer: &IpAddr, bind: BindMode) -> bool {
  let peer = match peer {
    IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(*peer),
    p => *p,
  };
  peer.is_loopback() || (bind == BindMode::Tailnet && is_tailnet_ip(&peer))
}

/// IP tailnet perangkat ini: rute ke resolver MagicDNS Tailscale (100.100.100.100) memakai antarmuka
/// tailnet. UDP connect tidak mengirim paket.
pub fn detect_tailnet_ip() -> Option<IpAddr> {
  let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
  s.connect("100.100.100.100:53").ok()?;
  let ip = s.local_addr().ok()?.ip();
  is_tailnet_ip(&ip).then_some(ip)
}

pub fn status() -> MuseApiStatus {
  let cfg = config();
  MuseApiStatus {
    enabled: cfg.enabled,
    running: RUNNING.load(Ordering::SeqCst),
    port: cfg.port,
    bind: cfg.bind,
    endpoints: listen_addrs().lock().map(|l| l.iter().map(|a| format!("http://{a}/v1")).collect()).unwrap_or_default(),
    last_error: last_error_cell().lock().ok().and_then(|g| g.clone()),
    excluded_accounts: cfg.excluded_accounts.clone(),
    max_parallel_total: cfg.max_parallel_total,
    max_parallel_per_account: cfg.max_parallel_per_account,
    tool_emulation: cfg.tool_emulation,
    keys: cfg.keys.iter().map(|k| KeyView { id: k.id.clone(), label: k.label.clone(), prefix: k.prefix.clone(), created_ms: k.created_ms, last_used_ms: k.last_used_ms }).collect(),
    accounts: driver().map(|d| d.accounts()).unwrap_or_default(),
    in_flight: in_flight_total(),
    log: recent_log(50),
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyInput {
  pub enabled: bool,
  pub port: u16,
  pub bind: BindMode,
  pub excluded_accounts: Vec<String>,
  pub max_parallel_total: u32,
  pub max_parallel_per_account: u32,
  pub tool_emulation: bool,
}

pub async fn apply(input: ApplyInput) -> Result<MuseApiStatus, String> {
  if input.port < 1024 {
    return Err("MUSEAPI_BAD_PORT".into());
  }
  let mut cfg = config();
  cfg.enabled = input.enabled;
  cfg.port = input.port;
  cfg.bind = input.bind;
  cfg.excluded_accounts = input.excluded_accounts.into_iter().take(500).collect();
  cfg.max_parallel_total = input.max_parallel_total.min(256);
  cfg.max_parallel_per_account = input.max_parallel_per_account.min(64);
  cfg.tool_emulation = input.tool_emulation;
  save_config(&cfg)?;
  restart().await;
  Ok(status())
}

pub async fn start_if_enabled() {
  if config().enabled {
    restart().await;
  }
}

fn set_last_error(msg: Option<String>) {
  if let Ok(mut e) = last_error_cell().lock() {
    *e = msg;
  }
}

async fn restart() {
  let mut rt = runtime().lock().await;
  for tx in rt.stops.drain(..) {
    let _ = tx.send(());
  }
  RUNNING.store(false, Ordering::SeqCst);
  set_last_error(None);
  if let Ok(mut l) = listen_addrs().lock() {
    l.clear();
  }
  let cfg = config();
  if !cfg.enabled {
    return;
  }
  let mut addrs = vec![format!("127.0.0.1:{}", cfg.port)];
  if cfg.bind == BindMode::Tailnet {
    match detect_tailnet_ip() {
      Some(ip) => addrs.push(format!("{ip}:{}", cfg.port)),
      None => set_last_error(Some("MUSEAPI_NO_TAILNET".into())),
    }
  }
  for addr in addrs {
    match tokio::net::TcpListener::bind(&addr).await {
      Ok(l) => {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        rt.stops.push(tx);
        if let Ok(mut la) = listen_addrs().lock() {
          la.push(addr.clone());
        }
        RUNNING.store(true, Ordering::SeqCst);
        tokio::spawn(serve(l, cfg.bind, rx));
      }
      Err(e) => set_last_error(Some(format!("MUSEAPI_BIND {addr}: {e}"))),
    }
  }
}

/// Loop terima koneksi (juga dipakai harness dengan listener sendiri).
pub async fn serve(listener: tokio::net::TcpListener, bind: BindMode, mut stop: tokio::sync::oneshot::Receiver<()>) {
  loop {
    tokio::select! {
      _ = &mut stop => break,
      accepted = listener.accept() => match accepted {
        Ok((stream, peer)) => {
          if !peer_allowed(&peer.ip(), bind) {
            drop(stream);
            continue;
          }
          tokio::spawn(async move { handle_conn(stream, bind).await; });
        }
        Err(e) => {
          set_last_error(Some(format!("MUSEAPI_ACCEPT: {e}")));
          break;
        }
      }
    }
  }
}

async fn write_json(stream: &mut tokio::net::TcpStream, status: &str, v: &Value) {
  let _ = http::write_http_response(stream, status, &v.to_string()).await;
}

async fn write_raw(stream: &mut tokio::net::TcpStream, status: &str, mime: &str, bytes: &[u8]) {
  let head = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", bytes.len());
  let _ = stream.write_all(head.as_bytes()).await;
  let _ = stream.write_all(bytes).await;
  let _ = stream.flush().await;
}

async fn sse_start(stream: &mut tokio::net::TcpStream) -> std::io::Result<()> {
  stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n").await?;
  stream.flush().await
}

async fn sse_send(stream: &mut tokio::net::TcpStream, event: Option<&str>, data: &str) -> std::io::Result<()> {
  let mut s = String::new();
  if let Some(e) = event {
    s.push_str(&format!("event: {e}\n"));
  }
  s.push_str(&format!("data: {data}\n\n"));
  stream.write_all(s.as_bytes()).await?;
  stream.flush().await
}

fn bearer(headers: &HashMap<String, String>) -> String {
  headers
    .get("authorization")
    .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
    .map(|s| s.trim().to_string())
    .or_else(|| headers.get("x-api-key").map(|s| s.trim().to_string()))
    .unwrap_or_default()
}

async fn handle_conn(mut stream: tokio::net::TcpStream, bind: BindMode) {
  let started = now_ms();
  let (line, headers, body) = match http::read_http_request(&mut stream).await {
    Ok(r) => r,
    Err(_) => {
      write_json(&mut stream, "400 Bad Request", &json!({ "error": { "message": "bad HTTP request", "type": "invalid_request" } })).await;
      return;
    }
  };
  let mut it = line.split_whitespace();
  let method = it.next().unwrap_or("").to_string();
  let path = it.next().unwrap_or("").split('?').next().unwrap_or("").trim_end_matches('/').to_string();
  let host = headers.get("host").cloned().unwrap_or_default();
  // Mode lokal: Host wajib loopback (cegah DNS rebinding dari halaman web).
  if bind == BindMode::Loopback && !http::is_loopback_host(&host) {
    write_json(&mut stream, "403 Forbidden", &json!({ "error": { "message": "host not allowed", "type": "forbidden" } })).await;
    return;
  }
  let base_url = format!("http://{}", if host.is_empty() { "127.0.0.1".to_string() } else { host.replace(['\r', '\n', '/'], "") });

  if method == "GET" && path == "/healthz" {
    write_json(&mut stream, "200 OK", &json!({ "ok": true })).await;
    return;
  }
  // Media hasil: id acak 192 bit, tanpa key supaya klien bisa mengunduh URL yang diberikan.
  if method == "GET" {
    if let Some(id) = path.strip_prefix("/v1/media/") {
      let item = media_store().lock().ok().and_then(|m| m.get(id).map(|x| (x.mime.clone(), x.bytes.clone())));
      match item {
        Some((mime, bytes)) => write_raw(&mut stream, "200 OK", &mime, &bytes).await,
        None => write_json(&mut stream, "404 Not Found", &ApiError::NotFound.body()).await,
      }
      return;
    }
  }
  let Some(key_id) = key_id_for(&bearer(&headers)) else {
    write_json(&mut stream, "401 Unauthorized", &ApiError::Unauthorized.body()).await;
    push_log(LogEntry { at_ms: started, key_id: String::new(), endpoint: path.clone(), account: String::new(), status: "401".into(), ms: 0 });
    return;
  };
  touch_key(&key_id);
  let ctx = Ctx { base_url, key_id: key_id.clone() };
  let body_json: Value = if body.is_empty() { Value::Null } else { serde_json::from_slice(&body).unwrap_or(Value::Null) };
  let ctype = headers.get("content-type").cloned().unwrap_or_default();

  let (status, account) = route(&mut stream, &ctx, &method, &path, &body_json, &ctype, &body).await;
  push_log(LogEntry { at_ms: started, key_id, endpoint: format!("{method} {path}"), account, status, ms: now_ms().saturating_sub(started) });
}

/// Mengembalikan (status singkat untuk log, akun yang dipakai).
async fn route(stream: &mut tokio::net::TcpStream, ctx: &Ctx, method: &str, path: &str, body: &Value, ctype: &str, raw: &[u8]) -> (String, String) {
  let short = |s: &str| s.split_whitespace().next().unwrap_or("").to_string();
  match (method, path) {
    ("GET", "/v1/models") => {
      let data: Vec<Value> = MODELS.iter().map(|(id, d)| json!({ "id": id, "object": "model", "owned_by": "muse", "description": d })).collect();
      write_json(stream, "200 OK", &json!({ "object": "list", "data": data })).await;
      ("200".into(), String::new())
    }
    ("POST", "/v1/chat/completions") => chat_completions(stream, body).await,
    ("POST", "/v1/responses") => responses(stream, body).await,
    ("POST", "/v1/images/generations") => {
      let refs: Vec<String> = body.get("images").and_then(|i| i.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
      let (res, acc) = images_generate(ctx, body, refs).await;
      respond(stream, res, acc).await
    }
    ("POST", "/v1/images/edits") => {
      let (body2, refs) = if ctype.to_ascii_lowercase().starts_with("multipart/form-data") {
        match parse_multipart(ctype, raw) {
          Ok(parts) => {
            use base64::Engine;
            let mut b = serde_json::Map::new();
            let mut refs = Vec::new();
            for p in parts {
              if p.filename.is_some() || p.name.starts_with("image") {
                if p.filename.is_some() {
                  let mime = p.content_type.clone().unwrap_or_else(|| "image/png".into());
                  refs.push(format!("data:{mime};base64,{}", b64().encode(&p.data)));
                } else {
                  refs.push(String::from_utf8_lossy(&p.data).trim().to_string());
                }
              } else {
                b.insert(p.name, Value::String(String::from_utf8_lossy(&p.data).to_string()));
              }
            }
            (Value::Object(b), refs)
          }
          Err(e) => {
            let err = ApiError::BadRequest(format!("multipart: {e}"));
            write_json(stream, err.status(), &err.body()).await;
            return (short(err.status()), String::new());
          }
        }
      } else {
        let mut refs: Vec<String> = body.get("images").and_then(|i| i.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from).or_else(|| x.get("image_url").and_then(|u| u.as_str()).map(String::from))).collect()).unwrap_or_default();
        for k in ["image", "image_url"] {
          if let Some(v) = body.get(k).and_then(|x| x.as_str()) {
            refs.push(v.to_string());
          }
        }
        (body.clone(), refs)
      };
      let (res, acc) = images_generate(ctx, &body2, refs).await;
      respond(stream, res, acc).await
    }
    ("POST", "/v1/videos") | ("POST", "/v1/videos/generations") => {
      let res = video_create(ctx, body).await;
      respond(stream, res, String::new()).await
    }
    ("GET", p) if p.starts_with("/v1/videos/") => {
      let rest = p.trim_start_matches("/v1/videos/").trim_start_matches("generations/");
      let (id, content) = match rest.strip_suffix("/content") {
        Some(id) => (id, true),
        None => (rest, false),
      };
      match get_video_task(id) {
        Some(t) if content => {
          let item = t.media_id.as_deref().and_then(|mid| media_store().lock().ok().and_then(|m| m.get(mid).map(|x| (x.mime.clone(), x.bytes.clone()))));
          match item {
            Some((mime, bytes)) => {
              write_raw(stream, "200 OK", &mime, &bytes).await;
              ("200".into(), String::new())
            }
            None => respond(stream, Err(ApiError::NotFound), String::new()).await,
          }
        }
        Some(t) => {
          let mut v = serde_json::to_value(&t).unwrap_or(Value::Null);
          v["object"] = json!("video");
          write_json(stream, "200 OK", &v).await;
          ("200".into(), String::new())
        }
        None => respond(stream, Err(ApiError::NotFound), String::new()).await,
      }
    }
    _ => respond(stream, Err(ApiError::NotFound), String::new()).await,
  }
}

async fn respond(stream: &mut tokio::net::TcpStream, res: Result<Value, ApiError>, account: String) -> (String, String) {
  match res {
    Ok(v) => {
      write_json(stream, "200 OK", &v).await;
      ("200".into(), account)
    }
    Err(e) => {
      write_json(stream, e.status(), &e.body()).await;
      let acc = match &e {
        ApiError::Muse { account, .. } => account.clone(),
        _ => account,
      };
      (e.status().split_whitespace().next().unwrap_or("").to_string(), acc)
    }
  }
}

/// Teruskan progres kumulatif sebagai delta. Teks yang ditulis ulang (bukan kelanjutan) tidak
/// dikirim; sisa dikirim di akhir bila masih kelanjutan.
struct DeltaTracker {
  sent: String,
}

impl DeltaTracker {
  fn delta(&mut self, full: &str) -> Option<String> {
    if full.len() > self.sent.len() && full.starts_with(&self.sent) {
      let d = full[self.sent.len()..].to_string();
      self.sent = full.to_string();
      Some(d)
    } else {
      None
    }
  }
}

async fn run_streaming(job: SendJob, stream: &mut tokio::net::TcpStream, fmt: &mut (dyn FnMut(&str) -> (Option<String>, String) + Send)) -> Result<JobResult, ApiError> {
  let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
  let handle = tokio::spawn(async move { run_auto(&job, Some(tx)).await });
  let mut tracker = DeltaTracker { sent: String::new() };
  let mut alive = true;
  while let Some(full) = rx.recv().await {
    if alive {
      if let Some(d) = tracker.delta(&full) {
        let (ev, data) = fmt(&d);
        alive = sse_send(stream, ev.as_deref(), &data).await.is_ok();
      }
    }
  }
  let res = handle.await.map_err(|e| ApiError::Internal(e.to_string()))?;
  if let Ok(r) = &res {
    if alive {
      if let Some(d) = tracker.delta(&r.reply.text) {
        let (ev, data) = fmt(&d);
        let _ = sse_send(stream, ev.as_deref(), &data).await;
      }
    }
  }
  res
}

async fn chat_completions(stream: &mut tokio::net::TcpStream, body: &Value) -> (String, String) {
  let prep = match prepare_chat(body).await {
    Ok(p) => p,
    Err(e) => return respond(stream, Err(e), String::new()).await,
  };
  let streaming = body.get("stream").and_then(|s| s.as_bool()).unwrap_or(false);
  if !streaming {
    let res = run_auto(&prep.job, None).await;
    return match res {
      Ok(r) => {
        let v = chat_completion_body(&prep.model, &prep.job.prompt, &r.reply.text, &prep.tools);
        respond(stream, Ok(v), r.account).await
      }
      Err(e) => respond(stream, Err(e), String::new()).await,
    };
  }
  if sse_start(stream).await.is_err() {
    return ("499".into(), String::new());
  }
  let id = new_id("chatcmpl-");
  let created = now_ms() / 1000;
  let model = prep.model.clone();
  let chunk = |delta: Value, finish: Value| json!({ "id": id, "object": "chat.completion.chunk", "created": created, "model": model, "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }] }).to_string();
  let _ = sse_send(stream, None, &chunk(json!({ "role": "assistant", "content": "" }), Value::Null)).await;
  let with_tools = !prep.tools.is_empty();
  let res = if with_tools {
    // Tool call baru bisa dibaca setelah balasan lengkap.
    run_auto(&prep.job, None).await
  } else {
    let mut fmt = |d: &str| (None, chunk(json!({ "content": d }), Value::Null));
    run_streaming(prep.job.clone(), stream, &mut fmt).await
  };
  match res {
    Ok(r) => {
      if with_tools {
        let full = chat_completion_body(&prep.model, &prep.job.prompt, &r.reply.text, &prep.tools);
        let msg = &full["choices"][0]["message"];
        if let Some(tcs) = msg.get("tool_calls").and_then(|t| t.as_array()) {
          if let Some(c) = msg.get("content").and_then(|c| c.as_str()) {
            let _ = sse_send(stream, None, &chunk(json!({ "content": c }), Value::Null)).await;
          }
          let calls: Vec<Value> = tcs.iter().enumerate().map(|(i, t)| { let mut t = t.clone(); t["index"] = json!(i); t }).collect();
          let _ = sse_send(stream, None, &chunk(json!({ "tool_calls": calls }), Value::Null)).await;
          let _ = sse_send(stream, None, &chunk(json!({}), json!("tool_calls"))).await;
        } else {
          let _ = sse_send(stream, None, &chunk(json!({ "content": msg.get("content").cloned().unwrap_or(Value::Null) }), Value::Null)).await;
          let _ = sse_send(stream, None, &chunk(json!({}), json!("stop"))).await;
        }
      } else {
        let _ = sse_send(stream, None, &chunk(json!({}), json!("stop"))).await;
      }
      let _ = sse_send(stream, None, "[DONE]").await;
      ("200".into(), r.account)
    }
    Err(e) => {
      let _ = sse_send(stream, None, &e.body().to_string()).await;
      let _ = sse_send(stream, None, "[DONE]").await;
      let acc = if let ApiError::Muse { account, .. } = &e { account.clone() } else { String::new() };
      (e.status().split_whitespace().next().unwrap_or("").to_string(), acc)
    }
  }
}

async fn responses(stream: &mut tokio::net::TcpStream, body: &Value) -> (String, String) {
  let mut chat_body = body.clone();
  chat_body["messages"] = Value::Array(responses_to_messages(body));
  let prep = match prepare_chat(&chat_body).await {
    Ok(p) => p,
    Err(e) => return respond(stream, Err(e), String::new()).await,
  };
  let resp_id = new_id("resp_");
  let streaming = body.get("stream").and_then(|s| s.as_bool()).unwrap_or(false);
  if !streaming {
    return match run_auto(&prep.job, None).await {
      Ok(r) => {
        let v = responses_body(&resp_id, &prep.model, &prep.job.prompt, &r.reply.text, &prep.tools);
        respond(stream, Ok(v), r.account).await
      }
      Err(e) => respond(stream, Err(e), String::new()).await,
    };
  }
  if sse_start(stream).await.is_err() {
    return ("499".into(), String::new());
  }
  let mut seq = 0u64;
  let mut ev = |ty: &str, mut v: Value| {
    seq += 1;
    v["type"] = json!(ty);
    v["sequence_number"] = json!(seq);
    (ty.to_string(), v.to_string())
  };
  let created = json!({ "id": resp_id, "object": "response", "status": "in_progress", "model": prep.model, "output": [] });
  let (t, d) = ev("response.created", json!({ "response": created }));
  let _ = sse_send(stream, Some(&t), &d).await;
  let msg_id = new_id("msg_");
  let with_tools = !prep.tools.is_empty();
  let res = if with_tools {
    run_auto(&prep.job, None).await
  } else {
    let (t, d) = ev("response.output_item.added", json!({ "output_index": 0, "item": { "type": "message", "id": msg_id, "status": "in_progress", "role": "assistant", "content": [] } }));
    let _ = sse_send(stream, Some(&t), &d).await;
    let (t, d) = ev("response.content_part.added", json!({ "item_id": msg_id, "output_index": 0, "content_index": 0, "part": { "type": "output_text", "text": "", "annotations": [] } }));
    let _ = sse_send(stream, Some(&t), &d).await;
    let seq_cell = std::sync::atomic::AtomicU64::new(seq);
    let mid = msg_id.clone();
    let mut fmt = |delta: &str| {
      let n = seq_cell.fetch_add(1, Ordering::SeqCst) + 1;
      let data = json!({ "type": "response.output_text.delta", "sequence_number": n, "item_id": mid, "output_index": 0, "content_index": 0, "delta": delta }).to_string();
      (Some("response.output_text.delta".to_string()), data)
    };
    let res = run_streaming(prep.job.clone(), stream, &mut fmt).await;
    seq = seq_cell.load(Ordering::SeqCst);
    res
  };
  let mut ev = |ty: &str, mut v: Value| {
    seq += 1;
    v["type"] = json!(ty);
    v["sequence_number"] = json!(seq);
    (ty.to_string(), v.to_string())
  };
  match res {
    Ok(r) => {
      let full = responses_body(&resp_id, &prep.model, &prep.job.prompt, &r.reply.text, &prep.tools);
      if !with_tools {
        let text = full["output_text"].clone();
        let (t, d) = ev("response.output_text.done", json!({ "item_id": msg_id, "output_index": 0, "content_index": 0, "text": text }));
        let _ = sse_send(stream, Some(&t), &d).await;
        let item = full["output"][0].clone();
        let (t, d) = ev("response.output_item.done", json!({ "output_index": 0, "item": item }));
        let _ = sse_send(stream, Some(&t), &d).await;
      } else if let Some(items) = full["output"].as_array() {
        for (i, item) in items.iter().enumerate() {
          let (t, d) = ev("response.output_item.added", json!({ "output_index": i, "item": item }));
          let _ = sse_send(stream, Some(&t), &d).await;
          let (t, d) = ev("response.output_item.done", json!({ "output_index": i, "item": item }));
          let _ = sse_send(stream, Some(&t), &d).await;
        }
      }
      let (t, d) = ev("response.completed", json!({ "response": full }));
      let _ = sse_send(stream, Some(&t), &d).await;
      ("200".into(), r.account)
    }
    Err(e) => {
      let (t, d) = ev("response.failed", json!({ "response": { "id": resp_id, "object": "response", "status": "failed", "error": { "code": e.code(), "message": e.message() } } }));
      let _ = sse_send(stream, Some(&t), &d).await;
      let acc = if let ApiError::Muse { account, .. } = &e { account.clone() } else { String::new() };
      (e.status().split_whitespace().next().unwrap_or("").to_string(), acc)
    }
  }
}

/// Untuk harness: buat key tanpa PIN.
pub fn create_key_for_tests(label: &str) -> String {
  create_key_unchecked(label).unwrap_or_default()
}

pub fn set_config_for_tests(cfg: MuseApiConfig) {
  let _ = save_config(&cfg);
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn flatten_single_and_multi() {
    let one = flatten_messages(&[json!({"role":"user","content":"hai"})], &[]);
    assert_eq!(one.text, "hai");
    let multi = flatten_messages(
      &[
        json!({"role":"system","content":"be brief"}),
        json!({"role":"user","content":[{"type":"text","text":"lihat"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}),
        json!({"role":"assistant","content":"ok"}),
        json!({"role":"user","content":"lagi"}),
      ],
      &[],
    );
    assert!(multi.text.starts_with("<system_instructions>\nbe brief\n</system_instructions>"));
    assert!(multi.text.contains("[User]\nlihat") && multi.text.contains("[Assistant]\nok") && multi.text.contains("[Instruction]"));
    assert_eq!(multi.images, vec!["data:image/png;base64,AAAA".to_string()]);
  }

  #[test]
  fn tool_extraction() {
    let names = vec!["get_weather".to_string(), "terminal".to_string()];
    let (c, rest) = extract_tool_calls("Checking.\n<tool_call>\n{\"name\": \"get_weather\", \"arguments\": {\"city\": \"Malang\"}}\n</tool_call>", &names);
    assert_eq!(c.len(), 1);
    assert_eq!(c[0].name, "get_weather");
    assert_eq!(c[0].arguments, "{\"city\":\"Malang\"}");
    assert_eq!(rest, "Checking.");
    let (c, _) = extract_tool_calls("```json\n{\"tool_calls\": [{\"name\": \"bash\", \"arguments\": {\"cmd\": \"ls\"}}]}\n```", &names);
    assert_eq!(c[0].name, "terminal");
    let (c, rest) = extract_tool_calls("{\"name\":\"unknown\",\"arguments\":{}}", &names);
    assert!(c.is_empty());
    assert_eq!(rest, "{\"name\":\"unknown\",\"arguments\":{}}");
    let (c, rest) = extract_tool_calls("plain answer", &names);
    assert!(c.is_empty() && rest == "plain answer");
    // Tag tak tertutup tidak membuat pemindaian berulang (linear).
    let big = "<tool_call>".repeat(5000);
    let (c, _) = extract_tool_calls(&big, &names);
    assert!(c.is_empty());
  }

  #[test]
  fn responses_input_conversion() {
    let m = responses_to_messages(&json!({"instructions":"sys","input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]},{"type":"function_call","call_id":"c1","name":"f","arguments":"{}"},{"type":"function_call_output","call_id":"c1","output":"42"}]}));
    assert_eq!(m.len(), 4);
    assert_eq!(m[0]["role"], "system");
    assert_eq!(m[3]["role"], "tool");
    let flat = flatten_messages(&m, &[]);
    assert!(flat.text.contains("[Tool Output (c1)]\n42"));
  }

  #[test]
  fn peer_rules() {
    let lo: IpAddr = "127.0.0.1".parse().unwrap();
    let ts: IpAddr = "100.101.102.103".parse().unwrap();
    let lan: IpAddr = "192.168.1.5".parse().unwrap();
    let pub_ip: IpAddr = "8.8.8.8".parse().unwrap();
    let mapped: IpAddr = "::ffff:100.64.0.1".parse().unwrap();
    assert!(peer_allowed(&lo, BindMode::Loopback));
    assert!(!peer_allowed(&ts, BindMode::Loopback));
    assert!(peer_allowed(&ts, BindMode::Tailnet));
    assert!(peer_allowed(&mapped, BindMode::Tailnet));
    assert!(!peer_allowed(&lan, BindMode::Tailnet));
    assert!(!peer_allowed(&pub_ip, BindMode::Tailnet));
  }

  #[test]
  fn multipart_parse() {
    let body = b"--XYZ\r\nContent-Disposition: form-data; name=\"prompt\"\r\n\r\nmake it blue\r\n--XYZ\r\nContent-Disposition: form-data; name=\"image\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n\x89PNG\r\n--XYZ--\r\n";
    let parts = parse_multipart("multipart/form-data; boundary=XYZ", body).unwrap();
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].name, "prompt");
    assert_eq!(parts[0].data, b"make it blue");
    assert_eq!(parts[1].filename.as_deref(), Some("a.png"));
    assert_eq!(parts[1].data, b"\x89PNG");
  }

  #[test]
  fn prompts() {
    assert!(build_image_prompt("a cat", 0, "9:16", "").contains("9:16 vertical"));
    assert!(build_image_prompt("a cat", 2, "", "").contains("2 reference images"));
    assert!(build_video_prompt("waves", 0, "", "1280x720", 6).contains("about 6 seconds") );
  }
}
