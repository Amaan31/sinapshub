//! Sinaps Hub Gelombang I: kunci adb app di "brankas PIN".
//!
//! Kunci RSA adb = identitas app untuk SEMUA perangkat tambahan (perangkat yang diisi pengguna, tidak
//! ada yang hardcoded). Dulu disimpan di `adb-key.enc` (hanya disegel kunci perangkat
//! `.sinaps-secrets.key`). Sekarang di `adb-key.pin`:
//! - lapisan dalam: DER kunci privat dienkripsi AES-256-GCM dengan kunci dari PBKDF2-SHA256(PIN, salt);
//! - lapisan luar: seluruh JSON disegel `sinaps_secrets` (seperti dulu);
//! - sidik jari kunci publik disimpan di samping supaya status tetap tampil saat terkunci.
//!
//! Kunci privat hanya ada di memori Rust setelah `unlock(pin)` (PIN diperiksa backend, salah 5x →
//! terkunci 60 detik) sampai `lock()` / app ditutup. Tidak pernah dikirim ke WebView.
//! Migrasi: saat unlock pertama, kunci lama di `adb-key.enc` dibungkus ulang APA ADANYA (kunci sama
//! → sidik jari sama → perangkat yang sudah mengizinkan tidak bertanya ulang), dibaca balik dan
//! dicocokkan, baru file lama dihapus.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use zeroize::Zeroize;

pub const LEGACY_FILE: &str = "adb-key.enc";
pub const PIN_FILE: &str = "adb-key.pin";
const KDF_ITERATIONS: u32 = 150_000;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

#[derive(Serialize, Deserialize)]
struct PinFile {
  v: u32,
  fingerprint: String,
  salt: String,
  nonce: String,
  data: String,
}

struct Unlocked {
  kek: [u8; 32],
  salt: Vec<u8>,
  key: Option<rsa::RsaPrivateKey>,
}

impl Drop for Unlocked {
  fn drop(&mut self) {
    self.kek.zeroize();
  }
}

struct State {
  dir: Option<PathBuf>,
  unlocked: Option<Unlocked>,
}

fn state() -> &'static Mutex<State> {
  static S: OnceLock<Mutex<State>> = OnceLock::new();
  S.get_or_init(|| Mutex::new(State { dir: None, unlocked: None }))
}

type Verifier = fn(&str) -> Result<(), String>;

fn verifier() -> &'static Mutex<Verifier> {
  static V: OnceLock<Mutex<Verifier>> = OnceLock::new();
  V.get_or_init(|| Mutex::new(crate::sinaps_mcp_machines::verify_pin as Verifier))
}

#[doc(hidden)]
pub fn set_verifier_for_tests(f: Verifier) {
  if let Ok(mut v) = verifier().lock() {
    *v = f;
  }
}

/// Folder data app (berisi `accounts.json` = penanda kunci `sinaps_secrets`).
pub fn init(dir: &Path) {
  if let Ok(mut s) = state().lock() {
    if s.dir.as_deref() != Some(dir) {
      s.unlocked = None;
    }
    s.dir = Some(dir.to_path_buf());
  }
}

fn dir() -> Result<PathBuf, String> {
  state().lock().ok().and_then(|s| s.dir.clone()).ok_or_else(|| "ADB_NOT_READY".to_string())
}

fn store_path(dir: &Path) -> PathBuf {
  dir.join("accounts.json")
}

fn derive_kek(pin: &str, salt: &[u8]) -> [u8; 32] {
  let mut out = [0u8; 32];
  pbkdf2::pbkdf2_hmac::<sha2::Sha256>(format!("adbkey:{pin}").as_bytes(), salt, KDF_ITERATIONS, &mut out);
  out
}

