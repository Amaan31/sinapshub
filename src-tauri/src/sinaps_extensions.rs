// Sinaps Hub: ekstensi Chrome untuk versi PC/Windows (WebView2). TIDAK untuk HP.
//
// Cara kerja: ekstensi Chrome yang sudah dibongkar (folder berisi manifest.json) disalin ke
// `<app_data>/chrome-extensions/<nama>/`. Bila fitur aktif, semua WebView akun dibuat dengan
// `browser_extensions_enabled(true)` + `extensions_path(folder itu)`.
//
// Status aktif dibaca SEKALI saat app mulai: WebView2 menolak membuat WebView baru dengan opsi
// environment yang berbeda untuk folder profil yang sama selama app berjalan. Jadi menyalakan /
// mematikan / menambah ekstensi berlaku setelah app dibuka ulang (UI memberi tahu ini).

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const DIR_NAME: &str = "chrome-extensions";
const ENABLED_MARKER: &str = ".sinaps-enabled";
const MAX_TOTAL_BYTES: u64 = 200 * 1024 * 1024;
const MAX_FILES: usize = 20_000;

struct ExtState {
  dir: PathBuf,
  enabled_at_start: bool,
}

static STATE: OnceLock<ExtState> = OnceLock::new();

/// Dipanggil sekali di setup() dengan app_data_dir.
pub fn init(app_data_dir: &Path) {
  let dir = app_data_dir.join(DIR_NAME);
  let enabled_at_start = cfg!(windows) && dir.join(ENABLED_MARKER).is_file();
  let _ = STATE.set(ExtState { dir, enabled_at_start });
}

/// Folder ekstensi bila fitur aktif untuk sesi app ini (Windows saja).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn active_extensions_dir() -> Option<PathBuf> {
  let st = STATE.get()?;
  if st.enabled_at_start && st.dir.is_dir() {
    Some(st.dir.clone())
  } else {
    None
  }
}

#[cfg(windows)]
pub fn apply_to_webview_builder(
  builder: tauri::webview::WebviewBuilder<tauri::Wry>,
) -> tauri::webview::WebviewBuilder<tauri::Wry> {
  match active_extensions_dir() {
    Some(dir) => builder.browser_extensions_enabled(true).extensions_path(dir),
    None => builder,
  }
}

#[cfg(windows)]
pub fn apply_to_window_builder<'a, M: tauri::Manager<tauri::Wry>>(
  builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, M>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, M> {
  match active_extensions_dir() {
    Some(dir) => builder.browser_extensions_enabled(true).extensions_path(dir),
    None => builder,
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
  pub folder: String,
  pub name: String,
  pub version: String,
  pub manifest_version: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsStatus {
  /// false di HP/macOS/Linux: fitur hanya untuk Windows (WebView2).
  pub supported: bool,
  pub enabled_now: bool,
  pub enabled_next_start: bool,
  pub restart_needed: bool,
  pub dir: String,
  pub extensions: Vec<ExtensionInfo>,
}

fn state() -> Result<&'static ExtState, String> {
  STATE.get().ok_or_else(|| "Extensions are not initialised".to_string())
}

fn ensure_supported() -> Result<(), String> {
  if cfg!(windows) {
    Ok(())
  } else {
    Err("Chrome extensions are only available in the Windows (PC) version".to_string())
  }
}

fn read_manifest(dir: &Path) -> Option<ExtensionInfo> {
  let raw = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
  let raw = raw.trim_start_matches('\u{feff}');
  let v: serde_json::Value = serde_json::from_str(raw).ok()?;
  let name = v.get("name")?.as_str()?.to_string();
  let version = v.get("version").and_then(|x| x.as_str()).unwrap_or("").to_string();
  let manifest_version = v.get("manifest_version").and_then(|x| x.as_u64()).unwrap_or(0);
  Some(ExtensionInfo {
    folder: dir.file_name()?.to_string_lossy().to_string(),
    name,
    version,
    manifest_version,
  })
}

pub fn status() -> Result<ExtensionsStatus, String> {
  let st = state()?;
  let enabled_next_start = st.dir.join(ENABLED_MARKER).is_file();
  let mut extensions = Vec::new();
  if let Ok(rd) = std::fs::read_dir(&st.dir) {
    for e in rd.flatten() {
      let p = e.path();
      if p.is_dir() {
        if let Some(info) = read_manifest(&p) {
          extensions.push(info);
        }
      }
    }
  }
  extensions.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
  let supported = cfg!(windows);
  Ok(ExtensionsStatus {
    supported,
    enabled_now: st.enabled_at_start,
    enabled_next_start,
    restart_needed: supported && (enabled_next_start != st.enabled_at_start),
    dir: st.dir.to_string_lossy().to_string(),
    extensions,
  })
}

pub fn set_enabled(enabled: bool) -> Result<ExtensionsStatus, String> {
  ensure_supported()?;
  let st = state()?;
  std::fs::create_dir_all(&st.dir).map_err(|e| format!("Cannot create extensions folder: {e}"))?;
  let marker = st.dir.join(ENABLED_MARKER);
  if enabled {
    std::fs::write(&marker, b"1").map_err(|e| e.to_string())?;
  } else if marker.exists() {
    std::fs::remove_file(&marker).map_err(|e| e.to_string())?;
  }
  status()
}

fn sanitize_folder_name(name: &str) -> String {
  let mut out: String = name
    .chars()
    .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
    .collect();
  out.truncate(60);
  let out = out.trim_matches('-').to_string();
  if out.is_empty() {
    "extension".to_string()
  } else {
    out
  }
}

fn copy_dir_limited(src: &Path, dst: &Path, total: &mut u64, files: &mut usize) -> Result<(), String> {
  std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
  for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
    let entry = entry.map_err(|e| e.to_string())?;
    let ft = entry.file_type().map_err(|e| e.to_string())?;
    // Symlink dilewati agar tidak menyalin file di luar folder ekstensi.
    if ft.is_symlink() {
      continue;
    }
    let target = dst.join(entry.file_name());
    if ft.is_dir() {
      copy_dir_limited(&entry.path(), &target, total, files)?;
    } else if ft.is_file() {
      *files += 1;
      *total += entry.metadata().map(|m| m.len()).unwrap_or(0);
      if *files > MAX_FILES || *total > MAX_TOTAL_BYTES {
        return Err("Extension folder is too large (max 200 MB / 20,000 files)".to_string());
      }
      std::fs::copy(entry.path(), &target).map_err(|e| e.to_string())?;
    }
  }
  Ok(())
}

