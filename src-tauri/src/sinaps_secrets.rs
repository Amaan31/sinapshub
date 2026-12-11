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
use std::path::{Path, PathBuf};

const PREFIX: &str = "enc:v1:";
const KEY_FILE: &str = ".sinaps-secrets.key";

fn key_path(store_path: &Path) -> PathBuf {
  store_path.with_file_name(KEY_FILE)
}

fn parse_key(raw: &str) -> Option<[u8; 32]> {
  B64.decode(raw).ok()?.try_into().ok()
}

fn read_key(store_path: &Path) -> Option<[u8; 32]> {
  crate::sinaps_keyfile::read(&key_path(store_path), parse_key)
}

/// Tanpa hard link: Android menolak `link()` di folder data app (lihat sinaps_keyfile).
fn load_or_create_key(store_path: &Path) -> Result<[u8; 32], String> {
  crate::sinaps_keyfile::load_or_create(&key_path(store_path), "secret", parse_key, || {
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    (key, B64.encode(key))
  })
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
