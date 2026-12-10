// Sinaps Hub: deteksi emulator / mesin cloud.
//
// Alasan: mesin tes InstaBox dikunci 24 jam karena "Ambil proxy gratis" menyentuh IP
// proxy publik yang ada di daftar hitam abuse. Di emulator atau mesin cloud, fitur proxy
// publik (ambil + tes + isi ulang otomatis) diblokir di sisi Rust agar semua jalur
// (UI, auto-heal berkala) ikut tertahan. Deteksi bersifat heuristik: tidak ada sinyal
// yang 100% pasti, jadi kita hanya memakai penanda yang jelas.

use serde::Serialize;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SinapsEnvironment {
  /// true bila app tampak berjalan di emulator / VM cloud.
  pub restricted: bool,
  /// Penanda yang ditemukan, mis. "ro.kernel.qemu=1" atau "env:CODESPACES".
  pub reasons: Vec<String>,
}

static CACHE: OnceLock<SinapsEnvironment> = OnceLock::new();

pub fn environment() -> SinapsEnvironment {
  CACHE.get_or_init(detect).clone()
}

pub const BLOCKED_MESSAGE: &str = "Proxy gratis/publik diblokir: app terdeteksi berjalan di emulator atau mesin cloud. \
Beberapa IP proxy publik ada di daftar hitam abuse dan bisa membuat mesin/jaringan cloud dikunci. \
Pakai proxy milikmu sendiri, atau jalankan dari HP/PC asli.";

/// Err(pesan) bila fitur proxy publik harus diblokir.
pub fn ensure_public_proxy_allowed() -> Result<(), String> {
  let env = environment();
  if env.restricted {
    Err(format!("{BLOCKED_MESSAGE} ({})", env.reasons.join(", ")))
  } else {
    Ok(())
  }
}

const CLOUD_ENV_VARS: &[&str] = &[
  "CODESPACES",
  "GITHUB_ACTIONS",
  "GITPOD_WORKSPACE_ID",
  "KAGGLE_KERNEL_RUN_TYPE",
  "COLAB_GPU",
  "COLAB_RELEASE_TAG",
  "CLOUD_SHELL",
  "AWS_EXECUTION_ENV",
  "ECS_CONTAINER_METADATA_URI",
  "K_SERVICE",
  "E2B_SANDBOX",
  "DAYTONA_WS_ID",
  "INSTABOX_MACHINE_ID",
];

fn detect() -> SinapsEnvironment {
  let mut reasons = Vec::new();
  for key in CLOUD_ENV_VARS {
    if std::env::var_os(key).is_some_and(|v| !v.is_empty()) {
      reasons.push(format!("env:{key}"));
    }
  }
  detect_platform(&mut reasons);
  SinapsEnvironment { restricted: !reasons.is_empty(), reasons }
}

#[cfg(target_os = "android")]
fn detect_platform(reasons: &mut Vec<String>) {
  fn getprop(name: &str) -> String {
    std::process::Command::new("getprop")
      .arg(name)
      .output()
      .ok()
      .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
      .unwrap_or_default()
  }
  if getprop("ro.kernel.qemu") == "1" || getprop("ro.boot.qemu") == "1" {
    reasons.push("ro.kernel.qemu=1".to_string());
  }
  let hardware = getprop("ro.hardware").to_ascii_lowercase();
  if hardware.contains("ranchu") || hardware.contains("goldfish") || hardware.contains("vbox") {
    reasons.push(format!("ro.hardware={hardware}"));
  }
  let fingerprint = getprop("ro.build.fingerprint").to_ascii_lowercase();
  if fingerprint.starts_with("generic")
    || fingerprint.contains("sdk_gphone")
    || fingerprint.contains("emulator")
    || fingerprint.contains("/sdk_")
  {
    reasons.push("fingerprint:emulator".to_string());
  }
  let product = getprop("ro.product.model").to_ascii_lowercase();
  if product.contains("sdk_gphone") || product.contains("android sdk built for") || product.contains("emulator") {
    reasons.push(format!("model={product}"));
  }
  for path in ["/dev/qemu_pipe", "/dev/goldfish_pipe", "/dev/socket/qemud"] {
    if std::path::Path::new(path).exists() {
      reasons.push(path.to_string());
      break;
    }
  }
}

#[cfg(all(target_os = "linux", not(target_os = "android")))]
fn detect_platform(reasons: &mut Vec<String>) {
  let read = |p: &str| std::fs::read_to_string(p).unwrap_or_default().trim().to_ascii_lowercase();
  let vendor = read("/sys/class/dmi/id/sys_vendor");
  let product = read("/sys/class/dmi/id/product_name");
  let board = read("/sys/class/dmi/id/board_vendor");
  let joined = format!("{vendor} {product} {board}");
  const CLOUD_MARKERS: &[&str] = &[
    "google compute engine",
    "amazon ec2",
    "digitalocean",
    "hetzner",
    "alibaba cloud",
    "openstack",
    "linode",
    "vultr",
    "oracle cloud",
    "scaleway",
    "firecracker",
    "cloud hypervisor",
    "cloud-hypervisor",
  ];
  for m in CLOUD_MARKERS {
    if joined.contains(m) {
      reasons.push(format!("dmi:{m}"));
      break;
    }
  }
  if std::path::Path::new("/.dockerenv").exists() {
    reasons.push("/.dockerenv".to_string());
  }
}

#[cfg(target_os = "windows")]
fn detect_platform(reasons: &mut Vec<String>) {
  // Windows: hanya penanda env (Azure/GitHub runner). Model PC tidak dibaca agar laptop biasa
  // tidak salah terblokir.
  if std::env::var_os("AGENT_CLOUDID").is_some() || std::env::var_os("RUNNER_ENVIRONMENT").is_some() {
    reasons.push("env:ci-runner".to_string());
  }
}

#[cfg(not(any(target_os = "android", target_os = "linux", target_os = "windows")))]
fn detect_platform(_reasons: &mut Vec<String>) {}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn blocked_message_mentions_reason() {
    let env = SinapsEnvironment { restricted: true, reasons: vec!["env:X".into()] };
    assert!(env.restricted);
    assert!(BLOCKED_MESSAGE.contains("emulator"));
  }
}
