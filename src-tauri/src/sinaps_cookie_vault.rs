//! Sinaps Hub: brankas cookie terenkripsi per akun, untuk "Pulihkan sesi".
//!
//! Isi brankas = salinan cookie terakhir yang ditulis app ke penyimpanan cookie WebView akun
//! (hasil import, login lewat protokol, atau "Simpan cadangan sesi"). Dipakai untuk menulis ulang
//! cookie bila penyimpanan cookie WebView kosong/kedaluwarsa.
//!
//! Backend:
//! - Android: dienkripsi di Kotlin (`SinapsCookieVault.kt`) dengan kunci AES-256-GCM di Android
//!   Keystore yang tidak bisa diekspor. Rust hanya mengirim/menerima JSON lewat IPC plugin (memori).
//! - Desktop/iOS: modul ini. AES-256-GCM dengan kunci acak di file `.sinaps-cookie-vault.key`
//!   (izin 0600 di Unix), entri di `cookie-vault/<uuid>.vault`. Batasan jujur: kunci ada di folder
//!   data app yang sama, jadi tidak melindungi dari orang yang bisa membaca folder data app.
//!
//! Yang TIDAK bisa dilakukan app: database cookie milik WebView sendiri tetap disimpan oleh
//! WebView sistem/OS dan tidak dienkripsi ulang oleh Sinaps Hub.
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const ENTRY_VERSION: u8 = 1;
const FILE_MAGIC: &[u8; 4] = b"SCV1";
const KEY_FILE: &str = ".sinaps-cookie-vault.key";
const DIR_NAME: &str = "cookie-vault";
const EXT: &str = "vault";
/// Cookie dengan sisa umur di bawah ini tidak dipulihkan (jangan "menghidupkan" cookie yang hampir mati).
pub const MIN_RESTORE_SECS: i64 = 60;
pub const MAX_RESTORE_SECS: i64 = 365 * 86_400;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCookie {
  pub name: String,
  pub value: String,
  pub domain: String,
  pub path: String,
  pub secure: bool,
  pub http_only: bool,
  pub same_site: Option<String>,
  /// Detik epoch kedaluwarsa. None = cookie sesi (tanpa kedaluwarsa).
  pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
  pub v: u8,
  pub provider_id: String,
  pub uuid: String,
  pub saved_at: i64,
  /// "import" | "snapshot"
  pub source: String,
  pub cookies: Vec<VaultCookie>,
}

/// Cookie siap ditulis ulang: sama dengan VaultCookie tapi kedaluwarsa jadi max-age relatif.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestorableCookie {
  pub name: String,
  pub value: String,
  pub domain: String,
  pub path: String,
  pub secure: bool,
  pub http_only: bool,
  pub same_site: Option<String>,
  pub max_age_secs: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestorePlan {
  pub cookies: Vec<RestorableCookie>,
  pub expired: usize,
}

/// UUID akun dipakai sebagai nama file dan AAD; hanya huruf/angka/tanda minus yang boleh.
pub fn valid_uuid(uuid: &str) -> bool {
  !uuid.is_empty() && uuid.len() <= 64 && uuid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// `max_age_secs` relatif terhadap `now_secs` -> kedaluwarsa absolut.
pub fn expires_at_from_max_age(max_age_secs: Option<i64>, now_secs: i64) -> Option<i64> {
  max_age_secs.map(|age| now_secs.saturating_add(age.max(0)))
}

pub fn restore_plan(entry: &VaultEntry, now_secs: i64) -> RestorePlan {
  let mut cookies = Vec::new();
  let mut expired = 0usize;
  for c in &entry.cookies {
    let max_age_secs = match c.expires_at {
      None => None,
      Some(exp) => {
        let remaining = exp.saturating_sub(now_secs);
        if remaining < MIN_RESTORE_SECS {
          expired += 1;
          continue;
        }
        Some(remaining.min(MAX_RESTORE_SECS))
      }
    };
    cookies.push(RestorableCookie {
      name: c.name.clone(),
      value: c.value.clone(),
      domain: c.domain.clone(),
      path: c.path.clone(),
      secure: c.secure,
      http_only: c.http_only,
      same_site: c.same_site.clone(),
      max_age_secs,
    });
  }
  RestorePlan { cookies, expired }
}

/// Validasi isi setelah dekripsi: versi, uuid, provider harus cocok dengan yang diminta.
pub fn parse_entry(json: &str, uuid: &str, provider_id: Option<&str>) -> Result<VaultEntry, String> {
  let entry: VaultEntry = serde_json::from_str(json).map_err(|_| "cookie vault entry is malformed".to_string())?;
  if entry.v != ENTRY_VERSION {
    return Err("cookie vault entry version is not supported".to_string());
  }
  if entry.uuid != uuid {
    return Err("cookie vault entry belongs to another account".to_string());
  }
  if let Some(pid) = provider_id {
    if entry.provider_id != pid {
      return Err("cookie vault entry belongs to another platform".to_string());
    }
  }
  Ok(entry)
}

// ---------------------------------------------------------------- kripto (desktop/iOS)

fn seal(key: &[u8; 32], uuid: &str, plain: &[u8]) -> Result<Vec<u8>, String> {
  let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "cipher init failed".to_string())?;
  let mut nonce = [0u8; 12];
  OsRng.fill_bytes(&mut nonce);
  let ct = cipher
    .encrypt(Nonce::from_slice(&nonce), Payload { msg: plain, aad: uuid.as_bytes() })
    .map_err(|_| "encrypt failed".to_string())?;
  let mut out = Vec::with_capacity(4 + 12 + ct.len());
  out.extend_from_slice(FILE_MAGIC);
  out.extend_from_slice(&nonce);
  out.extend_from_slice(&ct);
  Ok(out)
}