fn fingerprint(key: &rsa::RsaPrivateKey) -> String {
  crate::sinaps_adb::pubkey_fingerprint(&key.to_public_key()).unwrap_or_default()
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
  // Nama sementara unik + create_new: tidak menimpa/mengikuti file atau symlink yang sudah ada.
  let tmp = path.with_extension(format!("tmp{:016x}", rand::random::<u64>()));
  let mut opts = std::fs::OpenOptions::new();
  opts.write(true).create_new(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.mode(0o600);
  }
  {
    use std::io::Write;
    let mut f = opts.open(&tmp).map_err(|e| format!("ADB_KEY_WRITE: {e}"))?;
    f.write_all(text.as_bytes()).and_then(|_| f.sync_all()).map_err(|e| format!("ADB_KEY_WRITE: {e}"))?;
  }
  std::fs::rename(&tmp, path).map_err(|e| {
    let _ = std::fs::remove_file(&tmp);
    format!("ADB_KEY_WRITE: {e}")
  })
}

fn read_pin_file(dir: &Path) -> Result<Option<PinFile>, String> {
  let sealed = match std::fs::read_to_string(dir.join(PIN_FILE)) {
    Ok(s) => s,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(e) => return Err(format!("ADB_KEY_READ: {e}")),
  };
  let json = crate::sinaps_secrets::open_text(&store_path(dir), sealed.trim()).ok_or_else(|| "ADB_KEY_LOCKED".to_string())?;
  serde_json::from_str(&json).map(Some).map_err(|_| "ADB_KEY_INVALID".to_string())
}

fn write_pin_file(dir: &Path, kek: &[u8; 32], salt: &[u8], key: &rsa::RsaPrivateKey) -> Result<(), String> {
  let mut der = crate::sinaps_adb::key_to_der(key)?;
  let mut nonce = [0u8; 12];
  rand::thread_rng().fill_bytes(&mut nonce);
  let cipher = Aes256Gcm::new_from_slice(kek).map_err(|_| "ADB_KEY_CRYPTO".to_string())?;
  let data = cipher.encrypt(Nonce::from_slice(&nonce), der.as_slice()).map_err(|_| "ADB_KEY_CRYPTO".to_string());
  der.zeroize();
  let file = PinFile { v: 1, fingerprint: fingerprint(key), salt: B64.encode(salt), nonce: B64.encode(nonce), data: B64.encode(data?) };
  let json = serde_json::to_string(&file).map_err(|e| e.to_string())?;
  let sealed = crate::sinaps_secrets::seal_text(&store_path(dir), &json)?;
  write_atomic(&dir.join(PIN_FILE), &sealed)
}

/// Err "ADB_KEY_PIN_MISMATCH" bila kunci di file tidak dibungkus PIN ini.
fn decrypt_pin_file(file: &PinFile, kek: &[u8; 32]) -> Result<rsa::RsaPrivateKey, String> {
  let nonce = B64.decode(&file.nonce).map_err(|_| "ADB_KEY_INVALID".to_string())?;
  let data = B64.decode(&file.data).map_err(|_| "ADB_KEY_INVALID".to_string())?;
  if nonce.len() != 12 {
    return Err("ADB_KEY_INVALID".into());
  }
  let cipher = Aes256Gcm::new_from_slice(kek).map_err(|_| "ADB_KEY_CRYPTO".to_string())?;
  let mut der = cipher.decrypt(Nonce::from_slice(&nonce), data.as_slice()).map_err(|_| "ADB_KEY_PIN_MISMATCH".to_string())?;
  let key = crate::sinaps_adb::key_from_der(&der);
  der.zeroize();
  key
}

fn read_legacy(dir: &Path) -> Result<Option<rsa::RsaPrivateKey>, String> {
  let sealed = match std::fs::read_to_string(dir.join(LEGACY_FILE)) {
    Ok(s) => s,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(e) => return Err(format!("ADB_KEY_READ: {e}")),
  };
  let mut b64 = crate::sinaps_secrets::open_text(&store_path(dir), sealed.trim()).ok_or_else(|| "ADB_KEY_LOCKED".to_string())?;
  let der = B64.decode(b64.trim()).map_err(|_| "ADB_KEY_INVALID".to_string());
  b64.zeroize();
  let mut der = der?;
  let key = crate::sinaps_adb::key_from_der(&der);
  der.zeroize();
  key.map(Some)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
  /// Ada kunci adb (di brankas PIN atau masih format lama).
  pub exists: bool,
  /// true = kunci ada tapi belum dibuka dengan PIN sejak app dibuka.
  pub locked: bool,
  pub fingerprint: Option<String>,
  /// Masih format lama (`adb-key.enc`), akan dipindah saat dibuka dengan PIN.
  pub legacy: bool,
  pub error: Option<String>,
}

