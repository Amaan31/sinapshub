//! Sinaps Hub Gelombang H (item 2a): mesin Sinaps Hub untuk agen CLI lewat MCP.
//!
//! - Tool `machine_list` / `machine_exec` (skema dari `sinaps_exec::tool_schemas()`).
//! - Server MCP-mesin tersendiri, lintas platform (desktop + Android): HTTP di 127.0.0.1:<port>,
//!   token Bearer, pairing 6 digit (`POST /pair`), bawaan MATI. Server desktop lama (`mcp_bridge`)
//!   memakai dispatcher yang sama (`handle_http`) dan menambah tool desktopnya lewat `ExtraTools`.
//! - Transport "streamable HTTP" (modelcontextprotocol.io):
//!   * era lama (2024-11-05 … 2025-11-25): `initialize` + `Mcp-Session-Id`, notifikasi → 202,
//!     GET → 405 (tanpa SSE), DELETE mengakhiri sesi, sesi tak dikenal → 404;
//!   * 2026-07-28: tanpa initialize/sesi, versi per request di `params._meta`, `server/discover`,
//!     header `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` dicocokkan dengan body (-32020),
//!     versi tak didukung → 400 (-32022), method tak dikenal → 404, hasil berisi `resultType`.
//! - Satu `AgentMachines` per sesi klien (holder kind "agent", id `agent:mcp:<klien>:<sesi>`,
//!   label "<klien> (MCP)"); sesi idle > 2 menit dibuang → kunci dilepas (Drop).
//! - Perintah berbahaya SELALU lewat kartu persetujuan global (event `sinaps-machine-approval`),
//!   perintah aman mengikuti mode (bawaan tanya tiap perintah). Tidak dijawab 5 menit → ditolak.
#![cfg_attr(not(desktop), allow(dead_code))]
use crate::sinaps_exec::{self, AgentMachines, Prepared};
use crate::sinaps_mcp_http as http;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

pub const CONFIG_FILE: &str = "sinaps-mcp-machines.json";
pub const DEFAULT_PORT: u16 = 19733;
pub const APPROVAL_EVENT: &str = "sinaps-machine-approval";
pub const APPROVAL_DONE_EVENT: &str = "sinaps-machine-approval-done";
pub const MODERN_VERSION: &str = "2026-07-28";
pub const LEGACY_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT: &str = "io.modelcontextprotocol/clientInfo";
const SESSION_IDLE_MS: u64 = 2 * 60 * 1000;
const MAX_SESSIONS: usize = 32;
const MAX_PENDING_APPROVALS: usize = 5;
const PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
/// Token per klien (hasil pairing / salin token). Yang tertua dibuang bila lebih dari ini.
const MAX_CLIENT_TOKENS: usize = 16;
/// Turunan PIN sama dengan frontend (`store.ts`): PBKDF2-SHA256 150.000 putaran atas "hash:<pin>".
const PIN_ITERATIONS: u32 = 150_000;
const PIN_MAX_FAILS: u32 = 5;
const PIN_LOCK_MS: u64 = 60 * 1000;

fn t<'a>(zh: &'a str, en: &'a str, id: &'a str) -> &'a str {
  crate::session_manager::ui_text(zh, en, id)
}

fn now_ms() -> u64 {
  crate::sinaps_leases::now_ms()
}

// ---------------------------------------------------------------------------------------------
// Pengaturan
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
  /// Setiap perintah (aman atau berbahaya) menunggu kartu persetujuan.
  #[default]
  AlwaysAsk,
  /// Perintah aman langsung jalan; perintah berbahaya tetap lewat kartu.
  AutoSafe,
}

