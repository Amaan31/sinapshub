//! Sinaps Hub Gelombang K: "Master" — satu tempat chat, banyak AI di belakangnya (keputusan Amaan
//! 12 Des 2026 08:53 WIB). Modul ini inti murni (tanpa tauri): anggota, perintah ganti model,
//! rotasi otomatis, riwayat. Pengiriman ke AI nyata lewat `MasterDriver` (app:
//! `sinaps_master_app.rs`; uji: driver tiruan).
//!
//! - Anggota berurutan prioritas: akun Muse (lewat API internal Muse tanpa key), preset AI lewat
//!   API (key brankas), agen CLI. AI per akun tetap berdiri sendiri seperti biasa; Master hanya
//!   memakai mereka.
//! - Rotasi otomatis lintas akun DAN lintas platform pada: kuota habis, rate limit/429, sibuk,
//!   error/timeout, sesi keluar, jawaban kosong. Riwayat dibawa ke AI berikutnya. Tiap balasan
//!   diberi label anggota/model + catatan perpindahan.
//! - Satu-satunya pengecualian: penolakan karena wilayah (mis. video) tidak memicu rotasi.
//! - Ganti model: `/pakai x`, `/model x`, `/use x`, `/auto`, dan kalimat sederhana
//!   ("pakai gemini ya", "ganti ke claude", "balik otomatis"). Mode Otomatis vs Kunci.
#![allow(dead_code)]

use crate::sinaps_muse_policy::{self as policy, FailureKind};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::OnceLock;
use std::time::Duration;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub const COOLDOWN_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_TIMEOUT_MS: u64 = 180_000;
pub const MAX_HISTORY: usize = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberKind {
  MuseAccount,
  ApiAgent,
  CliAgent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
  pub id: String,
  pub kind: MemberKind,
  pub label: String,
  /// Platform singkat: "muse", "deepseek", "openai", "claude", "gemini", "groq", "cli", ...
  pub platform: String,
  #[serde(default)]
  pub model: String,
  #[serde(default = "yes")]
  pub enabled: bool,
}

fn yes() -> bool {
  true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Msg {
  /// "user" | "assistant" | "system"
  pub role: String,
  pub text: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub member_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub member_label: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub model: Option<String>,
  /// Catatan perpindahan, mis. "Muse A: kuota habis → DeepSeek".
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
  #[serde(default)]
  pub at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", tag = "type", content = "query")]
pub enum Mode {
  #[default]
  Auto,
  /// Kunci ke anggota yang cocok dengan kata kunci (platform/label/model). Bila ada beberapa
  /// akun di platform yang sama, rotasi tetap terjadi di antara mereka.
  Locked(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MasterState {
  #[serde(default)]
  pub members: Vec<Member>,
  #[serde(default)]
  pub mode: Mode,
  #[serde(default)]
  pub history: Vec<Msg>,
  #[serde(default)]
  pub cooldown_until: HashMap<String, u64>,
  #[serde(default = "default_timeout")]
  pub timeout_ms: u64,
}

fn default_timeout() -> u64 {
  DEFAULT_TIMEOUT_MS
}

// ---------------------------------------------------------------------------------------------
// Pemicu rotasi
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
  Quota,
  RateLimit,
  Busy,
  ErrorOrTimeout,
  LoggedOut,
  Empty,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
  Rotate(Trigger),
  /// Ditolak karena wilayah: berhenti, tanpa rotasi.
  StopRegion,
}

fn rate_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| regex::RegexBuilder::new(r"\b429\b|rate.?limit|too many requests|请求过于频繁").case_insensitive(true).build().expect("regex"))
}

fn timeout_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| regex::RegexBuilder::new(r"time(?:d)? ?out|超时").case_insensitive(true).build().expect("regex"))
}

