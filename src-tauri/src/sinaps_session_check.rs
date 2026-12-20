//! Sinaps Hub Gelombang L: cek sesi Muse / bangunkan VM / perpanjang cookie lewat WebView akun sendiri.
//!
//! Semua permintaan ke `https://muse.ai/api/...` dijalankan sebagai `fetch(..., {credentials:"include"})`
//! DI DALAM WebView akun itu. Cookie yang diputar server (Set-Cookie, umur ±48 jam) disimpan oleh
//! WebView itu sendiri, jadi tidak ada jalur native yang menulis/menimpa cookie sesi (risiko yang dicatat
//! di RENCANA-GELK.md §6). Rust hanya mengatur urutan, membaca hasil, dan menyimpan status untuk kartu akun.
//!
//! Karena `fetch` asinkron, skrip pertama menyimpan hasil di `window.__sinapsKA` dan Rust membacanya
//! dengan skrip kedua (polling). Aturan keputusan memakai `sinaps_muse_policy` (Gelombang K).
use crate::sinaps_muse_policy::{self as policy, SessionCheck};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;

/// Status yang ditampilkan di kartu akun.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
  /// "ok" | "loggedOut" | "denied" | "noWorkspace" | "unconfirmed" | "notOpen" | "notMusePage" | "error"
  pub state: String,
  pub checked_at_ms: i64,
  #[serde(default)]
  pub vm_state: Option<String>,
  /// VM sempat dibangunkan pada cek ini.
  #[serde(default)]
  pub woke: bool,
  /// Server menjawab sesi aktif (cookie diperpanjang oleh WebView bila server mengirim Set-Cookie).
  #[serde(default)]
  pub renewed_at_ms: Option<i64>,
  #[serde(default)]
  pub detail: Option<String>,
  /// "manual" | "wake" | "keepalive"
  #[serde(default)]
  pub trigger: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccountEntry {
  #[serde(default)]
  pub last: Option<SessionStatus>,
  /// Detik Unix perpanjangan terakhir yang berhasil (untuk aturan 6 jam/36 jam).
  #[serde(default)]
  pub last_keepalive_s: Option<i64>,
  #[serde(default)]
  pub last_ok: Option<bool>,
  /// Keepalive per akun; bawaan nyala, bisa dimatikan di kartu akun.
  #[serde(default = "yes")]
  pub keepalive: bool,
  /// Jadwal perpanjangan berikutnya (detik Unix).
  #[serde(default)]
  pub next_due_s: Option<i64>,
  /// Metadata kedaluwarsa cookie (detik Unix) bila tersedia; tidak pernah berisi nilai cookie.
  #[serde(default)]
  pub short_expires_s: Option<i64>,
  #[serde(default)]
  pub main_expires_s: Option<i64>,
  #[serde(default)]
  pub extension_expires_s: Option<i64>,
}

/// Jadwal perpanjangan berikutnya: cookie pendek 48 jam sebelum sisa 36 jam,
/// utama 30 hari saat sisa <15 hari, perpanjangan 90 hari saat sisa <30 hari;
/// tanpa metadata interval aman 6 jam sesudah perpanjangan terakhir.
pub fn next_due_s(e: &AccountEntry, now_s: i64) -> i64 {
  let mut c: Vec<i64> = Vec::new();
  if let Some(x) = e.short_expires_s { c.push(x - 36 * 3600); }
  if let Some(x) = e.main_expires_s { c.push(x - 15 * 86400); }
  if let Some(x) = e.extension_expires_s { c.push(x - 30 * 86400); }
  if c.is_empty() {
    return e.last_keepalive_s.map(|l| l + 6 * 3600).unwrap_or(now_s);
  }
  (*c.iter().min().unwrap()).max(now_s)
}