fn default_port() -> u16 {
  DEFAULT_PORT
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinesMcpConfig {
  #[serde(default)]
  pub enabled: bool,
  #[serde(default = "default_port")]
  pub port: u16,
  #[serde(default)]
  pub approval_mode: ApprovalMode,
  /// Token terenkripsi (`sinaps_secrets`); tidak pernah teks polos di file.
  #[serde(default)]
  pub token_sealed: String,
  /// Token per klien: hanya hash SHA-256 yang disimpan. Tiap klien punya sesi/kunci sendiri.
  #[serde(default)]
  pub client_tokens: Vec<ClientToken>,
  /// Pemeriksa PIN di backend (salt + hash hex). Salin/ganti token hanya lolos bila PIN cocok di sini,
  /// bukan cuma di frontend.
  #[serde(default)]
  pub pin_salt: String,
  #[serde(default)]
  pub pin_hash: String,
  /// Hitungan salah PIN + batas kunci, disimpan supaya tidak hilang saat app dibuka ulang.
  #[serde(default)]
  pub pin_fails: u32,
  #[serde(default)]
  pub pin_locked_until_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientToken {
  pub id: String,
  pub label: String,
  pub hash: String,
  pub created_ms: u64,
}

impl Default for MachinesMcpConfig {
  fn default() -> Self {
    Self {
      enabled: false,
      port: DEFAULT_PORT,
      approval_mode: ApprovalMode::AlwaysAsk,
      token_sealed: String::new(),
      client_tokens: Vec::new(),
      pin_salt: String::new(),
      pin_hash: String::new(),
      pin_fails: 0,
      pin_locked_until_ms: 0,
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinesMcpStatus {
  pub supported: bool,
  pub enabled: bool,
  pub running: bool,
  pub port: u16,
  pub endpoint: String,
  pub approval_mode: ApprovalMode,
  pub last_error: Option<String>,
  pub sessions: usize,
  pub pending_approvals: usize,
  /// Jumlah token klien yang masih berlaku.
  pub client_tokens: usize,
  /// PIN sudah terdaftar di backend (dibutuhkan untuk salin/ganti token).
  pub pin_set: bool,
}

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

fn config_lock() -> &'static Mutex<MachinesMcpConfig> {
  static C: OnceLock<Mutex<MachinesMcpConfig>> = OnceLock::new();
  C.get_or_init(|| {
    let cfg = DATA_DIR
      .get()
      .and_then(|d| std::fs::read_to_string(d.join(CONFIG_FILE)).ok())
      .and_then(|s| serde_json::from_str::<MachinesMcpConfig>(&s).ok())
      .unwrap_or_default();
    Mutex::new(cfg)
  })
}

fn token_cache() -> &'static Mutex<Option<String>> {
  static T: OnceLock<Mutex<Option<String>>> = OnceLock::new();
  T.get_or_init(|| Mutex::new(None))
}

pub fn init(data_dir: &Path) {
  let _ = DATA_DIR.set(data_dir.to_path_buf());
  let _ = config_lock();
}

pub fn config() -> MachinesMcpConfig {
  config_lock().lock().map(|c| c.clone()).unwrap_or_default()
}

pub fn approval_mode() -> ApprovalMode {
  config().approval_mode
}

fn secrets_store() -> Option<PathBuf> {
  DATA_DIR.get().map(|d| d.join("accounts.json"))
}

fn save_config(cfg: &MachinesMcpConfig) -> Result<(), String> {
  let d = DATA_DIR.get().ok_or_else(|| "MCPM_NOT_READY".to_string())?;
  std::fs::create_dir_all(d).map_err(|e| format!("MCPM_WRITE: {e}"))?;
  let tmp = d.join(format!("{CONFIG_FILE}.tmp"));
  std::fs::write(&tmp, serde_json::to_vec_pretty(cfg).unwrap_or_default()).map_err(|e| format!("MCPM_WRITE: {e}"))?;
  std::fs::rename(&tmp, d.join(CONFIG_FILE)).map_err(|e| format!("MCPM_WRITE: {e}"))
}

/// Token server MCP-mesin (dibuat & disegel saat pertama dibutuhkan). Hanya untuk server dan
/// tombol "salin token" (frontend meminta PIN dulu); jangan dicatat ke log.
pub fn token() -> Result<String, String> {
  if let Some(tok) = token_cache().lock().ok().and_then(|g| g.clone()) {
    return Ok(tok);
  }
  let store = secrets_store().ok_or_else(|| "MCPM_NOT_READY".to_string())?;
  let mut cfg = config();
  if !cfg.token_sealed.is_empty() {
    if let Some(tok) = crate::sinaps_secrets::open_text(&store, &cfg.token_sealed) {
      if let Ok(mut g) = token_cache().lock() {
        *g = Some(tok.clone());
      }
      return Ok(tok);
    }
  }
  let tok = http::generate_token();
  cfg.token_sealed = crate::sinaps_secrets::seal_text(&store, &tok)?;
  save_config(&cfg)?;
  if let Ok(mut c) = config_lock().lock() {
    c.token_sealed = cfg.token_sealed.clone();
  }
  if let Ok(mut g) = token_cache().lock() {
    *g = Some(tok.clone());
  }
  Ok(tok)
}

/// Ganti token: klien lama langsung ditolak (401) dan semua sesi dibuang.
pub async fn rotate_token() -> Result<MachinesMcpStatus, String> {
  let store = secrets_store().ok_or_else(|| "MCPM_NOT_READY".to_string())?;
  let tok = http::generate_token();
  let mut cfg = config();
  cfg.token_sealed = crate::sinaps_secrets::seal_text(&store, &tok)?;
  cfg.client_tokens.clear();
  save_config(&cfg)?;
  if let Ok(mut c) = config_lock().lock() {
    *c = cfg.clone();
  }
  if let Ok(mut g) = token_cache().lock() {
    *g = Some(tok);
  }
  drop_all_sessions();
  restart().await;
  Ok(status())
}

// ---------------------------------------------------------------------------------------------
// Token per klien + PIN di backend
// ---------------------------------------------------------------------------------------------

fn sha256_hex(s: &str) -> String {
  use sha2::{Digest, Sha256};
  Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
  if s.len() % 2 != 0 {
    return None;
  }
  (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// Buat token baru untuk satu klien (disimpan sebagai hash). Token utama tidak pernah keluar dari app.
pub fn issue_client_token(label: &str) -> Result<String, String> {
  let tok = http::generate_token();
  let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
  let mut cfg = config();
  cfg.client_tokens.push(ClientToken { id, label: label.chars().take(40).collect(), hash: sha256_hex(&tok), created_ms: now_ms() });
  while cfg.client_tokens.len() > MAX_CLIENT_TOKENS {
    cfg.client_tokens.remove(0);
  }
  save_config(&cfg)?;
  if let Ok(mut c) = config_lock().lock() {
    c.client_tokens = cfg.client_tokens.clone();
  }
  Ok(tok)
}

/// Id token klien yang cocok (dibandingkan dalam waktu konstan), atau None.
fn client_token_id(presented: &str) -> Option<String> {
  if presented.is_empty() {
    return None;
  }
  let h = sha256_hex(presented);
  let cfg = config();
  let mut found = None;
  for ct in &cfg.client_tokens {
    if http::constant_time_eq(&h, &ct.hash) {
      found = Some(ct.id.clone());
    }
  }
  found
}

fn pin_digest(pin: &str, salt: &[u8]) -> String {
  let mut out = [0u8; 32];
  pbkdf2::pbkdf2_hmac::<sha2::Sha256>(format!("hash:{pin}").as_bytes(), salt, PIN_ITERATIONS, &mut out);
  out.iter().map(|b| format!("{b:02x}")).collect()
}

/// Simpan hitungan salah PIN (ke memori + file).
fn store_pin_fails(fails: u32, locked_until_ms: u64) {
  let mut cfg = config();
  if cfg.pin_fails == fails && cfg.pin_locked_until_ms == locked_until_ms {
    return;
  }
  cfg.pin_fails = fails;
  cfg.pin_locked_until_ms = locked_until_ms;
  let _ = save_config(&cfg);
  if let Ok(mut c) = config_lock().lock() {
    c.pin_fails = fails;
    c.pin_locked_until_ms = locked_until_ms;
  }
}

pub fn pin_is_set() -> bool {
  let cfg = config();
  !cfg.pin_salt.is_empty() && !cfg.pin_hash.is_empty()
}

/// Periksa PIN di backend. Gagal 5x berturut-turut → dikunci 60 detik (tetap berlaku setelah app
/// dibuka ulang karena hitungannya disimpan di file konfigurasi).
pub fn verify_pin(pin: &str) -> Result<(), String> {
  let now = now_ms();
  let cfg = config();
  if cfg.pin_locked_until_ms > now {
    return Err("MCPM_PIN_LOCKED".into());
  }
  let Some(salt) = hex_decode(&cfg.pin_salt).filter(|_| !cfg.pin_hash.is_empty()) else {
    return Err("MCPM_PIN_NOT_SET".into());
  };
  if http::constant_time_eq(&pin_digest(pin, &salt), &cfg.pin_hash) {
    store_pin_fails(0, 0);
    return Ok(());
  }
  let fails = cfg.pin_fails + 1;
  if fails >= PIN_MAX_FAILS {
    store_pin_fails(0, now + PIN_LOCK_MS);
  } else {
    store_pin_fails(fails, 0);
  }
  Err("MCPM_PIN_WRONG".into())
}

/// Daftarkan/ganti PIN di backend. Belum ada → didaftarkan (sekali, saat PIN pertama dipakai);
/// sudah ada → wajib PIN lama yang benar.
pub fn pin_sync(pin: &str, old_pin: Option<&str>) -> Result<(), String> {
  if pin.len() != 6 || !pin.chars().all(|c| c.is_ascii_digit()) {
    return Err("MCPM_PIN_FORMAT".into());
  }
  if pin_is_set() {
    match old_pin {
      Some(old) => verify_pin(old)?,
      // Sudah sama → tidak ada yang diubah.
      None => return verify_pin(pin),
    }
  }
  let mut salt = [0u8; 16];
  rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut salt);
  let mut cfg = config();
  cfg.pin_salt = salt.iter().map(|b| format!("{b:02x}")).collect();
  cfg.pin_hash = pin_digest(pin, &salt);
  save_config(&cfg)?;
  if let Ok(mut c) = config_lock().lock() {
    c.pin_salt = cfg.pin_salt.clone();
    c.pin_hash = cfg.pin_hash.clone();
  }
  Ok(())
}

/// Gelombang V: perbaiki catatan PIN backend agar sama dengan PIN brankas frontend.
/// Dipanggil frontend HANYA setelah PIN terbukti benar untuk brankas (brankas terbuka di sesi
/// ini, PIN ketikan lolos verifikasi frontend, atau PIN lama terbukti saat ganti PIN) tetapi
/// catatan backend menolaknya — tanda sinkronisasi lama gagal diam-diam dan kedua catatan beda.
/// Hanya jendela manager yang boleh memanggil (dijaga di lib.rs); kunci ADB tidak disentuh di
/// sini, jadi kunci yang dibungkus PIN lain tetap gagal sebagai ADB_KEY_PIN_MISMATCH.
pub fn pin_repair(pin: &str) -> Result<(), String> {
  if pin.len() != 6 || !pin.chars().all(|c| c.is_ascii_digit()) {
    return Err("MCPM_PIN_FORMAT".into());
  }
  let mut salt = [0u8; 16];
  rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut salt);
  let mut cfg = config();
  cfg.pin_salt = salt.iter().map(|b| format!("{b:02x}")).collect();
  cfg.pin_hash = pin_digest(pin, &salt);
  cfg.pin_fails = 0;
  cfg.pin_locked_until_ms = 0;
  save_config(&cfg)?;
  if let Ok(mut c) = config_lock().lock() {
    c.pin_salt = cfg.pin_salt.clone();
    c.pin_hash = cfg.pin_hash.clone();
    c.pin_fails = 0;
    c.pin_locked_until_ms = 0;
  }
  Ok(())
}

/// Salin token (dari UI): PIN diperiksa di backend, lalu dibuatkan token klien baru.
pub fn token_for_copy(pin: &str) -> Result<String, String> {
  verify_pin(pin)?;
  issue_client_token("copied")
}

pub async fn rotate_token_with_pin(pin: &str) -> Result<MachinesMcpStatus, String> {
  verify_pin(pin)?;
  rotate_token().await
}

// ---------------------------------------------------------------------------------------------
// Event ke frontend (diisi lib.rs; harness memakai penangkap)
// ---------------------------------------------------------------------------------------------

type Emitter = Arc<dyn Fn(&str, &Value) + Send + Sync>;

fn emitter_lock() -> &'static Mutex<Option<Emitter>> {
  static E: OnceLock<Mutex<Option<Emitter>>> = OnceLock::new();
  E.get_or_init(|| Mutex::new(None))
}

pub fn set_emitter(f: Emitter) {
  if let Ok(mut g) = emitter_lock().lock() {
    *g = Some(f);
  }
}

fn emit(event: &str, payload: &Value) {
  let f = emitter_lock().lock().ok().and_then(|g| g.clone());
  if let Some(f) = f {
    f(event, payload);
  }
}

// ---------------------------------------------------------------------------------------------
// Kartu persetujuan global
// ---------------------------------------------------------------------------------------------

static APPROVAL_TIMEOUT_MS: AtomicU64 = AtomicU64::new(5 * 60 * 1000);

/// Untuk uji: perpendek batas tunggu kartu.
#[doc(hidden)]
pub fn set_approval_timeout_ms(ms: u64) {
  APPROVAL_TIMEOUT_MS.store(ms.max(10), Ordering::SeqCst);
}

fn pending_lock() -> &'static Mutex<HashMap<String, Value>> {
  static P: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
  P.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalOutcome {
  AllowOnce,
  AllowSession,
  Deny,
  Timeout,
  TooMany,
  /// Sesi klien dibuang saat kartu masih menunggu.
  SessionEnded,
  /// Perintah berbahaya "diizinkan" tanpa PIN yang diperiksa backend (Gelombang I).
  PinMissing,
}

/// Kartu yang sedang menunggu (untuk frontend yang baru dibuka).
pub fn pending_approvals() -> Vec<Value> {
  let mut list: Vec<Value> = pending_lock().lock().map(|m| m.values().cloned().collect()).unwrap_or_default();
  list.sort_by_key(|v| v.get("createdAtMs").and_then(Value::as_u64).unwrap_or(0));
  list
}

/// Jawaban dari kartu. Hanya id milik server MCP-mesin yang bisa dijawab di sini (bukan kartu
/// desktop lain). Perintah berbahaya tidak bisa "izinkan sesi ini": diturunkan jadi sekali.
pub fn answer_approval(id: &str, decision: &str) -> bool {
  let card = pending_lock().lock().ok().and_then(|m| m.get(id).cloned());
  let Some(card) = card else { return false };
  let dangerous = card.get("dangerous").and_then(Value::as_bool).unwrap_or(true);
  let decision = match decision {
    "allow_session" if dangerous => "allow_once",
    "allow_once" | "allow_session" | "deny" => decision,
    _ => return false,
  };
  crate::desktop_tools::resolve_pending_desktop_approval(id, decision)
}

async fn ask_approval(client: &str, p: &Prepared, ended: &AtomicBool) -> ApprovalOutcome {
  let id = format!("mcpm-{}", uuid::Uuid::new_v4().simple());
  let created = now_ms();
  let timeout_ms = APPROVAL_TIMEOUT_MS.load(Ordering::SeqCst);
  let card = json!({
    "id": id,
    "client": client,
    "machine": p.machine.label,
    "machineRef": p.machine.machine_ref,
    "summary": p.card_summary(),
    "dangerous": !p.danger.is_empty(),
    "reason": sinaps_exec::danger_text(&p.danger),
    "allowSession": p.danger.is_empty(),
    "pinRequired": !p.danger.is_empty(),
    "createdAtMs": created,
    "expiresAtMs": created + timeout_ms,
  });
  {
    let Ok(mut m) = pending_lock().lock() else { return ApprovalOutcome::Deny };
    if m.len() >= MAX_PENDING_APPROVALS {
      return ApprovalOutcome::TooMany;
    }
    m.insert(id.clone(), card.clone());
  }
  let dangerous = !p.danger.is_empty();
  let pin_binding = crate::sinaps_pin_gate::binding(&p.machine.machine_ref, &p.command);
  if dangerous {
    crate::sinaps_pin_gate::expect(&id, &pin_binding);
  }
  let mut rx = crate::desktop_tools::register_approval_waiter(id.clone());
  emit(APPROVAL_EVENT, &card);
  let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
  // Menunggu jawaban, batas waktu, atau sesi dibuang (dicek tiap 200 ms) — mana yang duluan.
  let outcome = loop {
    tokio::select! {
      r = &mut rx => break match r {
        Ok(d) if d == "allow_once" => ApprovalOutcome::AllowOnce,
        Ok(d) if d == "allow_session" => ApprovalOutcome::AllowSession,
        _ => ApprovalOutcome::Deny,
      },
      _ = tokio::time::sleep_until(deadline) => {
        // Buang waiter yang tidak terjawab.
        crate::desktop_tools::resolve_pending_desktop_approval(&id, "deny");
        break ApprovalOutcome::Timeout;
      }
      _ = tokio::time::sleep(Duration::from_millis(200)) => {
        if ended.load(Ordering::SeqCst) {
          crate::desktop_tools::resolve_pending_desktop_approval(&id, "deny");
          break ApprovalOutcome::SessionEnded;
        }
      }
    }
  };
  if let Ok(mut m) = pending_lock().lock() {
    m.remove(&id);
  }
  // Perintah berbahaya: "izinkan" hanya sah bila PIN sudah diperiksa backend untuk kartu ini.
  let outcome = if dangerous {
    match outcome {
      ApprovalOutcome::AllowOnce | ApprovalOutcome::AllowSession => {
        if crate::sinaps_pin_gate::take(&id, &pin_binding) {
          ApprovalOutcome::AllowOnce
        } else {
          ApprovalOutcome::PinMissing
        }
      }
      other => {
        crate::sinaps_pin_gate::forget(&id);
        other
      }
    }
  } else {
    outcome
  };
  let label = match outcome {
    ApprovalOutcome::AllowOnce => "allow_once",
    ApprovalOutcome::AllowSession => "allow_session",
    ApprovalOutcome::Timeout => "timeout",
    ApprovalOutcome::SessionEnded => "session_ended",
    ApprovalOutcome::PinMissing => "pin_missing",
    _ => "deny",
  };
  emit(APPROVAL_DONE_EVENT, &json!({ "id": id, "decision": label }));
  outcome
}

// ---------------------------------------------------------------------------------------------
// Sesi klien MCP
// ---------------------------------------------------------------------------------------------

pub struct SessionEntry {
  pub client: String,
  pub holder_id: String,
  machines: tokio::sync::Mutex<AgentMachines>,
  last_seen: AtomicU64,
  inflight: AtomicUsize,
  /// Diset saat sesi dibuang (DELETE, ganti token, server dimatikan, idle). Perintah yang masih
  /// jalan dibatalkan lewat `stop_check` dan kunci mesin dilepas.
  ended: Arc<AtomicBool>,
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<SessionEntry>>> {
  static S: OnceLock<Mutex<HashMap<String, Arc<SessionEntry>>>> = OnceLock::new();
  S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sanitize_client(raw: &str) -> String {
  let s: String = raw
    .chars()
    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
    .take(40)
    .collect::<String>()
    .trim()
    .replace(' ', "-");
  if s.is_empty() {
    "mcp-client".into()
  } else {
    s
  }
}

fn new_session(client: &str) -> Arc<SessionEntry> {
  let short = &uuid::Uuid::new_v4().simple().to_string()[..8];
  let agent_id = format!("mcp:{client}:{short}");
  let label = format!("{client} (MCP)");
  let ended = Arc::new(AtomicBool::new(false));
  let ended_check = ended.clone();
  let stop_check = Arc::new(move || crate::desktop_tools::is_emergency_stopped() || ended_check.load(Ordering::SeqCst));
  let machines = AgentMachines::new(&agent_id, &label, "agen CLI", stop_check);
  Arc::new(SessionEntry {
    client: client.to_string(),
    holder_id: format!("agent:{agent_id}"),
    machines: tokio::sync::Mutex::new(machines),
    last_seen: AtomicU64::new(now_ms()),
    inflight: AtomicUsize::new(0),
    ended,
  })
}

/// Akhiri sesi yang sudah dikeluarkan dari tabel: tandai selesai (perintah berjalan dibatalkan
/// dalam ±1 detik oleh `stop_check`) dan lepas kunci sekarang juga bila tidak sedang dipakai.
/// Bila sedang dipakai, kunci dilepas oleh `AgentMachines::drop` begitu perintah berhenti.
fn retire(s: &Arc<SessionEntry>) {
  s.ended.store(true, Ordering::SeqCst);
  if let Ok(mut m) = s.machines.try_lock() {
    m.release_all();
  }
}

fn session_ended_text() -> Value {
  tool_text(
    t(
      "MCP 会话已结束（令牌已更换、服务器已关闭或会话已删除），命令未运行或已停止。",
      "The MCP session has ended (token changed, server turned off or session deleted); the command was not run or was stopped.",
      "Sesi MCP sudah berakhir (token diganti, server dimatikan, atau sesi dihapus); perintah tidak dijalankan atau dihentikan.",
    ),
    true,
  )
}

/// Buang sesi idle (> 2 menit, tidak sedang menjalankan apa pun). Kunci dilepas saat
/// `AgentMachines` terakhir di-drop.
pub fn sweep_sessions(now: u64) -> usize {
  let removed: Vec<Arc<SessionEntry>> = {
    let Ok(mut m) = sessions().lock() else { return 0 };
    let keys: Vec<String> = m
      .iter()
      .filter(|(_, s)| s.inflight.load(Ordering::SeqCst) == 0 && now.saturating_sub(s.last_seen.load(Ordering::SeqCst)) > SESSION_IDLE_MS)
      .map(|(k, _)| k.clone())
      .collect();
    keys.iter().filter_map(|k| m.remove(k)).collect()
  };
  removed.iter().for_each(retire);
  removed.len()
}

fn drop_all_sessions() {
  let all: Vec<Arc<SessionEntry>> = sessions().lock().map(|mut m| m.drain().map(|(_, v)| v).collect()).unwrap_or_default();
  all.iter().for_each(retire);
  drop(all);
}

pub fn session_count() -> usize {
  sessions().lock().map(|m| m.len()).unwrap_or(0)
}

fn get_or_create_session(key: &str, client: &str) -> Option<Arc<SessionEntry>> {
  let mut m = sessions().lock().ok()?;
  if let Some(s) = m.get(key) {
    s.last_seen.store(now_ms(), Ordering::SeqCst);
    return Some(s.clone());
  }
  if m.len() >= MAX_SESSIONS {
    return None;
  }
  let s = new_session(client);
  m.insert(key.to_string(), s.clone());
  Some(s)
}

fn find_session(key: &str) -> Option<Arc<SessionEntry>> {
  let m = sessions().lock().ok()?;
  let s = m.get(key)?.clone();
  s.last_seen.store(now_ms(), Ordering::SeqCst);
  Some(s)
}

struct Inflight(Arc<SessionEntry>);

impl Inflight {
  fn new(s: &Arc<SessionEntry>) -> Self {
    s.inflight.fetch_add(1, Ordering::SeqCst);
    Self(s.clone())
  }
}

impl Drop for Inflight {
  fn drop(&mut self) {
    self.0.last_seen.store(now_ms(), Ordering::SeqCst);
    self.0.inflight.fetch_sub(1, Ordering::SeqCst);
  }
}

// ---------------------------------------------------------------------------------------------
// Tool mesin
// ---------------------------------------------------------------------------------------------

/// Skema OpenAI dari `sinaps_exec::tool_schemas()` → bentuk MCP `{name, description, inputSchema}`.
pub fn machine_tools_mcp() -> Vec<Value> {
  sinaps_exec::tool_schemas()
    .into_iter()
    .filter_map(|item| {
      let f = item.get("function")?;
      Some(json!({
        "name": f.get("name")?.as_str()?,
        "description": f.get("description").and_then(Value::as_str).unwrap_or(""),
        "inputSchema": f.get("parameters").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
      }))
    })
    .collect()
}

pub fn is_machine_tool(name: &str) -> bool {
  matches!(name, "machine_list" | "machine_exec")
}

fn tool_text(text: impl Into<String>, is_error: bool) -> Value {
  json!({ "content": [{ "type": "text", "text": text.into() }], "isError": is_error })
}

pub async fn call_machine_tool(sess: &Arc<SessionEntry>, name: &str, args: &Value) -> Value {
  if sess.ended.load(Ordering::SeqCst) {
    return session_ended_text();
  }
  let _guard = Inflight::new(sess);
  match name {
    "machine_list" => {
      let m = sess.machines.lock().await;
      tool_text(m.list_text(), false)
    }
    "machine_exec" => exec_with_approval(sess, args).await,
    _ => tool_text(format!("Unknown tool: {name}"), true),
  }
}

async fn exec_with_approval(sess: &Arc<SessionEntry>, args: &Value) -> Value {
  if crate::desktop_tools::is_emergency_stopped() {
    return tool_text(t("已触发急停。", "Emergency stop triggered.", "Tombol darurat ditekan."), true);
  }
  let (prepared, session_ok) = {
    let m = sess.machines.lock().await;
    match m.prepare(args) {
      Ok(p) => {
        let ok = m.session_approved(&p);
        (p, ok)
      }
      Err(e) => return tool_text(e, true),
    }
  };
  let needs_card = !prepared.danger.is_empty() || (approval_mode() == ApprovalMode::AlwaysAsk && !session_ok);
  let approval = if needs_card {
    match ask_approval(&sess.client, &prepared, &sess.ended).await {
      ApprovalOutcome::SessionEnded => return session_ended_text(),
      ApprovalOutcome::AllowOnce => "allow_once",
      ApprovalOutcome::AllowSession => {
        sess.machines.lock().await.approve_session(&prepared);
        "allow_session"
      }
      other => {
        sess.machines.lock().await.log_denied(&prepared);
        let msg = match other {
          ApprovalOutcome::Timeout => t(
            "用户未在 5 分钟内回答批准卡片，命令未运行（视为拒绝）。不要换个写法重试。",
            "The user did not answer the approval card within 5 minutes, so the command was not run (treated as denied). Do not retry with a rewritten command.",
            "Kartu persetujuan tidak dijawab dalam 5 menit, perintah tidak dijalankan (dianggap ditolak). Jangan coba lagi dengan perintah yang diubah.",
          ),
          ApprovalOutcome::PinMissing => crate::sinaps_pin_gate::missing_pin_text(),
          ApprovalOutcome::TooMany => t(
            "等待批准的命令太多，命令未运行。请稍后再试。",
            "Too many commands are waiting for approval; the command was not run. Try again later.",
            "Terlalu banyak perintah menunggu persetujuan; perintah tidak dijalankan. Coba lagi nanti.",
          ),
          _ => t(
            "用户拒绝了此命令，命令未运行。不要换个写法重试。",
            "The user denied this command; it was not run. Do not retry with a rewritten command.",
            "Amaan menolak perintah ini; perintah tidak dijalankan. Jangan coba lagi dengan perintah yang diubah.",
          ),
        };
        return tool_text(msg, true);
      }
    }
  } else if session_ok {
    "allow_session"
  } else {
    "auto"
  };
  // Sesi bisa dibuang selama menunggu kartu persetujuan: jangan ambil kunci baru.
  if sess.ended.load(Ordering::SeqCst) {
    return session_ended_text();
  }
  let timeout = args.get("timeout_sec").and_then(Value::as_u64);
  let text = sess.machines.lock().await.run(&prepared, timeout, approval).await;
  if sess.ended.load(Ordering::SeqCst) {
    sess.machines.lock().await.release_all();
  }
  // `run` mengembalikan "exit_code: …" bila perintah benar-benar jalan; selain itu (mesin sibuk,
  // kunci hilang, tombol darurat, galat koneksi) dianggap error.
  let failed = !text.starts_with("exit_code:");
  tool_text(text, failed)
}

// ---------------------------------------------------------------------------------------------
// Dispatcher JSON-RPC / HTTP (dipakai server mesin dan server desktop)
// ---------------------------------------------------------------------------------------------

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Tool tambahan milik server tertentu (desktop: tool kendali komputer).
pub trait ExtraTools: Send + Sync {
  fn list(&self) -> Vec<Value>;
  /// `None` = bukan tool milik server ini.
  fn call<'a>(&'a self, name: &'a str, args: Value) -> Option<BoxFuture<'a, Value>>;
}

pub struct ServerCtx<'a> {
  /// Pemisah sesi antar server (mis. "machines" / "desktop").
  pub scope: &'a str,
  pub server_name: &'a str,
  pub token: &'a str,
  pub extra: Option<&'a dyn ExtraTools>,
  /// Server desktop lama menjawab GET biasa dengan JSON kesehatan; GET SSE tetap 405.
  pub get_health: bool,
}

#[derive(Debug, Clone)]
pub struct HttpReply {
  pub status: &'static str,
  pub headers: Vec<(String, String)>,
  pub body: String,
}

impl HttpReply {
  fn json(status: &'static str, v: &Value) -> Self {
    Self { status, headers: vec![], body: v.to_string() }
  }
  fn empty(status: &'static str) -> Self {
    Self { status, headers: vec![], body: String::new() }
  }
}

fn rpc_error(id: &Value, code: i64, message: &str, data: Option<Value>) -> Value {
  let mut err = json!({ "code": code, "message": message });
  if let Some(d) = data {
    err["data"] = d;
  }
  json!({ "jsonrpc": "2.0", "id": id, "error": err })
}

fn rpc_result(id: &Value, result: Value) -> Value {
  json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn server_instructions() -> String {
  format!(
    "{} {}",
    sinaps_exec::prompt_text(),
    t(
      "每条命令可能需要用户在 Sinaps Hub 中批准（最多等待 5 分钟）。",
      "Each command may wait up to 5 minutes for the user's approval in Sinaps Hub.",
      "Tiap perintah bisa menunggu persetujuan Amaan di Sinaps Hub sampai 5 menit.",
    )
  )
}

fn tools_list(ctx: &ServerCtx<'_>) -> Vec<Value> {
  let mut tools = ctx.extra.map(|e| e.list()).unwrap_or_default();
  tools.extend(machine_tools_mcp());
  tools
}

async fn tools_call(ctx: &ServerCtx<'_>, sess: &Arc<SessionEntry>, params: &Value) -> Value {
  let name = params.get("name").and_then(Value::as_str).unwrap_or("");
  let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
  if is_machine_tool(name) {
    return call_machine_tool(sess, name, &args).await;
  }
  if let Some(extra) = ctx.extra {
    if let Some(fut) = extra.call(name, args) {
      return fut.await;
    }
  }
  tool_text(format!("Unknown tool: {name}"), true)
}

struct Outcome {
  status: &'static str,
  headers: Vec<(String, String)>,
  body: Option<Value>,
}

impl Outcome {
  fn ok(v: Value) -> Self {
    Self { status: "200 OK", headers: vec![], body: Some(v) }
  }
  fn accepted() -> Self {
    Self { status: "202 Accepted", headers: vec![], body: None }
  }
  fn with(status: &'static str, v: Value) -> Self {
    Self { status, headers: vec![], body: Some(v) }
  }
}

fn header<'h>(headers: &'h HashMap<String, String>, name: &str) -> Option<&'h str> {
  headers.get(name).map(|s| s.trim()).filter(|s| !s.is_empty())
}

fn negotiate_legacy(requested: Option<&str>) -> &'static str {
  requested.and_then(|r| LEGACY_VERSIONS.iter().copied().find(|v| *v == r)).unwrap_or(LEGACY_VERSIONS[0])
}

/// `auth` = id kredensial yang dipakai ("main" untuk token utama, atau id token klien). Ikut di kunci
/// sesi supaya dua klien bernama sama dengan token berbeda tidak pernah berbagi sesi/kunci/izin.
async fn handle_message(ctx: &ServerCtx<'_>, auth: &str, headers: &HashMap<String, String>, msg: &Value) -> Outcome {
  let Some(obj) = msg.as_object() else {
    return Outcome::with("400 Bad Request", rpc_error(&Value::Null, -32600, "Invalid Request", None));
  };
  let id = obj.get("id").cloned().unwrap_or(Value::Null);
  let Some(method) = obj.get("method").and_then(Value::as_str) else {
    // Respons dari klien (mis. jawaban elicitation) tidak kami pakai.
    if obj.contains_key("result") || obj.contains_key("error") {
      return Outcome::accepted();
    }
    return Outcome::with("400 Bad Request", rpc_error(&id, -32600, "Invalid Request", None));
  };
  let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));
  let is_notification = id.is_null();
  let meta = params.get("_meta");
  let meta_version = meta.and_then(|m| m.get(META_VERSION)).and_then(Value::as_str);
  let header_version = header(headers, "mcp-protocol-version");
  let modern = meta_version.is_some() || header_version == Some(MODERN_VERSION);

  if modern {
    let requested = meta_version.or(header_version).unwrap_or("");
    if requested != MODERN_VERSION {
      return Outcome::with(
        "400 Bad Request",
        rpc_error(&id, -32022, "Unsupported protocol version", Some(json!({ "supported": [MODERN_VERSION], "requested": requested }))),
      );
    }
    let name_in_body = params.get("name").and_then(Value::as_str);
    let mismatch = matches!(header_version, Some(h) if h != requested)
      || matches!(header(headers, "mcp-method"), Some(h) if h != method)
      || (method == "tools/call" && matches!(header(headers, "mcp-name"), Some(h) if Some(h) != name_in_body));
    if mismatch {
      return Outcome::with("400 Bad Request", rpc_error(&id, -32020, "Header mismatch", None));
    }
    if is_notification {
      return Outcome::accepted();
    }
    let client = sanitize_client(meta.and_then(|m| m.get(META_CLIENT)).and_then(|c| c.get("name")).and_then(Value::as_str).unwrap_or(""));
    let complete = |mut v: Value| {
      v["resultType"] = json!("complete");
      if v.get("_meta").is_none() {
        v["_meta"] = json!({ "io.modelcontextprotocol/serverInfo": { "name": ctx.server_name, "version": env!("CARGO_PKG_VERSION") } });
      }
      Outcome::ok(rpc_result(&id, v))
    };
    return match method {
      "server/discover" => complete(discover_result(ctx)),
      "ping" => complete(json!({})),
      "tools/list" => complete(json!({ "tools": tools_list(ctx) })),
      "tools/call" => {
        let key = format!("{}|modern|{auth}|{client}", ctx.scope);
        match get_or_create_session(&key, &client) {
          Some(sess) => complete(tools_call(ctx, &sess, &params).await),
          None => Outcome::ok(rpc_error(&id, -32603, "Too many MCP sessions", None)),
        }
      }
      other => Outcome::with("404 Not Found", rpc_error(&id, -32601, &format!("Method not found: {other}"), None)),
    };
  }

  if let Some(h) = header_version {
    if !LEGACY_VERSIONS.contains(&h) {
      return Outcome::with("400 Bad Request", rpc_error(&id, -32600, &format!("Unsupported MCP-Protocol-Version: {h}"), None));
    }
  }
  if is_notification || method.starts_with("notifications/") {
    return Outcome::accepted();
  }
  if method == "initialize" {
    let requested = params.get("protocolVersion").and_then(Value::as_str);
    let client = sanitize_client(params.get("clientInfo").and_then(|c| c.get("name")).and_then(Value::as_str).unwrap_or(""));
    let sid = uuid::Uuid::new_v4().simple().to_string();
    let key = format!("{}|legacy|{auth}|{sid}", ctx.scope);
    if get_or_create_session(&key, &client).is_none() {
      return Outcome::ok(rpc_error(&id, -32603, "Too many MCP sessions", None));
    }
    let mut out = Outcome::ok(rpc_result(
      &id,
      json!({
        "protocolVersion": negotiate_legacy(requested),
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": ctx.server_name, "version": env!("CARGO_PKG_VERSION") },
        "instructions": server_instructions(),
      }),
    ));
    out.headers.push(("Mcp-Session-Id".into(), sid));
    return out;
  }
  if method == "server/discover" {
    let mut v = discover_result(ctx);
    v["resultType"] = json!("complete");
    return Outcome::ok(rpc_result(&id, v));
  }
  let sess = match header(headers, "mcp-session-id") {
    Some(sid) => match find_session(&format!("{}|legacy|{auth}|{sid}", ctx.scope)) {
      Some(s) => s,
      None => return Outcome::with("404 Not Found", rpc_error(&id, -32001, "Session not found", None)),
    },
    None => match get_or_create_session(&format!("{}|anon|{auth}", ctx.scope), "mcp-client") {
      Some(s) => s,
      None => return Outcome::ok(rpc_error(&id, -32603, "Too many MCP sessions", None)),
    },
  };
  match method {
    "ping" => Outcome::ok(rpc_result(&id, json!({}))),
    "tools/list" => Outcome::ok(rpc_result(&id, json!({ "tools": tools_list(ctx) }))),
    "tools/call" => Outcome::ok(rpc_result(&id, tools_call(ctx, &sess, &params).await)),
    other => Outcome::ok(rpc_error(&id, -32601, &format!("Method not found: {other}"), None)),
  }
}

