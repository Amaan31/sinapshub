//! Sinaps Hub Gelombang I: PIN untuk kartu persetujuan perintah mesin BERBAHAYA diperiksa di backend.
//!
//! Alur: saat agen/MCP memunculkan kartu untuk perintah berbahaya, pemanggil mendaftarkan
//! `expect(approval_id, binding)` (binding = hash mesin + perintah persis). Frontend memanggil
//! `confirm(approval_id, pin)`; PIN diperiksa oleh `sinaps_mcp_machines::verify_pin` (salah 5x →
//! terkunci 60 detik, tahan restart). Setelah jawaban "izinkan" diterima, pemanggil WAJIB memanggil
//! `take(approval_id, binding)`: hanya `true` bila PIN sudah benar untuk kartu ini, binding sama,
//! dan belum kedaluwarsa. Jawaban "izinkan" tanpa PIN (dari jalur mana pun: kartu chat, Hub, grup,
//! perangkat lain lewat sinkron, atau skrip di WebView) diperlakukan sebagai DITOLAK.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Batas antara PIN dimasukkan dan perintah dijalankan.
const CONFIRM_TTL_MS: u64 = 5 * 60 * 1000;
/// Kartu berbahaya yang menunggu paling banyak sekaligus (sisa lama dibuang).
const MAX_PENDING: usize = 64;

#[derive(Debug, Clone)]
struct Entry {
  binding: String,
  created_ms: u64,
  confirmed_ms: Option<u64>,
}

fn now_ms() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

fn table() -> &'static Mutex<HashMap<String, Entry>> {
  static T: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();
  T.get_or_init(|| Mutex::new(HashMap::new()))
}

type Verifier = fn(&str) -> Result<(), String>;

fn verifier() -> &'static Mutex<Verifier> {
  static V: OnceLock<Mutex<Verifier>> = OnceLock::new();
  V.get_or_init(|| Mutex::new(crate::sinaps_mcp_machines::verify_pin as Verifier))
}

/// Untuk uji: ganti pemeriksa PIN.
#[doc(hidden)]
pub fn set_verifier_for_tests(f: Verifier) {
  if let Ok(mut v) = verifier().lock() {
    *v = f;
  }
}

/// Ikatan kartu ke mesin + perintah persis (perintah lain/mesin lain tidak ikut tersetujui).
pub fn binding(machine_ref: &str, command: &str) -> String {
  use sha2::{Digest, Sha256};
  let mut h = Sha256::new();
  h.update(machine_ref.as_bytes());
  h.update([0u8]);
  h.update(command.as_bytes());
  h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Daftarkan kartu berbahaya yang butuh PIN.
pub fn expect(approval_id: &str, binding: &str) {
  let Ok(mut t) = table().lock() else { return };
  let now = now_ms();
  t.retain(|_, e| now.saturating_sub(e.created_ms) < CONFIRM_TTL_MS * 2);
  while t.len() >= MAX_PENDING {
    let oldest = t.iter().min_by_key(|(_, e)| e.created_ms).map(|(k, _)| k.clone());
    match oldest {
      Some(k) => {
        t.remove(&k);
      }
      None => break,
    }
  }
  // ID kartu tidak boleh dipakai ulang untuk perintah lain (saran tinjauan Codex): bila ID yang sama
  // datang dengan binding berbeda, kartu dirusak supaya `take` selalu gagal (gagal tertutup).
  if let Some(e) = t.get_mut(approval_id) {
    if e.binding != binding {
      e.binding = CONFLICT.to_string();
      e.confirmed_ms = None;
    }
    return;
  }
  t.insert(approval_id.to_string(), Entry { binding: binding.to_string(), created_ms: now, confirmed_ms: None });
}

/// Penanda kartu yang ID-nya bentrok; tidak pernah sama dengan hash sha256 hex.
const CONFLICT: &str = "!conflict";

/// Apakah kartu ini butuh PIN (dipakai frontend sebelum mengirim "izinkan").
pub fn required(approval_id: &str) -> bool {
  table().lock().map(|t| t.contains_key(approval_id)).unwrap_or(false)
}

/// PIN dari frontend. Err: PIN_GATE_UNKNOWN (kartu tidak dikenal/sudah selesai), MCPM_PIN_WRONG,
/// MCPM_PIN_LOCKED, MCPM_PIN_NOT_SET.
pub fn confirm(approval_id: &str, pin: &str) -> Result<(), String> {
  if !required(approval_id) {
    return Err("PIN_GATE_UNKNOWN".into());
  }
  let verify = *verifier().lock().map_err(|_| "PIN_GATE_LOCK".to_string())?;
  verify(pin)?;
  let mut t = table().lock().map_err(|_| "PIN_GATE_LOCK".to_string())?;
  match t.get_mut(approval_id) {
    Some(e) => {
      e.confirmed_ms = Some(now_ms());
      Ok(())
    }
    None => Err("PIN_GATE_UNKNOWN".into()),
  }
}

/// Ambil (dan hapus) hasil PIN untuk kartu ini. `true` hanya bila PIN benar, binding sama, dan
/// belum kedaluwarsa. Selalu menghapus entri (sekali pakai).
pub fn take(approval_id: &str, binding: &str) -> bool {
  let Some(e) = table().lock().ok().and_then(|mut t| t.remove(approval_id)) else { return false };
  let Some(at) = e.confirmed_ms else { return false };
  e.binding != CONFLICT && e.binding == binding && now_ms().saturating_sub(at) <= CONFIRM_TTL_MS
}

/// Buang kartu (ditolak / batas waktu / sesi berakhir).
pub fn forget(approval_id: &str) {
  if let Ok(mut t) = table().lock() {
    t.remove(approval_id);
  }
}

/// Teks untuk agen/log saat "izinkan" datang tanpa PIN.
pub fn missing_pin_text() -> &'static str {
  crate::session_manager::ui_text(
    "危险命令需要在本设备输入 PIN 才能批准；未执行。",
    "Dangerous commands need the PIN on this device to be approved; the command was not run.",
    "Perintah berbahaya hanya bisa disetujui dengan PIN di perangkat ini; perintah tidak dijalankan.",
  )
}

