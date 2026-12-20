// Sinaps Hub: alat tambahan untuk tab Hub (Perangkat & monitor sumber daya).
// - sinaps_http_request: panggilan HTTPS ke daftar host yang diizinkan saja (API mesin cloud
//   milik pengguna sendiri: InstaBox, Freestyle, E2B, Daytona, GitHub Codespaces, Kaggle,
//   server memori pengguna lewat suffix workers.dev/supabase.co, API gambar OpenAI/xAI untuk avatar AI). Key dikirim dari brankas terenkripsi di HP, tidak disimpan di sini.
// - sinaps_resource_usage: RAM/CPU proses app (Linux/Android lewat /proc). Per akun tidak bisa
//   diukur terpisah karena semua WebView berbagi proses renderer; UI menampilkan total app +
//   akun mana yang sedang hangat.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

const ALLOWED_HOSTS: &[&str] = &[
  "api.instabox.sh",
  "api.freestyle.sh",
  "api.e2b.dev",
  "api.e2b.app",
  "app.daytona.io",
  "api.github.com",
  "www.kaggle.com",
  // Avatar bikinan AI (key API gambar milik pengguna sendiri)
  "api.openai.com",
  "api.x.ai",
  // Gelombang M: Ruang Sinaps lewat Telegram (Bot API resmi; token bot milik pengguna, ada di path URL)
  "api.telegram.org",
];