fn discover_result(ctx: &ServerCtx<'_>) -> Value {
  json!({
    "supportedVersions": [MODERN_VERSION],
    "capabilities": { "tools": {} },
    "instructions": server_instructions(),
    "_meta": { "io.modelcontextprotocol/serverInfo": { "name": ctx.server_name, "version": env!("CARGO_PKG_VERSION") } },
  })
}

/// Satu request HTTP ke endpoint MCP (setelah request line dipecah). Memeriksa Host, Origin,
/// token Bearer, method HTTP, Accept, lalu JSON-RPC.
pub async fn handle_http(ctx: &ServerCtx<'_>, method: &str, headers: &HashMap<String, String>, body: &[u8]) -> HttpReply {
  if header(headers, "host").is_some_and(|h| !http::is_loopback_host(h)) || !http::origin_allowed(header(headers, "origin")) {
    return HttpReply::json("403 Forbidden", &json!({ "error": "forbidden_origin_or_host" }));
  }
  let auth = header(headers, "authorization").unwrap_or("");
  let presented = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")).map(str::trim).unwrap_or("");
  let auth_id = if !ctx.token.is_empty() && http::constant_time_eq(presented, ctx.token) {
    Some("main".to_string())
  } else if ctx.scope == "machines" {
    client_token_id(presented)
  } else {
    None
  };
  let Some(auth_id) = auth_id else {
    return HttpReply::json("401 Unauthorized", &json!({ "error": "unauthorized" }));
  };
  let accept = header(headers, "accept").unwrap_or("").to_ascii_lowercase();
  match method {
    "POST" => {}
    "GET" if ctx.get_health && !accept.contains("text/event-stream") => {
      return HttpReply::json("200 OK", &json!({ "ok": true, "server": ctx.server_name, "protocol": "mcp-jsonrpc-2.0" }));
    }
    "DELETE" => {
      let Some(sid) = header(headers, "mcp-session-id") else {
        return HttpReply { status: "405 Method Not Allowed", headers: vec![("Allow".into(), "POST, DELETE".into())], body: String::new() };
      };
      let removed = sessions().lock().ok().and_then(|mut m| m.remove(&format!("{}|legacy|{auth_id}|{sid}", ctx.scope)));
      if let Some(s) = &removed {
        retire(s);
      }
      return if removed.is_some() { HttpReply::empty("204 No Content") } else { HttpReply::json("404 Not Found", &json!({ "error": "session_not_found" })) };
    }
    _ => {
      return HttpReply { status: "405 Method Not Allowed", headers: vec![("Allow".into(), "POST, DELETE".into())], body: String::new() };
    }
  }
  if !accept.is_empty() && !(accept.contains("application/json") || accept.contains("*/*") || accept.contains("application/*")) {
    return HttpReply::json("406 Not Acceptable", &json!({ "error": "accept_application_json" }));
  }
  sweep_sessions(now_ms());
  let parsed: Value = match serde_json::from_slice(body) {
    Ok(v) => v,
    Err(e) => return HttpReply::json("400 Bad Request", &rpc_error(&Value::Null, -32700, &format!("Parse error: {e}"), None)),
  };
  if let Some(batch) = parsed.as_array() {
    if batch.is_empty() || batch.len() > 20 {
      return HttpReply::json("400 Bad Request", &rpc_error(&Value::Null, -32600, "Invalid batch", None));
    }
    let mut replies = Vec::new();
    for m in batch {
      if let Some(b) = handle_message(ctx, &auth_id, headers, m).await.body {
        replies.push(b);
      }
    }
    return if replies.is_empty() { HttpReply::empty("202 Accepted") } else { HttpReply::json("200 OK", &Value::Array(replies)) };
  }
  let out = handle_message(ctx, &auth_id, headers, &parsed).await;
  HttpReply { status: out.status, headers: out.headers, body: out.body.map(|b| b.to_string()).unwrap_or_default() }
}