pub fn status() -> VaultStatus {
  let d = match dir() {
    Ok(d) => d,
    Err(e) => return VaultStatus { exists: false, locked: true, fingerprint: None, legacy: false, error: Some(e) },
  };
  let unlocked_fp = state()
    .lock()
    .ok()
    .and_then(|s| s.unlocked.as_ref().and_then(|u| u.key.as_ref().map(fingerprint)));
  let is_unlocked = state().lock().map(|s| s.unlocked.is_some()).unwrap_or(false);
  match read_pin_file(&d) {
    Ok(Some(f)) => {
      return VaultStatus { exists: true, locked: !is_unlocked, fingerprint: Some(unlocked_fp.unwrap_or(f.fingerprint)), legacy: false, error: None }
    }
    Ok(None) => {}
    Err(e) => return VaultStatus { exists: true, locked: !is_unlocked, fingerprint: None, legacy: false, error: Some(e) },
  }
  match read_legacy(&d) {
    Ok(Some(k)) => VaultStatus { exists: true, locked: !is_unlocked, fingerprint: Some(fingerprint(&k)), legacy: true, error: None },
    Ok(None) => VaultStatus { exists: false, locked: !is_unlocked, fingerprint: None, legacy: false, error: None },
    Err(e) => VaultStatus { exists: true, locked: !is_unlocked, fingerprint: None, legacy: true, error: Some(e) },
  }
}

/// Buka brankas kunci adb dengan PIN (diperiksa backend). Memindahkan kunci format lama bila ada.
/// Berat (PBKDF2 2x): panggil dari thread blocking.
pub fn unlock(pin: &str) -> Result<VaultStatus, String> {
  let verify = *verifier().lock().map_err(|_| "ADB_VAULT_LOCK".to_string())?;
  verify(pin)?;
  let d = dir()?;
  let (kek, salt, key) = match read_pin_file(&d)? {
    Some(f) => {
      let salt = B64.decode(&f.salt).map_err(|_| "ADB_KEY_INVALID".to_string())?;
      let kek = derive_kek(pin, &salt);
      let key = decrypt_pin_file(&f, &kek)?;
      // Sisa file lama dari migrasi yang terputus: kunci sudah aman di brankas → hapus.
      if let Ok(Some(old)) = read_legacy(&d) {
        if fingerprint(&old) == fingerprint(&key) {
          let _ = std::fs::remove_file(d.join(LEGACY_FILE));
        }
      }
      (kek, salt, Some(key))
    }
    None => {
      let mut salt = vec![0u8; 16];
      rand::thread_rng().fill_bytes(&mut salt);
      let kek = derive_kek(pin, &salt);
      let key = match read_legacy(&d)? {
        Some(old) => {
          let fp = fingerprint(&old);
          write_pin_file(&d, &kek, &salt, &old)?;
          // Baca balik sebelum file lama dihapus.
          let back = read_pin_file(&d)?.ok_or_else(|| "ADB_KEY_MIGRATE".to_string())?;
          let check = decrypt_pin_file(&back, &kek)?;
          if fingerprint(&check) != fp || back.fingerprint != fp {
            let _ = std::fs::remove_file(d.join(PIN_FILE));
            return Err("ADB_KEY_MIGRATE".into());
          }
          std::fs::remove_file(d.join(LEGACY_FILE)).map_err(|e| format!("ADB_KEY_WRITE: {e}"))?;
          Some(old)
        }
        None => None,
      };
      (kek, salt, key)
    }
  };
  let mut s = state().lock().map_err(|_| "ADB_VAULT_LOCK".to_string())?;
  s.unlocked = Some(Unlocked { kek, salt, key });
  drop(s);
  Ok(status())
}