/// Server Kantor milik pengguna sendiri (Supabase + Worker cermin di akun Cloudflare terpisah).
/// Hanya subdomain: "supabase.co" / "workers.dev" polos tidak diizinkan.
const ALLOWED_HOST_SUFFIXES: &[&str] = &[".supabase.co", ".workers.dev"];

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SinapsHttpRequest {
  pub method: String,
  pub url: String,
  #[serde(default)]
  pub headers: HashMap<String, String>,
  #[serde(default)]
  pub body: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SinapsHttpResponse {
  pub status: u16,
  pub body: String,
}

pub fn host_allowed(url: &str) -> bool {
  let Ok(parsed) = url::Url::parse(url) else {
    return false;
  };
  if parsed.scheme() != "https" {
    return false;
  }
  match parsed.host_str() {
    Some(h) => {
      let h = h.to_ascii_lowercase();
      ALLOWED_HOSTS.iter().any(|a| a.eq_ignore_ascii_case(&h))
        || ALLOWED_HOST_SUFFIXES
          .iter()
          .any(|s| h.len() > s.len() && h.ends_with(s))
    }
    None => false,
  }
}

/// Cek perangkat sendiri di jaringan Tailscale (Mi 9 SE, laptop): hanya GET, http/https,
/// ke alamat Tailscale 100.64.0.0/10 atau nama *.ts.net.
pub fn tailnet_get_allowed(url: &str, method: &str) -> bool {
  if !method.eq_ignore_ascii_case("GET") {
    return false;
  }
  let Ok(parsed) = url::Url::parse(url) else {
    return false;
  };
  if parsed.scheme() != "https" && parsed.scheme() != "http" {
    return false;
  }
  match parsed.host() {
    Some(url::Host::Ipv4(ip)) => {
      let o = ip.octets();
      o[0] == 100 && (64..=127).contains(&o[1])
    }
    Some(url::Host::Domain(d)) => d.to_ascii_lowercase().ends_with(".ts.net"),
    _ => false,
  }
}

pub async fn http_request(req: SinapsHttpRequest) -> Result<SinapsHttpResponse, String> {
  if !host_allowed(&req.url) && !tailnet_get_allowed(&req.url, &req.method) {
    return Err("Host not allowed".to_string());
  }
  let method = match req.method.to_ascii_uppercase().as_str() {
    "GET" => reqwest::Method::GET,
    "POST" => reqwest::Method::POST,
    "PUT" => reqwest::Method::PUT,
    "PATCH" => reqwest::Method::PATCH,
    "DELETE" => reqwest::Method::DELETE,
    _ => return Err("Method not allowed".to_string()),
  };
  let client = crate::platform::new_reqwest_client_builder()
    .connect_timeout(Duration::from_secs(10))
    .timeout(Duration::from_secs(30))
    // Jangan ikuti pengalihan: tujuan hanya boleh host di allowlist, dan key tidak boleh ikut ke host lain.
    .redirect(reqwest::redirect::Policy::none())
    .build()
    .map_err(|e| format!("HTTP client error: {e}"))?;
  let mut builder = client.request(method, &req.url);
  for (k, v) in req.headers.iter() {
    if k.len() > 64 || v.len() > 4096 || v.chars().any(|c| c == '\r' || c == '\n') {
      return Err("Invalid header".to_string());
    }
    builder = builder.header(k.as_str(), v.as_str());
  }
  if let Some(body) = req.body {
    if body.len() > MAX_BODY_BYTES {
      return Err("Body too large".to_string());
    }
    builder = builder.body(body);
  }
  // without_url(): galat reqwest menyertakan URL; untuk Telegram token bot ada di path URL, jadi URL dibuang.
  let resp = builder
    .send()
    .await
    .map_err(|e| format!("Request failed: {}", e.without_url()))?;
  let status = resp.status().as_u16();
  let bytes = resp
    .bytes()
    .await
    .map_err(|e| format!("Read failed: {}", e.without_url()))?;
  let slice = if bytes.len() > MAX_BODY_BYTES { &bytes[..MAX_BODY_BYTES] } else { &bytes[..] };
  Ok(SinapsHttpResponse { status, body: String::from_utf8_lossy(slice).to_string() })
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SinapsResourceUsage {
  pub supported: bool,
  pub app_rss_kb: Option<u64>,
  pub device_total_kb: Option<u64>,
  pub device_available_kb: Option<u64>,
  pub app_cpu_percent: Option<f64>,
  pub cpu_count: Option<usize>,
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn read_kb_field(text: &str, key: &str) -> Option<u64> {
  text.lines().find(|l| l.starts_with(key)).and_then(|l| {
    l.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok())
  })
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn proc_cpu_ticks() -> Option<u64> {
  let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
  // Nama proses bisa berisi spasi; ambil setelah ')' terakhir.
  let rest = &stat[stat.rfind(')')? + 2..];
  let fields: Vec<&str> = rest.split_whitespace().collect();
  // Setelah ')': state=0, ... utime=11, stime=12
  let utime = fields.get(11)?.parse::<u64>().ok()?;
  let stime = fields.get(12)?.parse::<u64>().ok()?;
  Some(utime + stime)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub async fn resource_usage() -> SinapsResourceUsage {
  let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
  let meminfo = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
  let cpu_count = std::thread::available_parallelism().ok().map(|n| n.get());
  // CPU: selisih tick proses selama 500 ms (100 tick/detik pada Linux/Android).
  let t0 = proc_cpu_ticks();
  tokio::time::sleep(Duration::from_millis(500)).await;
  let t1 = proc_cpu_ticks();
  let app_cpu_percent = match (t0, t1) {
    (Some(a), Some(b)) if b >= a => Some(((b - a) as f64 / 100.0) / 0.5 * 100.0),
    _ => None,
  };
  SinapsResourceUsage {
    supported: true,
    app_rss_kb: read_kb_field(&status, "VmRSS:"),
    device_total_kb: read_kb_field(&meminfo, "MemTotal:"),
    device_available_kb: read_kb_field(&meminfo, "MemAvailable:"),
    app_cpu_percent,
    cpu_count,
  }
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub async fn resource_usage() -> SinapsResourceUsage {
  SinapsResourceUsage {
    supported: false,
    cpu_count: std::thread::available_parallelism().ok().map(|n| n.get()),
    ..Default::default()
  }
}

#[cfg(test)]
mod tests {
  use super::{host_allowed, tailnet_get_allowed};

  #[test]
  fn tailnet_only_get() {
    assert!(tailnet_get_allowed("http://100.101.2.3:8080/", "GET"));
    assert!(tailnet_get_allowed("https://server.tail1234.ts.net/", "get"));
    assert!(!tailnet_get_allowed("http://100.101.2.3:8080/", "POST"));
    assert!(!tailnet_get_allowed("http://100.200.2.3/", "GET"));
    assert!(!tailnet_get_allowed("http://192.168.1.2/", "GET"));
  }

  #[test]
  fn only_https_allowlisted_hosts() {
    assert!(host_allowed("https://api.instabox.sh/v1/machines"));
    assert!(host_allowed("https://www.kaggle.com/api/v1/kernels/list"));
    assert!(!host_allowed("http://api.instabox.sh/v1/machines"));
    assert!(!host_allowed("https://evil.example.com/"));
    assert!(!host_allowed("https://api.instabox.sh.evil.com/"));
    assert!(!host_allowed("not a url"));
  }

  #[test]
  fn telegram_bot_api_only() {
    assert!(host_allowed("https://api.telegram.org/bot123/getMe"));
    assert!(!host_allowed("http://api.telegram.org/bot123/getMe"));
    assert!(!host_allowed("https://telegram.org/"));
    assert!(!host_allowed("https://api.telegram.org.evil.com/"));
  }

  #[test]
  fn office_server_suffixes() {
    assert!(host_allowed("https://abcd.supabase.co/rest/v1/rpc/kantor_ping"));
    assert!(host_allowed("https://sinaps-kantor-mirror.akun.workers.dev/health"));
    assert!(!host_allowed("http://abcd.supabase.co/"));
    assert!(!host_allowed("https://supabase.co/"));
    assert!(!host_allowed("https://.workers.dev/"));
    assert!(!host_allowed("https://evilsupabase.co/"));
    assert!(!host_allowed("https://abcd.supabase.co.evil.com/"));
  }
}