/// Klasifikasi galat dari satu anggota. Semua galat memicu rotasi kecuali penolakan wilayah.
pub fn verdict_for_error(err: &str) -> Verdict {
  if err.trim().is_empty() {
    return Verdict::Rotate(Trigger::Empty);
  }
  if rate_re().is_match(err) {
    return Verdict::Rotate(Trigger::RateLimit);
  }
  match policy::classify_failure(err) {
    FailureKind::Region => Verdict::StopRegion,
    FailureKind::Quota => Verdict::Rotate(Trigger::Quota),
    FailureKind::Busy => Verdict::Rotate(Trigger::Busy),
    FailureKind::Auth => Verdict::Rotate(Trigger::LoggedOut),
    _ if timeout_re().is_match(err) => Verdict::Rotate(Trigger::ErrorOrTimeout),
    _ => Verdict::Rotate(Trigger::ErrorOrTimeout),
  }
}

pub fn trigger_text(t: Trigger, lang_id: bool) -> &'static str {
  match (t, lang_id) {
    (Trigger::Quota, true) => "kuota habis",
    (Trigger::Quota, false) => "quota used up",
    (Trigger::RateLimit, true) => "kena batas laju (429)",
    (Trigger::RateLimit, false) => "rate limited (429)",
    (Trigger::Busy, true) => "sedang sibuk",
    (Trigger::Busy, false) => "busy",
    (Trigger::ErrorOrTimeout, true) => "error/waktu habis",
    (Trigger::ErrorOrTimeout, false) => "error/timeout",
    (Trigger::LoggedOut, true) => "sesi keluar",
    (Trigger::LoggedOut, false) => "signed out",
    (Trigger::Empty, true) => "jawaban kosong",
    (Trigger::Empty, false) => "empty reply",
  }
}

// ---------------------------------------------------------------------------------------------
// Perintah ganti model
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
  /// Bukan perintah: kirim teks apa adanya.
  None,
  SetAuto { rest: String },
  Use { query: String, rest: String },
}

fn natural_use_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| {
    regex::RegexBuilder::new(r"^(?:tolong\s+|coba\s+)?(?:pakai|pake|gunakan|ganti\s+ke|pindah\s+ke|switch\s+to|use|swap\s+to)\s+([\p{L}\p{N}._-]+(?:\s+[\p{N}._-]+)?)(?:\s+(?:aja|saja|ya|yah|dong|deh|sekarang|now|please|instead))*\s*[.!]?\s*(?::\s*(.*))?$")
      .case_insensitive(true)
      .dot_matches_new_line(true)
      .build()
      .expect("regex")
  })
}

fn natural_auto_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| {
    regex::RegexBuilder::new(r"^(?:(?:balik|kembali|ganti|pindah)\s+(?:ke\s+)?)?(?:mode\s+)?(?:otomatis|auto(?:matic)?)(?:\s+(?:aja|saja|ya|lagi|mode))*\s*[.!]?$|^(?:switch|go)\s+(?:back\s+)?to\s+auto(?:matic)?(?:\s+mode)?\s*[.!]?$")
      .case_insensitive(true)
      .build()
      .expect("regex")
  })
}

/// Baca perintah ganti model di awal pesan. `/pakai deepseek jelaskan ini` → kunci "deepseek" lalu
/// kirim "jelaskan ini". Kalimat biasa hanya dikenali bila pesannya memang pendek ("pakai gemini ya")
/// atau berbentuk "pakai gemini: <pesan>", supaya kalimat seperti "pakai bahasa Inggris saat menjawab"
/// tidak salah dianggap perintah (lihat `resolve_command`, yang juga mewajibkan kata kuncinya cocok
/// dengan anggota).
pub fn parse_command(text: &str) -> Command {
  let t = text.trim();
  if let Some(rest) = t.strip_prefix('/') {
    let (cmd, arg) = rest.split_once(char::is_whitespace).map(|(c, a)| (c, a.trim())).unwrap_or((rest, ""));
    match cmd.to_ascii_lowercase().as_str() {
      "auto" | "otomatis" => return Command::SetAuto { rest: arg.to_string() },
      "pakai" | "pake" | "model" | "use" | "ganti" => {
        let (q, r) = arg.split_once(char::is_whitespace).map(|(q, r)| (q, r.trim())).unwrap_or((arg, ""));
        if q.is_empty() {
          return Command::None;
        }
        return Command::Use { query: q.to_string(), rest: r.to_string() };
      }
      _ => return Command::None,
    }
  }
  if natural_auto_re().is_match(t) {
    return Command::SetAuto { rest: String::new() };
  }
  if t.chars().count() <= 200 {
    if let Some(c) = natural_use_re().captures(t) {
      let q = c.get(1).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
      let rest = c.get(2).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
      // Kalimat panjang tanpa ":" bukan perintah.
      let words = t.split_whitespace().count();
      if c.get(2).is_some() || words <= 5 {
        return Command::Use { query: q, rest };
      }
    }
  }
  Command::None
}