#[cfg(test)]
mod tests {
  use super::*;

  fn ok_123456(pin: &str) -> Result<(), String> {
    if pin == "123456" {
      Ok(())
    } else {
      Err("MCPM_PIN_WRONG".into())
    }
  }

  #[test]
  fn gate_rules() {
    set_verifier_for_tests(ok_123456);
    let b = binding("mi9", "rm -rf /tmp/x");

    // Tanpa PIN → izinkan dianggap ditolak.
    expect("a1", &b);
    assert!(required("a1"));
    assert!(!take("a1", &b));
    assert!(!required("a1"), "sekali pakai");

    // PIN salah → tidak tersetujui.
    expect("a2", &b);
    assert_eq!(confirm("a2", "000000").unwrap_err(), "MCPM_PIN_WRONG");
    assert!(!take("a2", &b));

    // PIN benar → tersetujui sekali, hanya untuk binding yang sama.
    expect("a3", &b);
    confirm("a3", "123456").unwrap();
    assert!(take("a3", &b));
    assert!(!take("a3", &b), "tidak bisa dipakai dua kali");

    expect("a4", &b);
    confirm("a4", "123456").unwrap();
    assert!(!take("a4", &binding("mi9", "rm -rf /")), "perintah lain tidak ikut");

    expect("a5", &b);
    confirm("a5", "123456").unwrap();
    assert!(!take("a5", &binding("laptop", "rm -rf /tmp/x")), "mesin lain tidak ikut");

    // Kartu tidak dikenal.
    assert_eq!(confirm("zz", "123456").unwrap_err(), "PIN_GATE_UNKNOWN");

    // forget.
    expect("a6", &b);
    forget("a6");
    assert!(!required("a6"));
    assert_eq!(confirm("a6", "123456").unwrap_err(), "PIN_GATE_UNKNOWN");
  }

  #[test]
  fn binding_separates_fields() {
    assert_ne!(binding("ab", "c"), binding("a", "bc"));
  }

  #[test]
  fn reused_id_with_other_command_fails_closed() {
    set_verifier_for_tests(ok_123456);
    let a = binding("m1", "ls");
    let b = binding("m1", "rm -rf /data");
    expect("dup-1", &a);
    expect("dup-1", &b);
    confirm("dup-1", "123456").unwrap();
    assert!(!take("dup-1", &a));
    expect("dup-2", &a);
    expect("dup-2", &b);
    confirm("dup-2", "123456").unwrap();
    assert!(!take("dup-2", &b));
  }
}