/// Salin folder ekstensi yang sudah dibongkar (harus berisi manifest.json).
pub fn install_from_folder(src: &Path) -> Result<ExtensionsStatus, String> {
  ensure_supported()?;
  let st = state()?;
  let info = read_manifest(src)
    .ok_or_else(|| "This folder has no valid manifest.json (choose an unpacked Chrome extension)".to_string())?;
  let src_canon = std::fs::canonicalize(src).map_err(|e| e.to_string())?;
  std::fs::create_dir_all(&st.dir).map_err(|e| e.to_string())?;
  if let Ok(dir_canon) = std::fs::canonicalize(&st.dir) {
    if src_canon.starts_with(&dir_canon) {
      return Err("This extension is already in the extensions folder".to_string());
    }
  }
  let base = sanitize_folder_name(&info.name);
  let mut target = st.dir.join(&base);
  let mut n = 2;
  while target.exists() {
    target = st.dir.join(format!("{base}-{n}"));
    n += 1;
  }
  let (mut total, mut files) = (0u64, 0usize);
  if let Err(e) = copy_dir_limited(&src_canon, &target, &mut total, &mut files) {
    let _ = std::fs::remove_dir_all(&target);
    return Err(e);
  }
  status()
}

pub fn remove(folder: &str) -> Result<ExtensionsStatus, String> {
  ensure_supported()?;
  let st = state()?;
  if folder.is_empty() || folder.contains(['/', '\\']) || folder.starts_with('.') || folder.contains("..") {
    return Err("Invalid extension folder".to_string());
  }
  let target = st.dir.join(folder);
  if !target.is_dir() {
    return Err("Extension not found".to_string());
  }
  std::fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
  status()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn folder_names_are_safe() {
    assert_eq!(sanitize_folder_name("uBlock Origin"), "uBlock-Origin");
    assert_eq!(sanitize_folder_name("../../x"), "x");
    assert_eq!(sanitize_folder_name("日本"), "extension");
  }

  #[test]
  fn reads_manifest() {
    let dir = std::env::temp_dir().join(format!("sinaps-ext-test-{}", std::process::id()));
    let ext = dir.join("demo");
    std::fs::create_dir_all(&ext).unwrap();
    std::fs::write(ext.join("manifest.json"), r#"{"name":"Demo","version":"1.2","manifest_version":3}"#).unwrap();
    let info = read_manifest(&ext).unwrap();
    assert_eq!(info.name, "Demo");
    assert_eq!(info.manifest_version, 3);
    let _ = std::fs::remove_dir_all(&dir);
  }
}