fn norm(s: &str) -> String {
  s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

/// Sinonim platform umum.
fn platform_aliases(q: &str) -> Vec<String> {
  let q = norm(q);
  let mut v = vec![q.clone()];
  let extra: &[&str] = match q.as_str() {
    "gpt" | "chatgpt" | "openai" => &["openai", "gpt", "chatgpt"],
    "claude" | "anthropic" => &["claude", "anthropic"],
    "gemini" | "google" => &["gemini", "google"],
    "deepseek" | "ds" => &["deepseek"],
    "muse" | "meta" | "museai" => &["muse"],
    "grok" | "xai" => &["grok", "xai"],
    "qwen" | "tongyi" => &["qwen"],
    "kimi" | "moonshot" => &["kimi", "moonshot"],
    "codex" => &["codex"],
    _ => &[],
  };
  v.extend(extra.iter().map(|s| s.to_string()));
  v
}

/// Anggota (aktif) yang cocok dengan kata kunci, dalam urutan prioritas.
pub fn match_members<'a>(query: &str, members: &'a [Member]) -> Vec<&'a Member> {
  let keys = platform_aliases(query);
  if keys.iter().all(|k| k.is_empty()) {
    return Vec::new();
  }
  members
    .iter()
    .filter(|m| m.enabled)
    .filter(|m| {
      let hay = [norm(&m.platform), norm(&m.label), norm(&m.model), norm(&m.id)];
      keys.iter().filter(|k| !k.is_empty()).any(|k| hay.iter().any(|h| h == k || (k.len() >= 3 && h.contains(k.as_str()))))
    })
    .collect()
}