/// Kunci lagi (brankas dikunci / app ke latar). Kunci privat dibuang dari memori.
pub fn lock() {
  if let Ok(mut s) = state().lock() {
    s.unlocked = None;
  }
}

pub fn is_unlocked() -> bool {
  state().lock().map(|s| s.unlocked.is_some()).unwrap_or(false)
}

/// Kunci untuk koneksi adb. Err "ADB_KEY_PIN_REQUIRED" bila brankas belum dibuka.
/// Ok(None) = belum ada kunci (dibuat lewat `store_new_key` saat brankas terbuka).
pub fn current_key() -> Result<Option<rsa::RsaPrivateKey>, String> {
  let s = state().lock().map_err(|_| "ADB_VAULT_LOCK".to_string())?;
  match &s.unlocked {
    Some(u) => Ok(u.key.clone()),
    None => Err("ADB_KEY_PIN_REQUIRED".into()),
  }
}

/// Simpan kunci baru (dibuat di thread blocking) ke brankas yang sedang terbuka. Bila sudah ada
/// kunci (dibuat bersamaan), yang lama dipakai.
pub fn store_new_key(key: rsa::RsaPrivateKey) -> Result<rsa::RsaPrivateKey, String> {
  let d = dir()?;
  let mut s = state().lock().map_err(|_| "ADB_VAULT_LOCK".to_string())?;
  let u = s.unlocked.as_mut().ok_or_else(|| "ADB_KEY_PIN_REQUIRED".to_string())?;
  if let Some(k) = &u.key {
    return Ok(k.clone());
  }
  write_pin_file(&d, &u.kek, &u.salt, &key)?;
  u.key = Some(key.clone());
  Ok(key)
}

/// PIN diganti (setelah `sinaps_mcp_machines::pin_sync` berhasil): bungkus ulang kunci dengan PIN
/// baru. Tidak ada kunci di brankas → tidak berbuat apa-apa.
pub fn rewrap(old_pin: &str, new_pin: &str) -> Result<(), String> {
  let d = dir()?;
  let Some(f) = read_pin_file(&d)? else { return Ok(()) };
  let old_salt = B64.decode(&f.salt).map_err(|_| "ADB_KEY_INVALID".to_string())?;
  let key = decrypt_pin_file(&f, &derive_kek(old_pin, &old_salt))?;
  let mut salt = vec![0u8; 16];
  rand::thread_rng().fill_bytes(&mut salt);
  let kek = derive_kek(new_pin, &salt);
  write_pin_file(&d, &kek, &salt, &key)?;
  if let Ok(mut s) = state().lock() {
    if let Some(u) = s.unlocked.as_mut() {
      u.kek = kek;
      u.salt = salt;
      u.key = Some(key);
    }
  }
  Ok(())
}

/// Hapus kunci adb app (semua perangkat harus mengizinkan kunci baru). Brankas tetap terbuka bila
/// sedang terbuka, supaya kunci baru bisa langsung dibuat.
pub fn reset() -> Result<(), String> {
  let d = dir()?;
  for f in [PIN_FILE, LEGACY_FILE] {
    match std::fs::remove_file(d.join(f)) {
      Ok(()) => {}
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
      Err(e) => return Err(format!("ADB_KEY_WRITE: {e}")),
    }
  }
  if let Ok(mut s) = state().lock() {
    if let Some(u) = s.unlocked.as_mut() {
      u.key = None;
    }
  }
  Ok(())
}

/// Hanya untuk uji: tulis kunci format lama seperti versi sebelum Gelombang I.
#[doc(hidden)]
pub fn write_legacy_for_tests(dir: &Path, key: &rsa::RsaPrivateKey) -> Result<(), String> {
  let der = crate::sinaps_adb::key_to_der(key)?;
  let sealed = crate::sinaps_secrets::seal_text(&store_path(dir), &B64.encode(der))?;
  write_atomic(&dir.join(LEGACY_FILE), &sealed)
}
