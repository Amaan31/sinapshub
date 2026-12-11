//! Sinaps Hub: enkripsi API key AI (preset "AI lewat API") di accounts.json.
//!
//! Key AES-256-GCM acak disimpan di file terpisah `.sinaps-secrets.key` di folder data app
//! (bukan di accounts.json). Jadi salinan/backup accounts.json saja tidak membocorkan API key.
//! Batasan jujur: key ada di perangkat yang sama, sehingga ini tidak melindungi dari orang yang
//! punya akses root ke folder data app.
use crate::storage::ExternalAgentRecord;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use std::fs;
use std::path::{Path, PathBuf};

const PREFIX: &str = "enc:v1:";
const KEY_FILE: &str = ".sinaps-secrets.key";

fn key_path(store_path: &Path) -> PathBuf {
  store_path.with_file_name(KEY_FILE)
}

fn read_key(store_path: &Path) -> Option<[u8; 32]> {
  let raw = fs::read_to_string(key_path(store_path)).ok()?;
  let decoded = B64.decode(raw.trim()).ok()?;
  decoded.try_into().ok()
}

fn load_or_create_key(store_path: &Path) -> Result<[u8; 32], String> {
  let path = key_path(store_path);
  if path.exists() {
    // File ada tapi rusak: jangan ditimpa (key lama hilang = semua API key tak bisa dibuka).
    return read_key(store_path).ok_or_else(|| "secret key file is invalid; not overwriting it".to_string());
  }
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|e| format!("secret key dir: {e}"))?;
  }
  let mut key = [0u8; 32];
  OsRng.fill_bytes(&mut key);
  // Tulis ke file sementara dulu, lalu pasang dengan hard link (atomik, gagal bila sudah ada).
  // Dengan create_new langsung, thread lain bisa membaca file yang masih kosong di antara
  // pembuatan dan penulisan lalu menganggapnya rusak (ditemukan uji paralel Gelombang G).
  let mut nonce = [0u8; 8];
  OsRng.fill_bytes(&mut nonce);
  let tmp = path.with_extension(format!("tmp-{}", nonce.iter().map(|b| format!("{b:02x}")).collect::<String>()));
  let mut opts = fs::OpenOptions::new();
  opts.write(true).create_new(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.mode(0o600);
  }
  {
    use std::io::Write;
    let mut file = opts.open(&tmp).map_err(|e| format!("secret key create: {e}"))?;
    if let Err(e) = file.write_all(B64.encode(key).as_bytes()).and_then(|_| file.sync_all()) {
      let _ = fs::remove_file(&tmp);
      return Err(format!("secret key write: {e}"));
    }
  }
  let linked = fs::hard_link(&tmp, &path);
  let _ = fs::remove_file(&tmp);
  match linked {
    Ok(()) => Ok(key),
    // Dibuat proses/thread lain barusan (isinya sudah lengkap): pakai milik dia.
    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
      read_key(store_path).ok_or_else(|| "secret key file is invalid".to_string())
    }
    Err(e) => Err(format!("secret key create: {e}")),
  }
}

fn seal(key: &[u8; 32], plain: &str) -> Result<String, String> {
  let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("cipher: {e}"))?;
  let mut nonce = [0u8; 12];
  OsRng.fill_bytes(&mut nonce);
  let ct = cipher
    .encrypt(Nonce::from_slice(&nonce), plain.as_bytes())
    .map_err(|e| format!("encrypt: {e}"))?;
  let mut out = nonce.to_vec();
  out.extend_from_slice(&ct);
  Ok(format!("{PREFIX}{}", B64.encode(out)))
}

fn open(key: &[u8; 32], sealed: &str) -> Option<String> {
  let raw = B64.decode(sealed.strip_prefix(PREFIX)?).ok()?;
  if raw.len() < 13 {
    return None;
  }
  let cipher = Aes256Gcm::new_from_slice(key).ok()?;
  let plain = cipher.decrypt(Nonce::from_slice(&raw[..12]), &raw[12..]).ok()?;
  String::from_utf8(plain).ok()
}

/// Enkripsi teks bebas dengan key yang sama (dipakai kunci adb milik app, lihat sinaps_adb).
pub fn seal_text(store_path: &Path, plain: &str) -> Result<String, String> {
  let key = load_or_create_key(store_path)?;
  seal(&key, plain)
}

/// Kebalikan `seal_text`. None bila key file hilang/berubah atau isi rusak.
pub fn open_text(store_path: &Path, sealed: &str) -> Option<String> {
  open(&read_key(store_path)?, sealed)
}

/// Dipanggil sebelum menulis accounts.json (pada salinan store).
pub fn seal_api_keys(store_path: &Path, agents: &mut [ExternalAgentRecord]) -> Result<(), String> {
  let key = load_or_create_key(store_path)?;
  for agent in agents.iter_mut() {
    if agent.api_key.is_empty() || agent.api_key.starts_with(PREFIX) {
      continue;
    }
    agent.api_key = seal(&key, &agent.api_key)?;
  }
  Ok(())
}

/// Dipanggil setelah membaca accounts.json. Key lama yang masih teks biasa dibiarkan apa adanya
/// (akan dienkripsi saat penyimpanan berikutnya). Mengembalikan pesan bila ada key yang tidak bisa dibuka.
pub fn open_api_keys(store_path: &Path, agents: &mut [ExternalAgentRecord]) -> Option<String> {
  if !agents.iter().any(|a| a.api_key.starts_with(PREFIX)) {
    return None;
  }
  let key = read_key(store_path);
  let mut failed = 0usize;
  for agent in agents.iter_mut() {
    if !agent.api_key.starts_with(PREFIX) {
      continue;
    }
    match key.as_ref().and_then(|k| open(k, &agent.api_key)) {
      Some(plain) => agent.api_key = plain,
      None => {
        agent.api_key.clear();
        failed += 1;
      }
    }
  }
  (failed > 0).then(|| {
    format!("{failed} API key could not be decrypted (key file missing or changed); please re-enter them.")
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn seal_open_roundtrip() {
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    let sealed = seal(&key, "sk-test-123").unwrap();
    assert!(sealed.starts_with(PREFIX));
    assert_eq!(open(&key, &sealed).as_deref(), Some("sk-test-123"));
    let other = [7u8; 32];
    assert!(open(&other, &sealed).is_none());
  }
}
