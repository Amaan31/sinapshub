//! Agent runtime di perangkat ini: Alpine Linux lewat proot (tanpa root).
//! proot+loader dikirim sebagai jniLibs (libproot.so/libproot-loader.so) sehingga
//! masuk nativeLibraryDir yang boleh dieksekusi Android (W^X); rootfs Alpine
//! diunduh saat pertama dipakai dan diverifikasi SHA-256 terpin.
//! Lisensi proot GPL-2.0: source dan kewajiban lisensi dicatat di NOTICE.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

pub const ALPINE_VERSION: &str = "3.22.2";
pub const ALPINE_URL: &str =
  "https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/aarch64/alpine-minirootfs-3.22.2-aarch64.tar.gz";
pub const ALPINE_SHA256: &str = "6bf491907b705caa5fc65773fbbc1d0954530b6c455d4446f670a4c1fdcea489";
const OPENCODE_URL: &str =
  "https://github.com/anomalyco/opencode/releases/download/v1.19.6/opencode-linux-arm64-musl.tar.gz";

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
  pub stage: String,
  pub detail: String,
  pub percent: Option<u8>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
  pub ready: bool,
  pub agents: Vec<String>,
  pub proot_found: bool,
  pub progress: Option<InstallProgress>,
}

static PROGRESS: std::sync::Mutex<Option<InstallProgress>> = std::sync::Mutex::new(None);

pub fn set_progress(stage: &str, detail: &str, percent: Option<u8>) {
  if let Ok(mut g) = PROGRESS.lock() {
    *g = Some(InstallProgress { stage: stage.into(), detail: detail.into(), percent });
  }
}
fn current_progress() -> Option<InstallProgress> {
  PROGRESS.lock().ok().and_then(|g| g.clone())
}

fn rootfs(data_dir: &Path) -> PathBuf {
  data_dir.join("runtime/alpine")
}
fn agents_dir(data_dir: &Path) -> PathBuf {
  rootfs(data_dir).join("root/.sinaps-agents")
}

/// nativeLibraryDir dari /proc/self/maps (path libapp_lib.so yang sedang jalan).
fn native_lib_dir() -> Option<PathBuf> {
  let maps = std::fs::read_to_string("/proc/self/maps").ok()?;
  for line in maps.lines() {
    if let Some(idx) = line.find("/libapp_lib.so") {
      let start = line.rfind(' ').map(|i| i + 1).unwrap_or(0);
      let path = &line[start..idx];
      return Some(PathBuf::from(path));
    }
  }
  None
}

fn proot_paths() -> Option<(PathBuf, PathBuf)> {
  let dir = native_lib_dir()?;
  let proot = dir.join("libproot.so");
  let loader = dir.join("libproot-loader.so");
  if proot.exists() && loader.exists() {
    Some((proot, loader))
  } else {
    None
  }
}

pub fn status(data_dir: &Path) -> RuntimeStatus {
  let ready = rootfs(data_dir).join("etc/alpine-release").exists();
  let mut agents = Vec::new();
  if let Ok(rd) = std::fs::read_dir(agents_dir(data_dir)) {
    for e in rd.flatten() {
      if e.path().is_file() {
        if let Some(n) = e.file_name().to_str() {
          agents.push(n.to_string());
        }
      }
    }
  }
  agents.sort();
  RuntimeStatus { ready, agents, proot_found: proot_paths().is_some(), progress: current_progress() }
}

async fn download(url: &str) -> Result<Vec<u8>, String> {
  download_stage(url, "download-agent", "").await
}

async fn download_stage(url: &str, stage: &str, label: &str) -> Result<Vec<u8>, String> {
  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(600))
    .build()
    .map_err(|e| format!("RUNTIME_HTTP: {e}"))?;
  let mut resp = client.get(url).send().await.map_err(|e| format!("RUNTIME_DOWNLOAD: {e}"))?;
  if !resp.status().is_success() {
    return Err(format!("RUNTIME_DOWNLOAD: HTTP {}", resp.status()));
  }
  let total = resp.content_length();
  let mut buf: Vec<u8> = Vec::new();
  while let Some(chunk) = resp.chunk().await.map_err(|e| format!("RUNTIME_DOWNLOAD: {e}"))? {
    buf.extend_from_slice(&chunk);
    if let Some(t) = total.filter(|t| *t > 0) {
      let pct = ((buf.len() as u64 * 100) / t).min(100) as u8;
      set_progress(stage, &format!("{label} {} / {} MB", buf.len() / 1_048_576, t / 1_048_576), Some(pct));
    }
  }
  Ok(buf)
}