fn open(key: &[u8; 32], uuid: &str, sealed: &[u8]) -> Option<Vec<u8>> {
  if sealed.len() < 4 + 12 + 16 || &sealed[..4] != FILE_MAGIC {
    return None;
  }
  let cipher = Aes256Gcm::new_from_slice(key).ok()?;
  cipher
    .decrypt(Nonce::from_slice(&sealed[4..16]), Payload { msg: &sealed[16..], aad: uuid.as_bytes() })
    .ok()
}

// ---------------------------------------------------------------- file (desktop/iOS)

pub struct FileVault {
  root: PathBuf,
}

impl FileVault {
  /// `app_data_dir` = folder data app (tempat accounts.json).
  pub fn new(app_data_dir: &Path) -> Self {
    Self { root: app_data_dir.to_path_buf() }
  }

  fn key_path(&self) -> PathBuf {
    self.root.join(KEY_FILE)
  }

  fn dir(&self) -> PathBuf {
    self.root.join(DIR_NAME)
  }

  fn entry_path(&self, uuid: &str) -> PathBuf {
    self.dir().join(format!("{uuid}.{EXT}"))
  }

  fn read_key(&self) -> Option<[u8; 32]> {
    let raw = fs::read_to_string(self.key_path()).ok()?;
    B64.decode(raw.trim()).ok()?.try_into().ok()
  }