fn yes() -> bool {
  true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Store {
  #[serde(default)]
  pub accounts: HashMap<String, AccountEntry>,
  /// Sakelar global penjaga cookie; bawaan nyala.
  #[serde(default = "yes")]
  pub guard_enabled: bool,
}

impl Default for Store {
  fn default() -> Self { Store { accounts: HashMap::new(), guard_enabled: true } }
}

pub fn account_ref(provider_id: &str, uuid: &str) -> String {
  format!("{provider_id}:{uuid}")
}

impl Store {
  pub fn entry(&mut self, key: &str) -> &mut AccountEntry {
    self.accounts.entry(key.to_string()).or_insert_with(|| AccountEntry { keepalive: true, ..Default::default() })
  }

  pub fn keepalive_on(&self, key: &str) -> bool {
    self.accounts.get(key).map(|e| e.keepalive).unwrap_or(true)
  }

  /// Simpan hasil cek. Perpanjangan dihitung hanya bila sesi aktif (state "ok").
  pub fn record(&mut self, key: &str, st: SessionStatus) {
    let e = self.entry(key);
    match st.state.as_str() {
      "ok" => {
        e.last_ok = Some(true);
        e.last_keepalive_s = Some(st.checked_at_ms / 1000);
      }
      "loggedOut" | "denied" | "noWorkspace" | "error" => e.last_ok = Some(false),
      _ => {}
    }
    let now_s = st.checked_at_ms / 1000;
    e.last = Some(st);
    e.next_due_s = Some(next_due_s(e, now_s));
  }

  /// Akun yang perlu diperpanjang sekarang (keepalive nyala + aturan `keepalive_needed`).
  pub fn due(&self, keys: &[String], now_s: i64) -> Vec<String> {
    if !self.guard_enabled {
      return Vec::new();
    }
    keys
      .iter()
      .filter(|k| {
        let e = self.accounts.get(*k);
        let on = e.map(|e| e.keepalive).unwrap_or(true);
        if !on {
          return false;
        }
        match e {
          Some(e) if e.short_expires_s.is_some() || e.main_expires_s.is_some() || e.extension_expires_s.is_some() => {
            next_due_s(e, now_s) <= now_s
          }
          _ => policy::keepalive_needed(false, e.and_then(|e| e.last_keepalive_s), None, e.and_then(|e| e.last_ok), now_s),
        }
      })
      .cloned()
      .collect()
  }
}

pub const MUSE_ORIGIN: &str = "https://muse.ai";

/// Skrip mulai: GET /api/session (dan, bila `wake`, POST /api/hatch/vm/wake dulu). Hasil ke
/// `window.__sinapsKA` = {id, done, status, body, error, host}.
pub fn start_script(run_id: &str, wake: bool) -> String {
  let id = serde_json::to_string(run_id).unwrap();
  let session_url = serde_json::to_string(&format!("{MUSE_ORIGIN}/api/session")).unwrap();
  let wake_url = serde_json::to_string(&format!("{MUSE_ORIGIN}/api/hatch/vm/wake")).unwrap();
  format!(
    r#"(function(){{var out={{id:{id},done:false}};window.__sinapsKA=out;var h=(location.hostname||'').toLowerCase();out.host=h;
if(!(h==='muse.ai'||h.slice(-8)==='.muse.ai')){{out.error='not_muse_page';out.done=true;return 'started';}}
(async function(){{try{{
{wake_js}var r=await fetch({session_url},{{credentials:'include',cache:'no-store'}});
out.status=r.status;var t=await r.text();out.body=t.length>65536?t.slice(0,65536):t;
}}catch(e){{out.error=String(e&&e.message||e).slice(0,300);}}finally{{out.done=true;}}}})();return 'started';}})()"#,
    wake_js = if wake {
      format!("try{{var w=await fetch({wake_url},{{method:'POST',credentials:'include',headers:{{'content-type':'application/json'}},body:JSON.stringify({{retry_count:0}})}});out.wakeStatus=w.status;}}catch(e){{out.wakeError=String(e&&e.message||e).slice(0,200);}}\n")
    } else {
      String::new()
    }
  )
}

/// Skrip baca hasil (JSON string, atau "null" bila belum ada untuk run ini).
pub fn poll_script(run_id: &str) -> String {
  let id = serde_json::to_string(run_id).unwrap();
  format!("(function(){{var o=window.__sinapsKA;return JSON.stringify(o&&o.id==={id}?o:null);}})()")
}

