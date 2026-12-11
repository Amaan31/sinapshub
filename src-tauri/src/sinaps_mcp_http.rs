//! Sinaps Hub Gelombang H: helper HTTP kecil untuk server MCP lokal (lintas platform, tanpa tauri).
//!
//! Dipakai server MCP desktop lama (`mcp_bridge`) dan server MCP mesin (`sinaps_mcp_machines`)
//! yang juga jalan di Android. Satu request per koneksi (`Connection: close`), body maks 2 MB.
use rand::rngs::OsRng;
use rand::RngCore;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_BODY: usize = 2 * 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);

pub async fn write_http_response<S: AsyncWrite + Unpin>(stream: &mut S, status: &str, body: &str) -> Result<(), std::io::Error> {
  write_http_response_with(stream, status, &[], body).await
}

/// Seperti `write_http_response` dengan header tambahan (mis. `Mcp-Session-Id`). Body kosong pada
/// 202/204 dikirim tanpa Content-Type.
pub async fn write_http_response_with<S: AsyncWrite + Unpin>(
  stream: &mut S,
  status: &str,
  extra_headers: &[(String, String)],
  body: &str,
) -> Result<(), std::io::Error> {
  let bytes = body.as_bytes();
  let mut header = format!("HTTP/1.1 {status}\r\n");
  if !bytes.is_empty() {
    header.push_str("Content-Type: application/json; charset=utf-8\r\n");
  }
  for (k, v) in extra_headers {
    // Header dari kode sendiri; tetap buang CR/LF supaya tidak bisa menyisipkan header.
    let clean = |s: &str| s.replace(['\r', '\n'], "");
    header.push_str(&format!("{}: {}\r\n", clean(k), clean(v)));
  }
  header.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()));
  stream.write_all(header.as_bytes()).await?;
  stream.write_all(bytes).await?;
  stream.flush().await
}

async fn read_more<S: AsyncRead + Unpin>(stream: &mut S, tmp: &mut [u8], what: &str) -> Result<usize, String> {
  tokio::time::timeout(READ_TIMEOUT, stream.read(tmp))
    .await
    .map_err(|_| format!("读取 HTTP {what}超时"))?
    .map_err(|e| e.to_string())
}

/// Baca satu request HTTP/1.1: (baris request, header huruf kecil, body). Mendukung chunked.
pub async fn read_http_request<S: AsyncRead + Unpin>(stream: &mut S) -> Result<(String, HashMap<String, String>, Vec<u8>), String> {
  let mut buf = Vec::with_capacity(4096);
  let mut tmp = [0u8; 2048];
  let header_end = loop {
    if buf.len() > 262_144 {
      return Err("HTTP 请求头过大".to_string());
    }
    let n = read_more(stream, &mut tmp, "请求").await?;
    if n == 0 {
      return Err("连接已关闭".to_string());
    }
    buf.extend_from_slice(&tmp[..n]);
    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
      break pos;
    }
  };

  let head_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
  let mut lines = head_str.lines();
  let req_line = lines.next().unwrap_or("").to_string();
  let mut headers = HashMap::new();
  for line in lines {
    if let Some((k, v)) = line.split_once(':') {
      headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
    }
  }
  let is_chunked = headers
    .get("transfer-encoding")
    .map(|v| v.split(',').any(|part| part.trim().eq_ignore_ascii_case("chunked")))
    .unwrap_or(false);

  if is_chunked {
    let mut raw = buf[header_end + 4..].to_vec();
    let mut decoded = Vec::new();
    let mut pos = 0usize;
    loop {
      while raw[pos..].windows(2).position(|w| w == b"\r\n").is_none() {
        if raw.len() > MAX_BODY + 65_536 {
          return Err("请求体过大".to_string());
        }
        let n = read_more(stream, &mut tmp, "请求体").await?;
        if n == 0 {
          return Err("分块请求体未完整结束".to_string());
        }
        raw.extend_from_slice(&tmp[..n]);
      }
      let line_rel = raw[pos..].windows(2).position(|w| w == b"\r\n").unwrap_or(0);
      let size_line = String::from_utf8_lossy(&raw[pos..pos + line_rel]);
      let size_hex = size_line.split(';').next().unwrap_or("").trim();
      let chunk_len = usize::from_str_radix(size_hex, 16).map_err(|_| "无效的 chunked 长度".to_string())?;
      pos += line_rel + 2;
      if chunk_len == 0 {
        break;
      }
      if decoded.len().saturating_add(chunk_len) > MAX_BODY {
        return Err("请求体过大".to_string());
      }
      while raw.len() < pos + chunk_len + 2 {
        let n = read_more(stream, &mut tmp, "请求体").await?;
        if n == 0 {
          return Err("分块请求体被提前关闭".to_string());
        }
        raw.extend_from_slice(&tmp[..n]);
      }
      decoded.extend_from_slice(&raw[pos..pos + chunk_len]);
      pos += chunk_len + 2;
    }
    return Ok((req_line, headers, decoded));
  }

  let content_len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
  if content_len > MAX_BODY {
    return Err("请求体过大".to_string());
  }
  let mut body = buf[header_end + 4..].to_vec();
  while body.len() < content_len {
    let n = read_more(stream, &mut tmp, "请求体").await?;
    if n == 0 {
      // Body terpotong: jangan diproses seolah lengkap.
      return Err("请求体不完整".to_string());
    }
    body.extend_from_slice(&tmp[..n]);
  }
  body.truncate(content_len);
  Ok((req_line, headers, body))
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
  let ab = a.as_bytes();
  let bb = b.as_bytes();
  if ab.len() != bb.len() {
    return false;
  }
  let mut diff = 0u8;
  for i in 0..ab.len() {
    diff |= ab[i] ^ bb[i];
  }
  diff == 0
}

