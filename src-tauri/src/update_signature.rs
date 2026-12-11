//! Sinaps Hub: verifikasi tanda tangan file pembaruan (format minisign, Ed25519).
//!
//! - Kunci publik ditanam saat build lewat env `SINAPS_UPDATE_PUBKEY` (baris base64 dari
//!   `minisign.pub`, diawali "RW..."; isi file utuh juga diterima).
//! - Bila kunci publik tertanam: file `<aset>.minisig` WAJIB ada di rilis dan harus cocok,
//!   kalau tidak pembaruan ditolak sebelum dipasang.
//! - Bila tidak tertanam: perilaku lama (cek SHA-256 dari manifest rilis saja).
//!
//! Format minisign (https://jedisct1.github.io/minisign/):
//! - kunci publik  = base64("Ed" || key_id[8] || pk[32])
//! - tanda tangan  = 4 baris: "untrusted comment: ...", base64(alg[2] || key_id[8] || sig[64]),
//!   "trusted comment: ...", base64(global_sig[64]).
//!   alg "ED" = pesan yang ditandatangani adalah BLAKE2b-512(file) (bawaan minisign >= 0.10),
//!   alg "Ed" = file mentah (mode lama). global_sig menandatangani sig[64] || trusted_comment.
//!
//! Pesan error memakai teks sumber Mandarin (konvensi upstream); terjemahan en/id ada di
//! `src/locales/en.ts` / `id.ts` dan ditampilkan lewat `tBackend()`.
#![cfg_attr(target_os = "ios", allow(dead_code))]
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use blake2::{Blake2b512, Digest};
use ring::signature::{UnparsedPublicKey, ED25519};
use std::io::Read;
use std::path::Path;

/// Batas file untuk mode lama "Ed" (seluruh file harus dibaca ke memori).
const MAX_LEGACY_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// Batas ukuran teks `.minisig` yang diterima.
pub const MAX_SIGNATURE_TEXT_BYTES: usize = 4096;

pub const ERR_SIG_MISSING: &str = "更新包缺少签名文件（.minisig），已拒绝安装";
pub const ERR_SIG_INVALID_FORMAT: &str = "更新包签名文件格式无效，已拒绝安装";
pub const ERR_SIG_KEY_MISMATCH: &str = "更新包签名不是由本应用信任的密钥签发，已拒绝安装";
pub const ERR_SIG_BAD: &str = "更新包签名校验失败（文件可能被篡改），已拒绝安装";
pub const ERR_SIG_COMMENT_BAD: &str = "更新包签名的可信注释校验失败，已拒绝安装";
pub const ERR_SIG_PUBKEY_INVALID: &str = "内置的更新公钥格式无效，无法校验更新包";
pub const ERR_SIG_READ_FILE: &str = "读取更新包以校验签名失败";
pub const ERR_SIG_FILE_TOO_LARGE: &str = "更新包过大，无法用旧版签名格式校验";