#[derive(Debug, Clone, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScriptResult {
  #[serde(default)]
  pub id: String,
  #[serde(default)]
  pub done: bool,
  #[serde(default)]
  pub status: Option<u16>,
  #[serde(default)]
  pub body: Option<String>,
  #[serde(default)]
  pub error: Option<String>,
  #[serde(default)]
  pub wake_status: Option<u16>,
}

/// Hasil eval bisa berupa string JSON (dari JSON.stringify) atau objek langsung.
pub fn parse_poll(v: &serde_json::Value) -> Option<ScriptResult> {
  match v {
    serde_json::Value::String(s) => serde_json::from_str::<serde_json::Value>(s).ok().and_then(|x| parse_poll(&x)),
    serde_json::Value::Object(_) => serde_json::from_value(v.clone()).ok(),
    _ => None,
  }
}

pub fn status_from_check(check: &SessionCheck, now_ms: i64, trigger: &str) -> SessionStatus {
  let mut st = SessionStatus { checked_at_ms: now_ms, trigger: trigger.into(), ..Default::default() };
  match check {
    SessionCheck::Assigned { vm_state, .. } => {
      st.state = "ok".into();
      st.vm_state = vm_state.clone();
      st.renewed_at_ms = Some(now_ms);
    }
    SessionCheck::LoginExpired => st.state = "loggedOut".into(),
    SessionCheck::AccessDenied => st.state = "denied".into(),
    SessionCheck::NoWorkspace(s) => {
      st.state = "noWorkspace".into();
      st.detail = Some(s.clone()).filter(|s| !s.is_empty());
    }
    SessionCheck::Unconfirmed => st.state = "unconfirmed".into(),
    SessionCheck::ProxyAuth => {
      st.state = "error".into();
      st.detail = Some("HTTP 407".into());
    }
    SessionCheck::Upstream(code) => {
      st.state = "error".into();
      st.detail = Some(format!("HTTP {code}"));
    }
  }
  st
}

/// Jalankan satu skrip dan tunggu hasilnya. `eval` mengembalikan `Ok(None)` bila WebView akun tidak hidup.
async fn run_once<E, F>(eval: &E, run_id: &str, wake: bool, poll_gap: Duration, max_polls: u32) -> Result<Option<ScriptResult>, String>
where
  E: Fn(String) -> F,
  F: Future<Output = Result<Option<serde_json::Value>, String>>,
{
  if eval(start_script(run_id, wake)).await?.is_none() {
    return Ok(None);
  }
  for _ in 0..max_polls {
    tokio::time::sleep(poll_gap).await;
    let Some(v) = eval(poll_script(run_id)).await? else { return Ok(None) };
    if let Some(r) = parse_poll(&v) {
      if r.done {
        return Ok(Some(r));
      }
    }
  }
  Err("SESSION_CHECK_TIMEOUT".into())
}

pub struct Timing {
  pub poll_gap: Duration,
  pub max_polls: u32,
  /// Jeda antar cek ulang setelah wake.
  pub wake_gap: Duration,
  pub wake_rounds: u32,
}

impl Default for Timing {
  fn default() -> Self {
    Timing { poll_gap: Duration::from_millis(300), max_polls: 60, wake_gap: Duration::from_secs(3), wake_rounds: 14 }
  }
}

