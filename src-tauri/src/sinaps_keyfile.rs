//! Sinaps Hub: membuat/membaca file kunci lokal (`.sinaps-secrets.key`, kunci cookie vault desktop)
//! tanpa hard link.
//!
//! Android (SELinux `untrusted_app`) menolak `link()` di folder data app, jadi cara lama
//! "tulis file sementara lalu hard_link" gagal dengan "Permission denied (os error 13)" dan
//! Kendalikan tidak pernah mendapat kunci adb. Di sini file tujuan dibuat langsung dengan
//! `create_new` (tidak pernah menimpa file yang sudah ada). Pembuatan dan pembacaan dijaga
//! mutex proses + kunci file (`<nama>.lock`, flock/LockFileEx) supaya thread maupun proses lain
//! tidak pernah melihat file yang masih kosong.
//!
//! Karena penulis memegang kunci sampai isi tertulis dan di-sync, file kosong yang terlihat di
//! bawah kunci hanya bisa sisa pembuatan yang terputus (app mati di tengah). Kunci itu belum
//! pernah dipakai mengenkripsi apa pun, jadi aman dihapus lalu dibuat ulang. File berisi tetapi
//! rusak tidak pernah ditimpa.
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;

static LOCK: Mutex<()> = Mutex::new(());

enum Seen<T> {
  Missing,
  Empty,
  Valid(T),
  Invalid,
}

fn look<T>(path: &Path, parse: &dyn Fn(&str) -> Option<T>, label: &str) -> Result<Seen<T>, String> {
  match fs::read_to_string(path) {
    Ok(s) if s.trim().is_empty() => Ok(Seen::Empty),
    Ok(s) => Ok(parse(s.trim()).map(Seen::Valid).unwrap_or(Seen::Invalid)),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Seen::Missing),
    Err(e) => Err(format!("{label} key read: {e}")),
  }
}

fn private_open(path: &Path, create_new: bool) -> std::io::Result<fs::File> {
  let mut opts = fs::OpenOptions::new();
  if create_new {
    opts.write(true).create_new(true);
  } else {
    opts.read(true).write(true).create(true).truncate(false);
  }
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.mode(0o600);
  }
  opts.open(path)
}

/// Kunci antarproses. None bila sistem berkas tidak mendukung penguncian (tetap ada mutex proses).
fn file_lock(path: &Path, exclusive: bool, label: &str) -> Result<Option<fs::File>, String> {
  if exclusive {
    if let Some(parent) = path.parent() {
      fs::create_dir_all(parent).map_err(|e| format!("{label} key dir: {e}"))?;
    }
  }
  let lock_path = path.with_extension("lock");
  let f = match private_open(&lock_path, false) {
    Ok(f) => f,
    // Pembaca di folder yang belum ada: belum ada kunci yang perlu dibaca.
    Err(e) if !exclusive && e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(e) => return Err(format!("{label} key lock: {e}")),
  };
  let r = if exclusive { f.lock() } else { f.lock_shared() };
  match r {
    Ok(()) => Ok(Some(f)),
    Err(e) if e.kind() == std::io::ErrorKind::Unsupported => Ok(None),
    Err(e) => Err(format!("{label} key lock: {e}")),
  }
}

/// Baca kunci; None bila file tidak ada, kosong, rusak, atau tidak bisa dibaca.
pub fn read<T>(path: &Path, parse: impl Fn(&str) -> Option<T>) -> Option<T> {
  let _g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
  let _f = file_lock(path, false, "").ok()?;
  match look(path, &parse, "") {
    Ok(Seen::Valid(v)) => Some(v),
    _ => None,
  }
}