/// Kunci publik yang ditanam saat build (kosong/tidak diset = None).
pub fn embedded_public_key_text() -> Option<&'static str> {
  match option_env!("SINAPS_UPDATE_PUBKEY") {
    Some(v) if !v.trim().is_empty() => Some(v),
    _ => None,
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicKey {
  pub key_id: [u8; 8],
  pub key: [u8; 32],
}

impl PublicKey {
  /// ID kunci dalam heks huruf besar, seperti yang ditampilkan minisign.
  pub fn key_id_hex(&self) -> String {
    // minisign menampilkan key id sebagai angka little-endian 64-bit dalam heks.
    let mut rev = self.key_id;
    rev.reverse();
    rev.iter().map(|b| format!("{b:02X}")).collect()
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signature {
  pub prehashed: bool,
  pub key_id: [u8; 8],
  pub signature: [u8; 64],
  pub trusted_comment: String,
  pub global_signature: [u8; 64],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
  pub key_id_hex: String,
  pub trusted_comment: String,
}

fn decode_b64_exact(line: &str, len: usize) -> Option<Vec<u8>> {
  let bytes = B64.decode(line.trim()).ok()?;
  (bytes.len() == len).then_some(bytes)
}

/// Terima baris base64 saja ("RW...") atau isi `minisign.pub` utuh.
pub fn parse_public_key(text: &str) -> Result<PublicKey, &'static str> {
  let line = text
    .lines()
    .map(str::trim)
    .filter(|l| !l.is_empty() && !l.starts_with("untrusted comment:"))
    .last()
    .ok_or(ERR_SIG_PUBKEY_INVALID)?;
  let bytes = decode_b64_exact(line, 42).ok_or(ERR_SIG_PUBKEY_INVALID)?;
  if &bytes[0..2] != b"Ed" {
    return Err(ERR_SIG_PUBKEY_INVALID);
  }
  let mut key_id = [0u8; 8];
  key_id.copy_from_slice(&bytes[2..10]);
  let mut key = [0u8; 32];
  key.copy_from_slice(&bytes[10..42]);
  Ok(PublicKey { key_id, key })
}

pub fn parse_signature(text: &str) -> Result<Signature, &'static str> {
  if text.len() > MAX_SIGNATURE_TEXT_BYTES {
    return Err(ERR_SIG_INVALID_FORMAT);
  }
  let lines: Vec<&str> = text
    .lines()
    .map(|l| l.trim_end_matches('\r'))
    .filter(|l| !l.trim().is_empty())
    .collect();
  if lines.len() != 4 || !lines[0].starts_with("untrusted comment:") {
    return Err(ERR_SIG_INVALID_FORMAT);
  }
  let sig_bytes = decode_b64_exact(lines[1], 74).ok_or(ERR_SIG_INVALID_FORMAT)?;
  let prehashed = match &sig_bytes[0..2] {
    b"ED" => true,
    b"Ed" => false,
    _ => return Err(ERR_SIG_INVALID_FORMAT),
  };
  let trusted_comment = lines[2]
    .strip_prefix("trusted comment: ")
    .ok_or(ERR_SIG_INVALID_FORMAT)?
    .to_string();
  let global = decode_b64_exact(lines[3], 64).ok_or(ERR_SIG_INVALID_FORMAT)?;
  let mut key_id = [0u8; 8];
  key_id.copy_from_slice(&sig_bytes[2..10]);
  let mut signature = [0u8; 64];
  signature.copy_from_slice(&sig_bytes[10..74]);
  let mut global_signature = [0u8; 64];
  global_signature.copy_from_slice(&global);
  Ok(Signature {
    prehashed,
    key_id,
    signature,
    trusted_comment,
    global_signature,
  })
}

fn ed25519_ok(pk: &PublicKey, msg: &[u8], sig: &[u8; 64]) -> bool {
  UnparsedPublicKey::new(&ED25519, &pk.key[..])
    .verify(msg, &sig[..])
    .is_ok()
}

fn check_with_message(pk: &PublicKey, sig: &Signature, message: &[u8]) -> Result<Verified, &'static str> {
  if !ed25519_ok(pk, message, &sig.signature) {
    return Err(ERR_SIG_BAD);
  }
  let mut global_msg = Vec::with_capacity(64 + sig.trusted_comment.len());
  global_msg.extend_from_slice(&sig.signature);
  global_msg.extend_from_slice(sig.trusted_comment.as_bytes());
  if !ed25519_ok(pk, &global_msg, &sig.global_signature) {
    return Err(ERR_SIG_COMMENT_BAD);
  }
  Ok(Verified {
    key_id_hex: pk.key_id_hex(),
    trusted_comment: sig.trusted_comment.clone(),
  })
}

/// Verifikasi isi file yang sudah ada di memori.
#[cfg_attr(not(test), allow(dead_code))]
pub fn verify_bytes(pk: &PublicKey, sig: &Signature, data: &[u8]) -> Result<Verified, &'static str> {
  if sig.key_id != pk.key_id {
    return Err(ERR_SIG_KEY_MISMATCH);
  }
  if sig.prehashed {
    let digest = Blake2b512::digest(data);
    check_with_message(pk, sig, digest.as_slice())
  } else {
    check_with_message(pk, sig, data)
  }
}