  fn load_or_create_key(&self) -> Result<[u8; 32], String> {
    let path = self.key_path();
    if path.exists() {
      // Rusak: jangan ditimpa diam-diam; entri lama tidak akan bisa dibuka lagi.
      return self.read_key().ok_or_else(|| "cookie vault key file is invalid; not overwriting it".to_string());
    }
    fs::create_dir_all(&self.root).map_err(|e| format!("cookie vault dir: {}", e.kind()))?;
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    match private_create_new(&path) {
      Ok(mut file) => {
        file
          .write_all(B64.encode(key).as_bytes())
          .and_then(|_| file.sync_all())
          .map_err(|e| format!("cookie vault key write: {}", e.kind()))?;
        Ok(key)
      }
      Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
        self.read_key().ok_or_else(|| "cookie vault key file is invalid".to_string())
      }
      Err(e) => Err(format!("cookie vault key create: {}", e.kind())),
    }
  }

  pub fn put(&self, entry: &VaultEntry) -> Result<(), String> {
    if !valid_uuid(&entry.uuid) {
      return Err("invalid account id".to_string());
    }
    let key = self.load_or_create_key()?;
    let json = serde_json::to_vec(entry).map_err(|_| "cookie vault encode failed".to_string())?;
    let sealed = seal(&key, &entry.uuid, &json)?;
    let dir = self.dir();
    fs::create_dir_all(&dir).map_err(|e| format!("cookie vault dir: {}", e.kind()))?;
    let tmp = dir.join(format!(".{}.{}.tmp", entry.uuid, std::process::id()));
    let res = (|| -> std::io::Result<()> {
      let _ = fs::remove_file(&tmp);
      let mut f = private_create_new(&tmp)?;
      f.write_all(&sealed)?;
      f.sync_all()?;
      fs::rename(&tmp, self.entry_path(&entry.uuid))
    })();
    if res.is_err() {
      let _ = fs::remove_file(&tmp);
    }
    res.map_err(|e| format!("cookie vault write: {}", e.kind()))
  }

  /// Ok(None) = tidak ada entri. Entri yang tidak bisa dibuka (kunci hilang/berubah) dihapus
  /// dan dilaporkan sebagai error, bukan diganti kunci baru.
  pub fn get(&self, uuid: &str) -> Result<Option<String>, String> {
    if !valid_uuid(uuid) {
      return Err("invalid account id".to_string());
    }
    let path = self.entry_path(uuid);
    let sealed = match fs::read(&path) {
      Ok(b) => b,
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
      Err(e) => return Err(format!("cookie vault read: {}", e.kind())),
    };
    let plain = self.read_key().and_then(|k| open(&k, uuid, &sealed));
    match plain.and_then(|p| String::from_utf8(p).ok()) {
      Some(s) => Ok(Some(s)),
      None => {
        let _ = wipe_file(&path);
        Err("cookie vault entry could not be decrypted and was removed".to_string())
      }
    }
  }

  pub fn delete(&self, uuid: &str) -> Result<(), String> {
    if !valid_uuid(uuid) {
      return Err("invalid account id".to_string());
    }
    wipe_file(&self.entry_path(uuid)).map_err(|e| format!("cookie vault delete: {}", e.kind()))
  }

  /// (uuid, waktu simpan ms dari mtime file). Tidak mendekripsi apa pun.
  pub fn list(&self) -> Vec<(String, i64)> {
    let Ok(rd) = fs::read_dir(self.dir()) else {
      return Vec::new();
    };
    let mut out = Vec::new();
    for ent in rd.flatten() {
      let name = ent.file_name().to_string_lossy().to_string();
      let Some(uuid) = name.strip_suffix(&format!(".{EXT}")) else {
        continue;
      };
      if !valid_uuid(uuid) {
        continue;
      }
      let ms = ent
        .metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
      out.push((uuid.to_string(), ms));
    }
    out.sort();
    out
  }
}

fn private_create_new(path: &Path) -> std::io::Result<fs::File> {
  let mut opts = fs::OpenOptions::new();
  opts.write(true).create_new(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.mode(0o600);
  }
  opts.open(path)
}