// ---------------------------------------------------------------------------------------------
// Server MCP-mesin (lintas platform)
// ---------------------------------------------------------------------------------------------

struct Runtime {
  stop: Option<tokio::sync::oneshot::Sender<()>>,
  handle: Option<tokio::task::JoinHandle<()>>,
  last_error: Option<String>,
}

fn runtime() -> &'static tokio::sync::Mutex<Runtime> {
  static R: OnceLock<tokio::sync::Mutex<Runtime>> = OnceLock::new();
  R.get_or_init(|| tokio::sync::Mutex::new(Runtime { stop: None, handle: None, last_error: None }))
}

static RUNNING: AtomicBool = AtomicBool::new(false);

fn last_error_cell() -> &'static Mutex<Option<String>> {
  static L: OnceLock<Mutex<Option<String>>> = OnceLock::new();
  L.get_or_init(|| Mutex::new(None))
}

static PAIRING: http::Pairing = http::Pairing::new();

pub fn status() -> MachinesMcpStatus {
  let cfg = config();
  MachinesMcpStatus {
    supported: true,
    enabled: cfg.enabled,
    running: RUNNING.load(Ordering::SeqCst),
    port: cfg.port,
    endpoint: format!("http://127.0.0.1:{}/mcp", cfg.port),
    approval_mode: cfg.approval_mode,
    last_error: last_error_cell().lock().ok().and_then(|g| g.clone()),
    sessions: session_count(),
    pending_approvals: pending_lock().lock().map(|m| m.len()).unwrap_or(0),
    client_tokens: cfg.client_tokens.len(),
    pin_set: !cfg.pin_salt.is_empty() && !cfg.pin_hash.is_empty(),
  }
}