/// Verifikasi file di disk (mode "ED" dibaca bertahap, tidak memuat seluruh file).
pub fn verify_file(pk: &PublicKey, sig: &Signature, path: &Path) -> Result<Verified, &'static str> {
  if sig.key_id != pk.key_id {
    return Err(ERR_SIG_KEY_MISMATCH);
  }
  let mut file = std::fs::File::open(path).map_err(|_| ERR_SIG_READ_FILE)?;
  if sig.prehashed {
    let mut hasher = Blake2b512::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
      let n = file.read(&mut buf).map_err(|_| ERR_SIG_READ_FILE)?;
      if n == 0 {
        break;
      }
      hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    check_with_message(pk, sig, digest.as_slice())
  } else {
    let len = file.metadata().map_err(|_| ERR_SIG_READ_FILE)?.len();
    if len > MAX_LEGACY_FILE_BYTES {
      return Err(ERR_SIG_FILE_TOO_LARGE);
    }
    let mut data = Vec::with_capacity(len as usize);
    file.read_to_end(&mut data).map_err(|_| ERR_SIG_READ_FILE)?;
    check_with_message(pk, sig, &data)
  }
}

/// Satu langkah lengkap: teks kunci publik + teks `.minisig` (bisa tidak ada) + file.
pub fn verify_update_file(
  pubkey_text: &str,
  signature_text: Option<&str>,
  path: &Path,
) -> Result<Verified, &'static str> {
  let pk = parse_public_key(pubkey_text)?;
  let sig_text = signature_text
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .ok_or(ERR_SIG_MISSING)?;
  let sig = parse_signature(sig_text)?;
  verify_file(&pk, &sig, path)
}