fn extract_tar_gz(bytes: &[u8], dest: &Path) -> Result<(), String> {
  std::fs::create_dir_all(dest).map_err(|e| format!("RUNTIME_EXTRACT: {e}"))?;
  let gz = flate2::read::GzDecoder::new(bytes);
  let mut archive = tar::Archive::new(gz);
  archive.set_preserve_permissions(true);
  archive.unpack(dest).map_err(|e| format!("RUNTIME_EXTRACT: {e}"))
}

/// Pastikan rootfs Alpine ada: unduh, verifikasi hash terpin, ekstrak.
pub async fn ensure_rootfs(data_dir: &Path, log: &mut Vec<String>) -> Result<(), String> {
  if rootfs(data_dir).join("etc/alpine-release").exists() {
    return Ok(());
  }
  log.push(format!("Mengunduh Alpine {ALPINE_VERSION} (sekitar 4 MB)…"));
  set_progress("download-alpine", "Alpine Linux", Some(0));
  let bytes = download_stage(ALPINE_URL, "download-alpine", "Alpine").await?;
  let hash = format!("{:x}", Sha256::digest(&bytes));
  if hash != ALPINE_SHA256 {
    return Err("RUNTIME_HASH: unduhan Alpine tidak cocok hash resmi, dibatalkan".into());
  }
  log.push("Hash cocok, mengekstrak lingkungan Linux…".into());
  set_progress("extract", "Lingkungan Linux", None);
  let dest = rootfs(data_dir);
  let tmp = data_dir.join("runtime/alpine.tmp");
  let _ = std::fs::remove_dir_all(&tmp);
  extract_tar_gz(&bytes, &tmp)?;
  let _ = std::fs::remove_dir_all(&dest);
  std::fs::rename(&tmp, &dest).map_err(|e| format!("RUNTIME_EXTRACT: {e}"))?;
  // DNS dari Android tidak ikut; pakai resolver publik di dalam rootfs.
  let _ = std::fs::write(dest.join("etc/resolv.conf"), "nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
  Ok(())
}

/// Jalankan satu perintah shell di dalam runtime, timeout keras, output dibatasi.
pub async fn run_shell(data_dir: &Path, command: &str, timeout_secs: u64) -> Result<String, String> {
  let (proot, loader) = proot_paths().ok_or(
    "RUNTIME_NO_PROOT: proot belum ada di APK ini (build tanpa jniLibs runtime)",
  )?;
  let root = rootfs(data_dir);
  let mut cmd = tokio::process::Command::new(&proot);
  cmd.args([
    "--link2symlink",
    "-0",
    "-r",
    &root.to_string_lossy(),
    "-b",
    "/dev",
    "-b",
    "/proc",
    "-b",
    "/sys",
    "-w",
    "/root",
    "/bin/sh",
    "-c",
    command,
  ])
  .env_clear()
  .env("PROOT_LOADER", &loader)
  .env("LD_LIBRARY_PATH", proot.parent().unwrap_or(Path::new("/")))
  .env("PROOT_TMP_DIR", root.join("tmp"))
  .env("HOME", "/root")
  .env("PATH", "/root/.sinaps-agents:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
  .env("TERM", "xterm-256color")
  .stdin(Stdio::null())
  .stdout(Stdio::piped())
  .stderr(Stdio::piped())
  .kill_on_drop(true);
  let out = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
    .await
    .map_err(|_| format!("RUNTIME_TIMEOUT: perintah melewati {timeout_secs} detik"))?
    .map_err(|e| format!("RUNTIME_EXEC: {e}"))?;
  let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
  let err = String::from_utf8_lossy(&out.stderr);
  if !err.trim().is_empty() {
    text.push_str(&err);
  }
  if text.len() > 64_000 {
    text.truncate(64_000);
    text.push_str("\n…(output dipotong)");
  }
  if !out.status.success() {
    return Err(format!("RUNTIME_EXIT {}: {}", out.status.code().unwrap_or(-1), text.trim()));
  }
  Ok(text)
}

fn safe_id(id: &str) -> Result<String, String> {
  let id = id.trim().to_ascii_lowercase();
  if id.is_empty() || id.len() > 40 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
    return Err("RUNTIME_ID: nama agent tidak valid".into());
  }
  Ok(id)
}

/// Pasang agent katalog (opencode) atau binary sendiri (npm:/pip:/apk:/URL https).
pub async fn install_agent(data_dir: &Path, id: &str, spec: &str) -> Result<String, String> {
  let result = install_agent_inner(data_dir, id, spec).await;
  match &result {
    Ok(_) => set_progress("done", id, Some(100)),
    Err(e) => set_progress("error", e, None),
  }
  result
}

async fn install_agent_inner(data_dir: &Path, id: &str, spec: &str) -> Result<String, String> {
  let id = safe_id(id)?;
  // Katalog: Claude Code dan Codex dipasang lewat npm di runtime.
  let spec_owned;
  let spec = if spec.is_empty() && id == "claude-code" {
    spec_owned = "npm:@anthropic-ai/claude-code".to_string();
    &spec_owned
  } else if spec.is_empty() && id == "codex" {
    spec_owned = "npm:@openai/codex".to_string();
    &spec_owned
  } else {
    spec
  };
  let mut log = Vec::new();
  ensure_rootfs(data_dir, &mut log).await?;
  std::fs::create_dir_all(agents_dir(data_dir)).map_err(|e| format!("RUNTIME_DIR: {e}"))?;
  if id == "opencode" && spec.is_empty() {
    log.push("Memasang dependensi dan OpenCode 1.19.6…".into());
    set_progress("deps", "libstdc++ ripgrep git", None);
    run_shell(data_dir, "apk add --no-cache libstdc++ libgcc ripgrep git curl tar >/dev/null && echo deps-ok", 300).await?;
    set_progress("download-agent", "OpenCode 1.19.6", Some(0));
    let bytes = download_stage(OPENCODE_URL, "download-agent", "OpenCode").await?;
    set_progress("extract", "OpenCode", None);
    let dest = rootfs(data_dir).join("root/.sinaps-agents/opencode-pkg");
    let _ = std::fs::remove_dir_all(&dest);
    extract_tar_gz(&bytes, &dest)?;
    set_progress("verify", "OpenCode --version", None);
    run_shell(
      data_dir,
      "f=$(find /root/.sinaps-agents/opencode-pkg -type f -name opencode | head -1); \
       test -n \"$f\" && cp \"$f\" /root/.sinaps-agents/opencode && chmod +x /root/.sinaps-agents/opencode && \
       /root/.sinaps-agents/opencode --version",
      120,
    )
    .await
    .map(|v| format!("{}\nOpenCode terpasang: {}", log.join("\n"), v.trim()))
  } else if let Some(pkg) = spec.strip_prefix("npm:") {
    set_progress("deps", "Node.js + npm", None);
    run_shell(data_dir, "apk add --no-cache nodejs npm >/dev/null && echo node-ok", 300).await?;
    set_progress("download-agent", pkg, None);
    let out = run_shell(data_dir, &format!("npm i -g --prefix /root/.sinaps-npm {pkg} && ln -sf /root/.sinaps-npm/bin/* /root/.sinaps-agents/ && echo npm-ok"), 600).await?;
    set_progress("verify", &id, None);
    // Penanda terpasang untuk katalog (bin npm bisa beda nama dari id).
    let _ = std::fs::write(agents_dir(data_dir).join(&id), b"npm\n");
    Ok(out)
  } else if let Some(pkg) = spec.strip_prefix("pip:") {
    set_progress("deps", "Python + pip", None);
    run_shell(data_dir, "apk add --no-cache python3 py3-pip >/dev/null && echo py-ok", 300).await?;
    set_progress("download-agent", pkg, None);
    let out = run_shell(data_dir, &format!("pip install --break-system-packages {pkg} && echo pip-ok"), 600).await?;
    set_progress("verify", &id, None);
    let _ = std::fs::write(agents_dir(data_dir).join(&id), b"pip\n");
    Ok(out)
  } else if let Some(pkg) = spec.strip_prefix("apk:") {
    set_progress("download-agent", pkg, None);
    let out = run_shell(data_dir, &format!("apk add --no-cache {pkg} && echo apk-ok"), 300).await?;
    set_progress("verify", &id, None);
    let _ = std::fs::write(agents_dir(data_dir).join(&id), b"apk\n");
    Ok(out)
  } else if spec.starts_with("https://") {
    set_progress("download-agent", &id, Some(0));
    let bytes = download_stage(spec, "download-agent", &id).await?;
    set_progress("verify", &id, None);
    let dest = agents_dir(data_dir).join(&id);
    std::fs::write(&dest, &bytes).map_err(|e| format!("RUNTIME_WRITE: {e}"))?;
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
    }
    Ok(format!("Binary {id} terpasang ({} byte).", bytes.len()))
  } else {
    Err("RUNTIME_SPEC: pakai npm:paket, pip:paket, apk:paket, atau URL https".into())
  }
}

/// Jalankan agent terpasang dengan satu prompt, timeout dan log jelas.
pub async fn run_agent(data_dir: &Path, id: &str, prompt: &str) -> Result<String, String> {
  let id = safe_id(id)?;
  let prompt = prompt.replace('\'', "'\\''");
  if id == "opencode" {
    run_shell(data_dir, &format!("opencode run '{prompt}'"), 180).await
  } else if id == "claude-code" {
    run_shell(data_dir, &format!("claude -p '{prompt}'"), 180).await
  } else {
    run_shell(data_dir, &format!("{id} '{prompt}'"), 180).await
  }
}