/// Simpan pengaturan lalu nyalakan/matikan ulang server.
pub async fn apply(enabled: bool, port: u16, mode: ApprovalMode) -> Result<MachinesMcpStatus, String> {
  if port < 1024 {
    return Err("MCPM_BAD_PORT".into());
  }
  let mut cfg = config();
  cfg.enabled = enabled;
  cfg.port = port;
  cfg.approval_mode = mode;
  save_config(&cfg)?;
  if let Ok(mut c) = config_lock().lock() {
    *c = cfg;
  }
  if !enabled {
    PAIRING.cancel();
    drop_all_sessions();
  }
  restart().await;
  Ok(status())
}

pub async fn start_if_enabled() {
  if config().enabled {
    restart().await;
  }
}

async fn restart() {
  let mut rt = runtime().lock().await;
  if let Some(tx) = rt.stop.take() {
    let _ = tx.send(());
  }
  if let Some(h) = rt.handle.take() {
    let _ = tokio::time::timeout(Duration::from_millis(800), h).await;
  }
  RUNNING.store(false, Ordering::SeqCst);
  rt.last_error = None;
  if let Ok(mut e) = last_error_cell().lock() {
    *e = None;
  }
  let cfg = config();
  if !cfg.enabled {
    return;
  }
  let tok = match token() {
    Ok(tok) => tok,
    Err(e) => {
      set_last_error(format!("MCPM_TOKEN: {e}"));
      return;
    }
  };
  let addr = format!("127.0.0.1:{}", cfg.port);
  let listener = match tokio::net::TcpListener::bind(&addr).await {
    Ok(l) => l,
    Err(e) => {
      set_last_error(format!("MCPM_BIND {addr}: {e}"));
      return;
    }
  };
  let (tx, rx) = tokio::sync::oneshot::channel::<()>();
  RUNNING.store(true, Ordering::SeqCst);
  rt.stop = Some(tx);
  rt.handle = Some(tokio::spawn(serve(listener, tok, rx)));
}