/// Terapkan perintah ke status. Mengembalikan (teks yang tetap dikirim, catatan sistem bila ada).
/// Perintah kalimat biasa yang kata kuncinya tidak cocok dengan anggota mana pun dianggap pesan biasa.
pub fn resolve_command(state: &mut MasterState, text: &str, lang_id: bool) -> (String, Option<String>) {
  let explicit = text.trim_start().starts_with('/');
  match parse_command(text) {
    Command::None => (text.to_string(), None),
    Command::SetAuto { rest } => {
      state.mode = Mode::Auto;
      (rest, Some(if lang_id { "Mode Otomatis: semua AI bergiliran sesuai urutan.".into() } else { "Auto mode: all AIs take turns in priority order.".into() }))
    }
    Command::Use { query, rest } => {
      let found = match_members(&query, &state.members);
      if found.is_empty() {
        if !explicit {
          return (text.to_string(), None);
        }
        return (String::new(), Some(if lang_id { format!("AI \"{query}\" tidak ditemukan di anggota Master.") } else { format!("No Master member matches \"{query}\".") }));
      }
      let names: Vec<String> = found.iter().map(|m| m.label.clone()).collect();
      state.mode = Mode::Locked(query.clone());
      (rest, Some(if lang_id { format!("Dikunci ke {}.", names.join(", ")) } else { format!("Locked to {}.", names.join(", ")) }))
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Satu giliran + rotasi
// ---------------------------------------------------------------------------------------------

pub trait MasterDriver: Send + Sync {
  /// Kirim riwayat (pesan terakhir = pertanyaan pengguna) ke satu anggota. Ok = teks balasan.
  fn send<'a>(&'a self, member: &'a Member, history: &'a [Msg], progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> BoxFuture<'a, Result<String, String>>;
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
  pub member_id: String,
  pub member_label: String,
  pub trigger: Option<Trigger>,
  pub error: String,
}

/// Kandidat untuk giliran ini: kunci → anggota yang cocok; otomatis → semua yang aktif.
/// Yang sedang cooldown (kuota/429/sesi keluar) ditaruh paling belakang, bukan dibuang.
pub fn candidates(state: &MasterState, now_ms: u64) -> Vec<Member> {
  let base: Vec<Member> = match &state.mode {
    Mode::Auto => state.members.iter().filter(|m| m.enabled).cloned().collect(),
    Mode::Locked(q) => match_members(q, &state.members).into_iter().cloned().collect(),
  };
  let (cool, ready): (Vec<Member>, Vec<Member>) = base.into_iter().partition(|m| state.cooldown_until.get(&m.id).map(|u| *u > now_ms).unwrap_or(false));
  ready.into_iter().chain(cool).collect()
}

fn label_of(m: &Member) -> String {
  if m.model.is_empty() {
    m.label.clone()
  } else {
    format!("{} · {}", m.label, m.model)
  }
}

/// Jalankan satu giliran. Pesan pengguna sudah ditambahkan ke `state.history` oleh pemanggil.
/// Menambahkan balasan (atau pesan sistem bila semua gagal) ke riwayat dan mengembalikan daftar
/// percobaan.
pub async fn run_turn(state: &mut MasterState, driver: &dyn MasterDriver, now_ms: u64, lang_id: bool, progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> Vec<Attempt> {
  let cands = candidates(state, now_ms);
  let mut attempts: Vec<Attempt> = Vec::new();
  if cands.is_empty() {
    state.history.push(Msg {
      role: "system".into(),
      text: if lang_id { "Belum ada anggota Master yang aktif/cocok. Atur anggota di layar Master.".into() } else { "No active/matching Master member. Set members on the Master screen.".into() },
      member_id: None,
      member_label: None,
      model: None,
      note: None,
      at_ms: now_ms,
    });
    return attempts;
  }
  let timeout = Duration::from_millis(if state.timeout_ms == 0 { DEFAULT_TIMEOUT_MS } else { state.timeout_ms });
  let history = state.history.clone();
  for m in cands {
    let res = match tokio::time::timeout(timeout, driver.send(&m, &history, progress.clone())).await {
      Ok(r) => r,
      Err(_) => Err("timeout".into()),
    };
    let verdict = match res {
      Ok(text) if !text.trim().is_empty() => {
        let note = if attempts.is_empty() {
          None
        } else {
          let hops: Vec<String> = attempts.iter().map(|a| format!("{}: {}", a.member_label, a.trigger.map(|t| trigger_text(t, lang_id)).unwrap_or(""))).collect();
          Some(if lang_id { format!("Pindah AI — {} → {}", hops.join("; "), m.label) } else { format!("Switched AI — {} → {}", hops.join("; "), m.label) })
        };
        state.history.push(Msg { role: "assistant".into(), text, member_id: Some(m.id.clone()), member_label: Some(label_of(&m)), model: (!m.model.is_empty()).then(|| m.model.clone()), note, at_ms: now_ms });
        attempts.push(Attempt { member_id: m.id.clone(), member_label: m.label.clone(), trigger: None, error: String::new() });
        trim_history(state);
        return attempts;
      }
      Ok(_) => (Verdict::Rotate(Trigger::Empty), String::new()),
      Err(e) => (verdict_for_error(&e), e),
    };
    match verdict {
      (Verdict::StopRegion, err) => {
        state.history.push(Msg { role: "assistant".into(), text: err.clone(), member_id: Some(m.id.clone()), member_label: Some(label_of(&m)), model: None, note: None, at_ms: now_ms });
        attempts.push(Attempt { member_id: m.id.clone(), member_label: m.label.clone(), trigger: None, error: err });
        trim_history(state);
        return attempts;
      }
      (Verdict::Rotate(t), err) => {
        if matches!(t, Trigger::Quota | Trigger::RateLimit | Trigger::LoggedOut) {
          state.cooldown_until.insert(m.id.clone(), now_ms + COOLDOWN_MS);
        }
        attempts.push(Attempt { member_id: m.id.clone(), member_label: m.label.clone(), trigger: Some(t), error: err.chars().take(300).collect() });
      }
    }
  }
  let lines: Vec<String> = attempts.iter().map(|a| format!("- {}: {}{}", a.member_label, a.trigger.map(|t| trigger_text(t, lang_id)).unwrap_or(""), if a.error.is_empty() { String::new() } else { format!(" ({})", a.error) })).collect();
  state.history.push(Msg {
    role: "system".into(),
    text: format!("{}\n{}", if lang_id { "Semua AI gagal menjawab:" } else { "All AIs failed to answer:" }, lines.join("\n")),
    member_id: None,
    member_label: None,
    model: None,
    note: None,
    at_ms: now_ms,
  });
  trim_history(state);
  attempts
}

fn trim_history(state: &mut MasterState) {
  if state.history.len() > MAX_HISTORY {
    let cut = state.history.len() - MAX_HISTORY;
    state.history.drain(..cut);
  }
}

/// Riwayat → pesan gaya OpenAI (untuk preset API & akun Muse). Pesan sistem Master (catatan
/// perintah/galat) tidak ikut dikirim. Balasan AI lain diberi awalan nama supaya AI berikutnya
/// tahu siapa yang menjawab.
pub fn history_as_openai(history: &[Msg], max_msgs: usize) -> Vec<serde_json::Value> {
  let msgs: Vec<&Msg> = history.iter().filter(|m| m.role == "user" || m.role == "assistant").collect();
  let start = msgs.len().saturating_sub(max_msgs);
  msgs[start..]
    .iter()
    .map(|m| {
      let content = match (&m.role[..], &m.member_label) {
        ("assistant", Some(l)) => format!("[{l}] {}", m.text),
        _ => m.text.clone(),
      };
      serde_json::json!({ "role": m.role, "content": content })
    })
    .collect()
}

/// Pertahankan urutan & status aktif anggota yang sudah ada; anggota baru ditambahkan di belakang;
/// anggota yang hilang (akun dihapus/keluar) dibuang.
pub fn merge_members(saved: &[Member], available: Vec<Member>) -> Vec<Member> {
  let mut out: Vec<Member> = Vec::new();
  for s in saved {
    if let Some(a) = available.iter().find(|a| a.id == s.id) {
      out.push(Member { enabled: s.enabled, ..a.clone() });
    }
  }
  for a in available {
    if !out.iter().any(|o| o.id == a.id) {
      out.push(a);
    }
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn commands() {
    assert_eq!(parse_command("/auto"), Command::SetAuto { rest: String::new() });
    assert_eq!(parse_command("/pakai deepseek jelaskan ini"), Command::Use { query: "deepseek".into(), rest: "jelaskan ini".into() });
    assert_eq!(parse_command("/model claude"), Command::Use { query: "claude".into(), rest: String::new() });
    assert_eq!(parse_command("pakai gemini ya"), Command::Use { query: "gemini".into(), rest: String::new() });
    assert_eq!(parse_command("ganti ke claude aja"), Command::Use { query: "claude".into(), rest: String::new() });
    assert_eq!(parse_command("pakai deepseek: tulis puisi"), Command::Use { query: "deepseek".into(), rest: "tulis puisi".into() });
    assert_eq!(parse_command("balik otomatis"), Command::SetAuto { rest: String::new() });
    assert_eq!(parse_command("switch to auto"), Command::SetAuto { rest: String::new() });
    assert_eq!(parse_command("pakai bahasa Inggris saat menjawab pertanyaan berikut ini ya"), Command::None);
    assert_eq!(parse_command("halo apa kabar"), Command::None);
  }

  #[test]
  fn verdicts() {
    assert_eq!(verdict_for_error("HTTP 429 Too Many Requests"), Verdict::Rotate(Trigger::RateLimit));
    assert_eq!(verdict_for_error("You've reached your usage limit"), Verdict::Rotate(Trigger::Quota));
    assert_eq!(verdict_for_error("503 service unavailable"), Verdict::Rotate(Trigger::Busy));
    assert_eq!(verdict_for_error("timeout"), Verdict::Rotate(Trigger::ErrorOrTimeout));
    assert_eq!(verdict_for_error("needs_auth: sign in again"), Verdict::Rotate(Trigger::LoggedOut));
    assert_eq!(verdict_for_error(""), Verdict::Rotate(Trigger::Empty));
    assert_eq!(verdict_for_error("Video generation isn't available in your country"), Verdict::StopRegion);
  }
}