/// Cek sesi. `allow_wake`: bila sesi aktif tapi VM tidur, bangunkan lalu cek ulang sampai RUNNING.
pub async fn check<E, F>(eval: &E, allow_wake: bool, trigger: &str, timing: &Timing, now_ms: &(dyn Fn() -> i64 + Sync)) -> SessionStatus
where
  E: Fn(String) -> F,
  F: Future<Output = Result<Option<serde_json::Value>, String>>,
{
  let base = rand::random::<u64>();
  let mut round = 0u32;
  let mut woke = false;
  let mut wake_next = false;
  loop {
    let run_id = format!("ka-{base:x}-{round}");
    let res = run_once(eval, &run_id, wake_next, timing.poll_gap, timing.max_polls).await;
    let now = now_ms();
    let r = match res {
      Ok(Some(r)) => r,
      Ok(None) => return SessionStatus { state: "notOpen".into(), checked_at_ms: now, trigger: trigger.into(), woke, ..Default::default() },
      Err(e) => return SessionStatus { state: "error".into(), checked_at_ms: now, trigger: trigger.into(), woke, detail: Some(e), ..Default::default() },
    };
    if r.error.as_deref() == Some("not_muse_page") {
      return SessionStatus { state: "notMusePage".into(), checked_at_ms: now, trigger: trigger.into(), woke, ..Default::default() };
    }
    if let Some(e) = r.error {
      return SessionStatus { state: "error".into(), checked_at_ms: now, trigger: trigger.into(), woke, detail: Some(e), ..Default::default() };
    }
    let check = policy::classify_session_response(r.status.unwrap_or(0), false, r.body.as_deref().unwrap_or(""));
    let mut st = status_from_check(&check, now, trigger);
    st.woke = woke;
    if !allow_wake || policy::wake_confirmed(&check) {
      return st;
    }
    if policy::should_wake(&check).is_none() {
      return st;
    }
    if round >= timing.wake_rounds {
      st.detail = Some("VM_NOT_RUNNING_YET".into());
      return st;
    }
    // Kirim wake di putaran pertama dan tiap 3 putaran (seperti protocol_muse), cek ulang di antaranya.
    wake_next = round % 3 == 0;
    woke = woke || wake_next;
    round += 1;
    if !wake_next {
      tokio::time::sleep(timing.wake_gap).await;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Penyimpanan status (berkas `sinaps-session-status.json` di folder data app). Tidak berisi cookie.
// ---------------------------------------------------------------------------------------------

static STORE: std::sync::OnceLock<std::sync::Mutex<(std::path::PathBuf, Store)>> = std::sync::OnceLock::new();

pub fn init(app_data_dir: &std::path::Path) {
  let path = app_data_dir.join("sinaps-session-status.json");
  let store = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Store>(&b).ok()).unwrap_or_default();
  let _ = STORE.set(std::sync::Mutex::new((path, store)));
}

/// Ubah store lalu simpan (tulis ke berkas sementara, lalu ganti nama).
pub fn with_store<T>(f: impl FnOnce(&mut Store) -> T) -> Result<T, String> {
  let cell = STORE.get().ok_or_else(|| "SESSION_STORE_NOT_READY".to_string())?;
  let mut g = cell.lock().map_err(|_| "SESSION_STORE_POISONED".to_string())?;
  let out = f(&mut g.1);
  let bytes = serde_json::to_vec_pretty(&g.1).map_err(|e| e.to_string())?;
  let tmp = g.0.with_extension("json.tmp");
  std::fs::write(&tmp, bytes).map_err(|e| format!("SESSION_STORE_WRITE: {e}"))?;
  std::fs::rename(&tmp, &g.0).map_err(|e| format!("SESSION_STORE_WRITE: {e}"))?;
  Ok(out)
}

pub fn snapshot() -> Store {
  STORE.get().and_then(|c| c.lock().ok().map(|g| g.1.clone())).unwrap_or_default()
}

pub fn now_ms() -> i64 {
  std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Selang loop keepalive latar.
pub const KEEPALIVE_TICK: Duration = Duration::from_secs(30 * 60);

/// Satu cek per akun pada satu waktu: semua cek memakai satu slot `window.__sinapsKA` di WebView akun,
/// jadi cek manual yang datang saat keepalive berjalan menunggu giliran (tidak saling menimpa).
pub async fn account_lock(key: &str) -> tokio::sync::OwnedMutexGuard<()> {
  static LOCKS: std::sync::OnceLock<std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = std::sync::OnceLock::new();
  let m = {
    let mut g = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    g.entry(key.to_string()).or_default().clone()
  };
  m.lock_owned().await
}