fn set_last_error(msg: String) {
  if let Ok(mut e) = last_error_cell().lock() {
    *e = Some(msg);
  }
}

/// Loop terima koneksi. Dipakai juga oleh harness uji dengan listener sendiri.
pub async fn serve(listener: tokio::net::TcpListener, tok: String, mut stop: tokio::sync::oneshot::Receiver<()>) {
  let tok = Arc::new(tok);
  let mut sweep = tokio::time::interval(Duration::from_secs(30));
  loop {
    tokio::select! {
      _ = &mut stop => break,
      _ = sweep.tick() => { sweep_sessions(now_ms()); }
      accepted = listener.accept() => match accepted {
        Ok((stream, _)) => {
          let tok = tok.clone();
          tokio::spawn(async move { handle_conn(stream, &tok).await; });
        }
        Err(e) => {
          set_last_error(format!("MCPM_ACCEPT: {e}"));
          break;
        }
      }
    }
  }
  RUNNING.store(false, Ordering::SeqCst);
}

async fn handle_conn(mut stream: tokio::net::TcpStream, tok: &str) {
  let (line, headers, body) = match http::read_http_request(&mut stream).await {
    Ok(r) => r,
    Err(_) => {
      let _ = http::write_http_response(&mut stream, "400 Bad Request", r#"{"error":"bad_http_request"}"#).await;
      return;
    }
  };
  let mut parts = line.split_whitespace();
  let method = parts.next().unwrap_or("").to_string();
  let target = parts.next().unwrap_or("");
  let path = target.split('?').next().unwrap_or("");
  let reply = match path {
    "/pair" if method == "POST" => pair_reply(&headers, &body, tok),
    "/mcp" | "/mcp/" => {
      let ctx = ServerCtx { scope: "machines", server_name: "sinaps-hub-machines", token: tok, extra: None, get_health: false };
      handle_http(&ctx, &method, &headers, &body).await
    }
    _ => HttpReply::json("404 Not Found", &json!({ "error": "not_found" })),
  };
  let _ = http::write_http_response_with(&mut stream, reply.status, &reply.headers, &reply.body).await;
}

/// Tukar kode pairing 6 digit dengan token. Ditolak bila ada Origin (halaman web) atau Host bukan
/// loopback, supaya situs lain tidak bisa menebak kode lewat browser.
fn pair_reply(headers: &HashMap<String, String>, body: &[u8], _main_tok: &str) -> HttpReply {
  let host = header(headers, "host").unwrap_or("");
  if headers.contains_key("origin") || !http::is_loopback_host(host) {
    return HttpReply::json("403 Forbidden", &json!({ "ok": false, "error": "browser_or_remote_request" }));
  }
  let code = serde_json::from_slice::<Value>(body).ok().and_then(|v| v.get("code").and_then(Value::as_str).map(str::to_string)).unwrap_or_default();
  match PAIRING.redeem(&code, now_ms()) {
    // Tiap pairing mendapat token sendiri (bukan token utama) → sesi & kunci terpisah per klien.
    Ok(()) => match issue_client_token("paired") {
      Ok(client_tok) => HttpReply::json("200 OK", &json!({ "ok": true, "token": client_tok })),
      Err(e) => HttpReply::json("500 Internal Server Error", &json!({ "ok": false, "error": e })),
    },
    Err(reason) => HttpReply::json("403 Forbidden", &json!({ "ok": false, "error": reason })),
  }
}

/// Mulai kode pairing (server harus menyala). Mengembalikan (kode, berlaku_sampai_ms).
pub fn start_pairing() -> Result<(String, u64), String> {
  if !RUNNING.load(Ordering::SeqCst) {
    return Err("MCPM_NOT_RUNNING".into());
  }
  Ok(PAIRING.start(now_ms(), PAIRING_TTL_MS))
}

pub fn cancel_pairing() {
  PAIRING.cancel();
}

#[doc(hidden)]
pub fn start_pairing_for_tests() -> (String, u64) {
  PAIRING.start(now_ms(), PAIRING_TTL_MS)
}