/// Timpa isi dengan nol lalu hapus. Isinya memang sudah terenkripsi; penimpaan hanya usaha
/// tambahan (SSD/flash tidak menjamin blok lama benar-benar tertimpa).
fn wipe_file(path: &Path) -> std::io::Result<()> {
  match fs::metadata(path) {
    Ok(meta) => {
      if let Ok(mut f) = fs::OpenOptions::new().write(true).open(path) {
        let zeros = vec![0u8; meta.len().min(8 * 1024 * 1024) as usize];
        let _ = f.write_all(&zeros).and_then(|_| f.sync_all());
      }
      fs::remove_file(path)
    }
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(e) => Err(e),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn tmpdir(tag: &str) -> PathBuf {
    let mut b = [0u8; 6];
    OsRng.fill_bytes(&mut b);
    let p = std::env::temp_dir().join(format!("scv-test-{tag}-{}", B64.encode(b).replace(['/', '+', '='], "x")));
    fs::create_dir_all(&p).unwrap();
    p
  }

  fn cookie(name: &str, exp: Option<i64>) -> VaultCookie {
    VaultCookie {
      name: name.into(),
      value: "secret-value-123".into(),
      domain: ".example.com".into(),
      path: "/".into(),
      secure: true,
      http_only: true,
      same_site: Some("lax".into()),
      expires_at: exp,
    }
  }

  fn entry(uuid: &str, cookies: Vec<VaultCookie>) -> VaultEntry {
    VaultEntry { v: ENTRY_VERSION, provider_id: "muse".into(), uuid: uuid.into(), saved_at: 1000, source: "import".into(), cookies }
  }

  const U: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const U2: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

  #[test]
  fn seal_open_roundtrip_and_aad_binding() {
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    let sealed = seal(&key, U, b"hello").unwrap();
    assert_eq!(open(&key, U, &sealed).as_deref(), Some(&b"hello"[..]));
    assert!(open(&key, U2, &sealed).is_none(), "ciphertext must not open under another account id");
    assert!(open(&[1u8; 32], U, &sealed).is_none());
    let mut tampered = sealed.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 1;
    assert!(open(&key, U, &tampered).is_none());
  }

  #[test]
  fn file_vault_put_get_delete_no_plaintext_on_disk() {
    let dir = tmpdir("rt");
    let v = FileVault::new(&dir);
    let e = entry(U, vec![cookie("sid", Some(5000)), cookie("pref", None)]);
    v.put(&e).unwrap();
    let raw = fs::read(dir.join(DIR_NAME).join(format!("{U}.{EXT}"))).unwrap();
    let hay = String::from_utf8_lossy(&raw);
    assert!(!hay.contains("secret-value-123") && !hay.contains("sid"), "vault file must not contain plaintext");
    let back = v.get(U).unwrap().unwrap();
    assert_eq!(parse_entry(&back, U, Some("muse")).unwrap(), e);
    assert_eq!(v.list().len(), 1);
    // tidak ada sisa file sementara
    let names: Vec<_> = fs::read_dir(dir.join(DIR_NAME)).unwrap().flatten().map(|d| d.file_name()).collect();
    assert_eq!(names.len(), 1);
    v.delete(U).unwrap();
    assert!(v.get(U).unwrap().is_none());
    assert!(v.list().is_empty());
    v.delete(U).unwrap(); // hapus dua kali tetap OK
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      let mode = fs::metadata(dir.join(KEY_FILE)).unwrap().permissions().mode() & 0o777;
      assert_eq!(mode, 0o600);
    }
    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn wrong_key_entry_is_removed_and_key_not_overwritten() {
    let dir = tmpdir("wk");
    let v = FileVault::new(&dir);
    v.put(&entry(U, vec![cookie("sid", None)])).unwrap();
    // kunci diganti (mis. file kunci dipulihkan dari tempat lain)
    fs::write(dir.join(KEY_FILE), B64.encode([9u8; 32])).unwrap();
    assert!(v.get(U).is_err());
    assert!(v.get(U).unwrap().is_none(), "undecryptable entry is removed");
    // file kunci rusak tidak ditimpa
    fs::write(dir.join(KEY_FILE), "rusak").unwrap();
    assert!(v.put(&entry(U, vec![])).is_err());
    assert_eq!(fs::read_to_string(dir.join(KEY_FILE)).unwrap(), "rusak");
    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn rejects_bad_uuid() {
    let dir = tmpdir("bad");
    let v = FileVault::new(&dir);
    assert!(v.put(&entry("../x", vec![])).is_err());
    assert!(v.get("a/b").is_err());
    assert!(v.delete("").is_err());
    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn restore_plan_drops_expired_and_keeps_remaining_lifetime() {
    let now = 10_000;
    let e = entry(
      U,
      vec![
        cookie("gone", Some(now - 5)),
        cookie("almost", Some(now + 30)),
        cookie("ok", Some(now + 3600)),
        cookie("long", Some(now + 2 * MAX_RESTORE_SECS)),
        cookie("session", None),
      ],
    );
    let plan = restore_plan(&e, now);
    assert_eq!(plan.expired, 2);
    let names: Vec<_> = plan.cookies.iter().map(|c| (c.name.as_str(), c.max_age_secs)).collect();
    assert_eq!(names, vec![("ok", Some(3600)), ("long", Some(MAX_RESTORE_SECS)), ("session", None)]);
  }

  #[test]
  fn expires_from_max_age() {
    assert_eq!(expires_at_from_max_age(Some(60), 100), Some(160));
    assert_eq!(expires_at_from_max_age(None, 100), None);
    assert_eq!(expires_at_from_max_age(Some(-5), 100), Some(100));
  }

  #[test]
  fn parse_entry_checks_owner() {
    let json = serde_json::to_string(&entry(U, vec![])).unwrap();
    assert!(parse_entry(&json, U, Some("muse")).is_ok());
    assert!(parse_entry(&json, U2, Some("muse")).is_err());
    assert!(parse_entry(&json, U, Some("cue")).is_err());
    assert!(parse_entry("{}", U, None).is_err());
  }
}