/// Alamat file tanda tangan untuk satu aset rilis: `<url aset>.minisig`.
pub fn signature_url_for(asset_url: &str) -> String {
  match asset_url.split_once('?') {
    Some((base, query)) => format!("{base}.minisig?{query}"),
    None => format!("{asset_url}.minisig"),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use ring::rand::SystemRandom;
  use ring::signature::{Ed25519KeyPair, KeyPair};

  struct TestKey {
    pair: Ed25519KeyPair,
    key_id: [u8; 8],
  }

  fn new_key(key_id: [u8; 8]) -> TestKey {
    let rng = SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    TestKey {
      pair: Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap(),
      key_id,
    }
  }

  fn pub_text(k: &TestKey) -> String {
    let mut raw = b"Ed".to_vec();
    raw.extend_from_slice(&k.key_id);
    raw.extend_from_slice(k.pair.public_key().as_ref());
    format!("untrusted comment: minisign public key\n{}\n", B64.encode(raw))
  }

  fn sign_text(k: &TestKey, data: &[u8], prehashed: bool, comment: &str) -> String {
    let msg: Vec<u8> = if prehashed {
      Blake2b512::digest(data).to_vec()
    } else {
      data.to_vec()
    };
    let sig = k.pair.sign(&msg);
    let mut line = if prehashed { b"ED".to_vec() } else { b"Ed".to_vec() };
    line.extend_from_slice(&k.key_id);
    line.extend_from_slice(sig.as_ref());
    let mut gmsg = sig.as_ref().to_vec();
    gmsg.extend_from_slice(comment.as_bytes());
    let gsig = k.pair.sign(&gmsg);
    format!(
      "untrusted comment: signature from minisign secret key\n{}\ntrusted comment: {}\n{}\n",
      B64.encode(line),
      comment,
      B64.encode(gsig.as_ref())
    )
  }

  fn temp_file(name: &str, data: &[u8]) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("sinaps-sig-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, data).unwrap();
    p
  }

  #[test]
  fn valid_prehashed_and_legacy_signatures_pass() {
    let k = new_key([1, 2, 3, 4, 5, 6, 7, 8]);
    let data = b"fake apk bytes \x00\x01\x02".repeat(5000);
    let path = temp_file("ok.apk", &data);
    for pre in [true, false] {
      let sig = sign_text(&k, &data, pre, "timestamp:1 file:ok.apk");
      let v = verify_update_file(&pub_text(&k), Some(&sig), &path).expect("must verify");
      assert_eq!(v.trusted_comment, "timestamp:1 file:ok.apk");
      assert_eq!(v.key_id_hex, "0807060504030201");
      let pk = parse_public_key(&pub_text(&k)).unwrap();
      assert!(verify_bytes(&pk, &parse_signature(&sig).unwrap(), &data).is_ok());
    }
  }

  #[test]
  fn pubkey_base64_line_only_is_accepted() {
    let k = new_key([9; 8]);
    let full = pub_text(&k);
    let line = full.lines().nth(1).unwrap();
    assert_eq!(parse_public_key(line).unwrap(), parse_public_key(&full).unwrap());
  }

  #[test]
  fn tampered_file_is_rejected() {
    let k = new_key([1; 8]);
    let data = b"original installer".to_vec();
    let sig = sign_text(&k, &data, true, "c");
    let mut bad = data.clone();
    bad[0] ^= 1;
    let path = temp_file("tampered.exe", &bad);
    assert_eq!(verify_update_file(&pub_text(&k), Some(&sig), &path), Err(ERR_SIG_BAD));
  }

  #[test]
  fn missing_signature_is_rejected() {
    let k = new_key([1; 8]);
    let path = temp_file("nosig.apk", b"x");
    assert_eq!(verify_update_file(&pub_text(&k), None, &path), Err(ERR_SIG_MISSING));
    assert_eq!(verify_update_file(&pub_text(&k), Some("  \n"), &path), Err(ERR_SIG_MISSING));
  }

  #[test]
  fn signature_from_other_key_is_rejected() {
    let trusted = new_key([1; 8]);
    let attacker_same_id = new_key([1; 8]);
    let attacker_other_id = new_key([2; 8]);
    let data = b"payload".to_vec();
    let path = temp_file("other.apk", &data);
    let s1 = sign_text(&attacker_same_id, &data, true, "c");
    assert_eq!(verify_update_file(&pub_text(&trusted), Some(&s1), &path), Err(ERR_SIG_BAD));
    let s2 = sign_text(&attacker_other_id, &data, true, "c");
    assert_eq!(
      verify_update_file(&pub_text(&trusted), Some(&s2), &path),
      Err(ERR_SIG_KEY_MISMATCH)
    );
  }

  #[test]
  fn edited_trusted_comment_is_rejected() {
    let k = new_key([3; 8]);
    let data = b"payload".to_vec();
    let path = temp_file("comment.apk", &data);
    let sig = sign_text(&k, &data, true, "file:a.apk").replace("file:a.apk", "file:b.apk");
    assert_eq!(verify_update_file(&pub_text(&k), Some(&sig), &path), Err(ERR_SIG_COMMENT_BAD));
  }

  #[test]
  fn malformed_inputs_are_rejected() {
    let k = new_key([4; 8]);
    let path = temp_file("m.apk", b"x");
    assert_eq!(verify_update_file("not base64", Some("x"), &path), Err(ERR_SIG_PUBKEY_INVALID));
    assert_eq!(
      verify_update_file(&pub_text(&k), Some("untrusted comment: a\nAAAA\ntrusted comment: b\nAAAA"), &path),
      Err(ERR_SIG_INVALID_FORMAT)
    );
    assert_eq!(
      verify_update_file(&pub_text(&k), Some(&"A".repeat(MAX_SIGNATURE_TEXT_BYTES + 1)), &path),
      Err(ERR_SIG_INVALID_FORMAT)
    );
  }

  // Vektor uji dari pembuat minisign (crate minisign-verify 0.2.5, src/lib.rs tests):
  // dibuat dengan alat minisign asli, pesan = b"test". Membuktikan format kita cocok.
  const REAL_PK: &str = "RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
  const REAL_SIG_LEGACY: &str = "untrusted comment: signature from minisign secret key\nRWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\ntrusted comment: timestamp:1555779966\tfile:test\nQtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==";
  const REAL_SIG_PREHASHED: &str = "untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1556193335\tfile:test\ny/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==";

  #[test]
  fn real_minisign_vectors_verify() {
    let path = temp_file("real-test.bin", b"test");
    let v = verify_update_file(REAL_PK, Some(REAL_SIG_LEGACY), &path).expect("legacy vector");
    assert_eq!(v.trusted_comment, "timestamp:1555779966\tfile:test");
    assert_eq!(v.key_id_hex, "E7620F1842B4E81F");
    verify_update_file(REAL_PK, Some(REAL_SIG_PREHASHED), &path).expect("prehashed vector");
    let wrong = temp_file("real-test-wrong.bin", b"Test");
    assert_eq!(verify_update_file(REAL_PK, Some(REAL_SIG_LEGACY), &wrong), Err(ERR_SIG_BAD));
    assert_eq!(verify_update_file(REAL_PK, Some(REAL_SIG_PREHASHED), &wrong), Err(ERR_SIG_BAD));
  }

  #[test]
  fn signature_url_appends_suffix() {
    assert_eq!(signature_url_for("https://x/a.apk"), "https://x/a.apk.minisig");
    assert_eq!(signature_url_for("https://x/a.apk?dl=1"), "https://x/a.apk.minisig?dl=1");
  }
}