/// Token acak 48 karakter hex (192 bit).
pub fn generate_token() -> String {
  let mut bytes = [0u8; 24];
  OsRng.fill_bytes(&mut bytes);
  bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn generate_pin6() -> String {
  let mut buf = [0u8; 4];
  OsRng.fill_bytes(&mut buf);
  format!("{:06}", 100_000 + (u32::from_le_bytes(buf) % 900_000))
}

/// `Host` harus loopback (cegah DNS rebinding).
pub fn is_loopback_host(host: &str) -> bool {
  let host = host.trim();
  let name = if host.starts_with('[') {
    host.split_once(']').map(|(h, _)| format!("{h}]")).unwrap_or_default()
  } else {
    host.rsplit_once(':').map(|(h, _)| h.to_string()).unwrap_or_else(|| host.to_string())
  };
  matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

/// `Origin` hanya boleh kosong atau halaman loopback (spesifikasi MCP: server WAJIB memvalidasi Origin).
pub fn origin_allowed(origin: Option<&str>) -> bool {
  let Some(o) = origin else { return true };
  let o = o.trim();
  let rest = o.strip_prefix("http://").or_else(|| o.strip_prefix("https://"));
  match rest {
    Some(r) if !r.contains('/') => is_loopback_host(r),
    _ => false,
  }
}

struct PairingState {
  code: String,
  expires_at_ms: u64,
  attempts_left: u32,
}

/// Kode pairing 6 digit: sekali pakai, berlaku `ttl_ms`, maks 5 tebakan salah.
pub struct Pairing {
  state: Mutex<Option<PairingState>>,
}

impl Default for Pairing {
  fn default() -> Self {
    Self::new()
  }
}

impl Pairing {
  pub const fn new() -> Self {
    Self { state: Mutex::new(None) }
  }

  pub fn start(&self, now_ms: u64, ttl_ms: u64) -> (String, u64) {
    let code = generate_pin6();
    let expires_at_ms = now_ms.saturating_add(ttl_ms);
    if let Ok(mut g) = self.state.lock() {
      *g = Some(PairingState { code: code.clone(), expires_at_ms, attempts_left: 5 });
    }
    (code, expires_at_ms)
  }

  pub fn cancel(&self) {
    if let Ok(mut g) = self.state.lock() {
      *g = None;
    }
  }

  pub fn redeem(&self, presented: &str, now_ms: u64) -> Result<(), &'static str> {
    let mut g = self.state.lock().map_err(|_| "pairing_unavailable")?;
    let Some(p) = g.as_mut() else { return Err("no_active_pairing") };
    if now_ms > p.expires_at_ms {
      *g = None;
      return Err("pairing_expired");
    }
    if constant_time_eq(presented.trim(), &p.code) {
      *g = None;
      return Ok(());
    }
    p.attempts_left = p.attempts_left.saturating_sub(1);
    if p.attempts_left == 0 {
      *g = None;
    }
    Err("wrong_code")
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn loopback_and_origin_rules() {
    assert!(is_loopback_host("127.0.0.1:19733"));
    assert!(is_loopback_host("localhost"));
    assert!(is_loopback_host("[::1]:80"));
    assert!(!is_loopback_host("evil.example:19733"));
    assert!(!is_loopback_host("127.0.0.1.evil.example"));
    assert!(origin_allowed(None));
    assert!(origin_allowed(Some("http://127.0.0.1:6274")));
    assert!(!origin_allowed(Some("https://evil.example")));
    assert!(!origin_allowed(Some("null")));
  }

  #[test]
  fn pairing_single_use_and_limited() {
    let p = Pairing::new();
    let (code, exp) = p.start(1_000, 300_000);
    assert_eq!(code.len(), 6);
    assert_eq!(p.redeem("bad", exp - 1), Err("wrong_code"));
    assert!(p.redeem(&code, exp - 1).is_ok());
    assert_eq!(p.redeem(&code, exp - 1), Err("no_active_pairing"));
    let (c2, e2) = p.start(1_000, 300_000);
    assert_eq!(p.redeem(&c2, e2 + 1), Err("pairing_expired"));
    let (c3, e3) = p.start(1_000, 300_000);
    for _ in 0..5 {
      let _ = p.redeem("bad", e3 - 1);
    }
    assert_eq!(p.redeem(&c3, e3 - 1), Err("no_active_pairing"));
  }
}