/// Baca kunci yang ada atau buat baru. `generate` mengembalikan (nilai, teks yang ditulis).
/// Pesan galat dibedakan per langkah: dir / lock / read / create / write / invalid.
pub fn load_or_create<T>(
  path: &Path,
  label: &str,
  parse: impl Fn(&str) -> Option<T>,
  generate: impl FnOnce() -> (T, String),
) -> Result<T, String> {
  let _g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
  let _f = file_lock(path, true, label)?;
  match look(path, &parse, label)? {
    Seen::Valid(v) => return Ok(v),
    Seen::Invalid => return Err(format!("{label} key file is invalid; not overwriting it")),
    Seen::Empty => {
      fs::remove_file(path).map_err(|e| format!("{label} key create: remove empty file: {e}"))?;
    }
    Seen::Missing => {}
  }
  let mut file = private_open(path, true).map_err(|e| format!("{label} key create: {e}"))?;
  let (value, text) = generate();
  if let Err(e) = file.write_all(text.as_bytes()).and_then(|_| file.sync_all()) {
    drop(file);
    let _ = fs::remove_file(path);
    return Err(format!("{label} key write: {e}"));
  }
  drop(file);
  // Best effort: entri direktori ikut tersimpan bila listrik mati.
  #[cfg(unix)]
  if let Some(parent) = path.parent() {
    if let Ok(d) = fs::File::open(parent) {
      let _ = d.sync_all();
    }
  }
  Ok(value)
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicU64, Ordering};
  use std::sync::Arc;

  static N: AtomicU64 = AtomicU64::new(0);

  fn tmpdir() -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!(
      "sinaps-keyfile-{}-{}",
      std::process::id(),
      N.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
  }

  fn parse(s: &str) -> Option<String> {
    (s.len() == 8 && s.chars().all(|c| c.is_ascii_hexdigit())).then(|| s.to_string())
  }

  fn gen() -> (String, String) {
    let v = format!("{:08x}", N.fetch_add(1, Ordering::SeqCst) as u32 ^ std::process::id().wrapping_mul(2654435761));
    (v.clone(), v)
  }

  #[test]
  fn creates_new_key_with_private_mode() {
    let d = tmpdir();
    let p = d.join("sub").join(".k");
    let v = load_or_create(&p, "secret", parse, gen).unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), v);
    assert_eq!(read(&p, parse), Some(v));
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // Hanya file kunci + file .lock; tidak ada file sementara.
    let mut names: Vec<String> =
      fs::read_dir(p.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    assert_eq!(names, vec![".k".to_string(), ".k.lock".to_string()]);
  }

  #[test]
  fn existing_key_is_read_not_overwritten() {
    let d = tmpdir();
    let p = d.join(".k");
    fs::write(&p, "abcdef01\n").unwrap();
    let v = load_or_create(&p, "secret", parse, gen).unwrap();
    assert_eq!(v, "abcdef01");
    assert_eq!(fs::read_to_string(&p).unwrap(), "abcdef01\n");
  }

  #[test]
  fn invalid_key_is_not_overwritten() {
    let d = tmpdir();
    let p = d.join(".k");
    fs::write(&p, "rusak!").unwrap();
    let e = load_or_create(&p, "secret", parse, gen).unwrap_err();
    assert_eq!(e, "secret key file is invalid; not overwriting it");
    assert_eq!(fs::read_to_string(&p).unwrap(), "rusak!");
  }

  #[test]
  fn leftover_empty_file_is_replaced() {
    let d = tmpdir();
    let p = d.join(".k");
    fs::write(&p, "").unwrap();
    let v = load_or_create(&p, "secret", parse, gen).unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), v);
  }

  #[test]
  fn parallel_threads_get_same_key() {
    for _ in 0..20 {
      let d = tmpdir();
      let p = Arc::new(d.join(".k"));
      let hs: Vec<_> = (0..8)
        .map(|i| {
          let p = p.clone();
          std::thread::spawn(move || {
            if i % 2 == 0 {
              load_or_create(&p, "secret", parse, gen).unwrap()
            } else {
              // Pembaca boleh belum melihat kunci, tapi tidak boleh melihat kunci lain.
              loop {
                if let Some(v) = read(&p, parse) {
                  break v;
                }
                std::thread::yield_now();
              }
            }
          })
        })
        .collect();
      let got: Vec<String> = hs.into_iter().map(|h| h.join().unwrap()).collect();
      assert!(got.iter().all(|v| v == &got[0]), "{got:?}");
      assert_eq!(fs::read_to_string(&*p).unwrap(), got[0]);
    }
  }

  /// Beberapa proses sekaligus (meniru dua instance app di desktop): semua harus dapat kunci sama.
  #[test]
  fn parallel_processes_get_same_key() {
    if let Ok(p) = std::env::var("SINAPS_KEYFILE_CHILD") {
      let v = load_or_create(Path::new(&p), "secret", parse, gen).unwrap();
      println!("\nKEY={v}");
      return;
    }
    let exe = std::env::current_exe().unwrap();
    for _ in 0..5 {
      let p = tmpdir().join(".k");
      let kids: Vec<_> = (0..6)
        .map(|_| {
          std::process::Command::new(&exe)
            .args(["--exact", "sinaps_keyfile::tests::parallel_processes_get_same_key", "--nocapture", "--test-threads=1"])
            .env("SINAPS_KEYFILE_CHILD", &p)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap()
        })
        .collect();
      let keys: Vec<String> = kids
        .into_iter()
        .map(|k| {
          let out = String::from_utf8(k.wait_with_output().unwrap().stdout).unwrap();
          out.split("KEY=").nth(1).map(|r| r.chars().take(8).collect::<String>()).expect("child printed no key")
        })
        .collect();
      assert!(keys.iter().all(|k| k == &keys[0]), "{keys:?}");
      assert_eq!(fs::read_to_string(&p).unwrap(), keys[0]);
    }
  }

  #[cfg(unix)]
  #[test]
  fn create_error_is_labelled() {
    use std::os::unix::fs::PermissionsExt;
    let d = tmpdir();
    let ro = d.join("ro");
    fs::create_dir_all(&ro).unwrap();
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o500)).unwrap();
    let r = load_or_create(&ro.join(".k"), "secret", parse, gen);
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o700)).unwrap();
    // root mengabaikan izin folder; hanya cek label bila memang gagal.
    if let Err(e) = r {
      assert!(e.starts_with("secret key lock: ") || e.starts_with("secret key create: "), "{e}");
    }
  }
}
