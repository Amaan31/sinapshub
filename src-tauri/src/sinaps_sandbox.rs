// Sinaps Hub Gelombang H (W4): agen menjalankan perintah di sandbox cloud lewat API resmi tiap layanan.
//
// Sumber (dibaca 11 Des 2026):
// - InstaBox: https://instabox.sh/docs/api.md dan
//   https://instabox.sh/docs/api-reference/connections/run-a-command-in-the-sandbox-and-return-its-output.md
//   POST /v1/machines/{id}/exec, X-API-Key, Accept: text/event-stream. Menutup stream membunuh perintah.
// - E2B: https://docs.e2b.dev/api-reference/process/start, https://docs.e2b.dev/api-reference/sandboxes/connect-to-sandbox,
//   envd process.proto (github.com/e2b-dev) dan SDK JS resmi (github.com/e2b-dev/E2B packages/js-sdk).
//   GET api.e2b.app/sandboxes/{id} memberi envdAccessToken; Connect streaming ke sandbox.e2b.app
//   process.Process/Start; kill lewat process.Process/SendSignal (menutup stream TIDAK membunuh proses).
// - Daytona: https://www.daytona.io/docs/toolbox-openapi.json (ExecuteRequest/ExecuteResponse) dan
//   https://www.daytona.io/docs/typescript-sdk/process/. GET app.daytona.io/api/sandbox/{id}/toolbox-proxy-url,
//   lalu POST {url}/{id}/process/execute. Tidak ada endpoint kill untuk execute.
// - GitHub Codespaces: https://docs.github.com/en/rest/codespaces/codespaces hanya list/create/start/stop/export/publish;
//   tidak ada endpoint menjalankan perintah, jadi tidak didukung (tanpa klien tunnel tak resmi).
//
// Key layanan hanya di memori proses (registry di bawah), dibungkus Zeroizing, tidak pernah ke disk/log/model.
// Belum dites dengan key asli.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use zeroize::Zeroizing;

use crate::sinaps_ssh::{Cancel, ExecResult, DEFAULT_MAX_OUTPUT};

type Tick = Box<dyn FnMut() -> bool + Send>;

fn t<'a>(zh: &'a str, en: &'a str, id: &'a str) -> &'a str {
  crate::session_manager::ui_text(zh, en, id)
}

/// InstaBox membatasi timeoutSeconds 1..600.
pub const INSTABOX_MAX_TIMEOUT_SEC: u64 = 600;
/// Jeda jaringan di atas batas waktu server sebelum app memutus sendiri.
const NET_GRACE: Duration = Duration::from_secs(10);
/// Batas body non-stream (JSON hasil Daytona). Lebih dari ini tidak dibaca.
const MAX_BODY: usize = 1024 * 1024;
const MAX_ERROR_BODY: usize = 16 * 1024;
const MAX_FRAME: usize = 4 * 1024 * 1024;
const MAX_KEY_LEN: usize = 4096;
const E2B_ENVD_PORT: u16 = 49983;

// Registry key di memori ------------------------------------------------------------------------

fn keys() -> &'static Mutex<HashMap<String, Zeroizing<String>>> {
  static KEYS: OnceLock<Mutex<HashMap<String, Zeroizing<String>>>> = OnceLock::new();
  KEYS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Jenis yang bisa diberi key untuk agen (Codespaces tidak: belum ada API resmi untuk exec).
pub const KEY_KINDS: &[&str] = &["instabox", "e2b", "daytona"];

pub fn set_key(kind: &str, key: &str) -> Result<(), String> {
  if !KEY_KINDS.contains(&kind) {
    return Err(format!("SANDBOX_BAD_KIND: {kind}"));
  }
  let k = key.trim();
  if k.is_empty() || k.len() > MAX_KEY_LEN || k.chars().any(|c| c.is_control() || c == ' ') {
    return Err("SANDBOX_BAD_KEY".into());
  }
  let mut map = keys().lock().map_err(|_| "SANDBOX_KEYS_POISONED".to_string())?;
  map.insert(kind.to_string(), Zeroizing::new(k.to_string()));
  Ok(())
}

/// Hapus key satu jenis, atau semua bila `None`. Nilai lama di-zeroize saat di-drop.
pub fn clear_key(kind: Option<&str>) {
  if let Ok(mut map) = keys().lock() {
    match kind {
      Some(k) => {
        map.remove(k);
      }
      None => map.clear(),
    }
  }
}

pub fn has_key(kind: &str) -> bool {
  keys().lock().map(|m| m.contains_key(kind)).unwrap_or(false)
}

/// Jenis yang key-nya sedang aktif (untuk status di UI; tanpa nilai key).
pub fn active_kinds() -> Vec<String> {
  let mut v: Vec<String> = keys().lock().map(|m| m.keys().cloned().collect()).unwrap_or_default();
  v.sort();
  v
}

fn get_key(kind: &str) -> Option<Zeroizing<String>> {
  keys().lock().ok().and_then(|m| m.get(kind).map(|k| Zeroizing::new(k.as_str().to_string())))
}

pub fn key_missing_text() -> String {
  t(
    "沙盒密钥尚未启用，请打开 Sinaps Hub → 设备",
    "Sandbox key not activated yet, open Sinaps Hub → Devices",
    "Key sandbox belum diaktifkan, buka Sinaps Hub → Perangkat",
  )
  .to_string()
}

pub fn codespaces_unsupported_text() -> String {
  t(
    "GitHub Codespaces 暂不支持：官方 REST API 只能列出/启动/停止 codespace，不能运行命令。替代方案：在 codespace 里运行 sshd，通过 Tailscale 连接，然后在“设备”里作为 SSH 机器添加。",
    "GitHub Codespaces is not supported through the official API yet: the REST API only lists/starts/stops codespaces and cannot run commands. Alternative: run sshd inside the codespace, reach it through Tailscale, then add it as an SSH machine in Devices.",
    "GitHub Codespaces belum didukung lewat API resmi: REST API hanya bisa daftar/nyalakan/matikan codespace, tidak bisa menjalankan perintah. Alternatif: jalankan sshd di codespace, sambungkan lewat Tailscale, lalu tambahkan sebagai mesin SSH di Perangkat.",
  )
  .to_string()
}

// Alamat & allowlist ----------------------------------------------------------------------------

/// Alamat dasar tiap layanan. Produksi memakai `official()`; harness memakai server tiruan lokal.
#[derive(Clone, Debug)]
pub struct Endpoints {
  pub instabox: String,
  pub e2b_api: String,
  pub e2b_sandbox: String,
  pub daytona_api: String,
  /// Hanya untuk uji: izinkan http:// ke host di daftar ini.
  pub test_hosts: Vec<String>,
}

impl Endpoints {
  pub fn official() -> Self {
    Self {
      instabox: "https://api.instabox.sh".into(),
      e2b_api: "https://api.e2b.app".into(),
      e2b_sandbox: "https://sandbox.e2b.app".into(),
      daytona_api: "https://app.daytona.io".into(),
      test_hosts: Vec::new(),
    }
  }
}

fn allowed_hosts(kind: &str) -> &'static [&'static str] {
  match kind {
    "instabox" => &["api.instabox.sh"],
    "e2b" => &["api.e2b.app", "sandbox.e2b.app"],
    "daytona" => &["app.daytona.io", "proxy.app.daytona.io"],
    _ => &[],
  }
}

/// URL boleh dihubungi untuk layanan ini? https port 443 + host di allowlist (Daytona: juga
/// proxy.*.daytona.io untuk proxy toolbox regional). Mode uji: http/https ke host di `test_hosts`.
/// Userinfo di URL selalu ditolak.
pub fn url_allowed(kind: &str, raw: &str, ep: &Endpoints) -> bool {
  let Ok(u) = url::Url::parse(raw) else { return false };
  if !u.username().is_empty() || u.password().is_some() {
    return false;
  }
  let Some(host) = u.host_str() else { return false };
  let host = host.to_ascii_lowercase();
  if ep.test_hosts.iter().any(|h| h.eq_ignore_ascii_case(&host)) {
    return u.scheme() == "http" || u.scheme() == "https";
  }
  if u.scheme() != "https" || u.port().is_some_and(|p| p != 443) {
    return false;
  }
  if allowed_hosts(kind).contains(&host.as_str()) {
    return true;
  }
  // Proxy toolbox regional: proxy.<wilayah>.daytona.io. Subdomain lain tidak menerima key.
  kind == "daytona" && host.starts_with("proxy.") && host.ends_with(".daytona.io")
}

/// Id sandbox masuk ke path URL, jadi hanya karakter aman (tanpa '/', '.', '%').
pub fn valid_sandbox_id(kind: &str, id: &str) -> bool {
  match kind {
    // ^(m_[a-z2-7]{26}|[A-Za-z0-9][A-Za-z0-9-]{0,62})$ (InstaBox api.md)
    "instabox" => {
      if let Some(rest) = id.strip_prefix("m_") {
        if rest.len() == 26 && rest.chars().all(|c| c.is_ascii_lowercase() || ('2'..='7').contains(&c)) {
          return true;
        }
      }
      !id.is_empty()
        && id.len() <= 63
        && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    }
    "e2b" | "daytona" => !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
    _ => false,
  }
}

// Batas waktu, batal, batas output --------------------------------------------------------------

#[derive(Debug, PartialEq)]
enum Stop {
  TimedOut,
  Cancelled,
}

/// Jalankan future sambil mengecek tick()/cancel tiap ±1 dtk dan batas waktu.
async fn race<T, F: Future<Output = T>>(fut: F, deadline: Instant, cancel: &Cancel, tick: &mut Tick) -> Result<T, Stop> {
  tokio::pin!(fut);
  loop {
    let now = Instant::now();
    if now >= deadline {
      return Err(Stop::TimedOut);
    }
    if cancel.is_cancelled() {
      return Err(Stop::Cancelled);
    }
    let wait = (deadline - now).min(Duration::from_secs(1));
    tokio::select! {
      biased;
      v = &mut fut => return Ok(v),
      _ = tokio::time::sleep(wait) => {
        if Instant::now() >= deadline {
          return Err(Stop::TimedOut);
        }
        if cancel.is_cancelled() || !tick() {
          if !cancel.is_cancelled() {
            cancel.cancel("stopped");
          }
          return Err(Stop::Cancelled);
        }
      }
    }
  }
}

#[derive(Default)]
struct Capped {
  stdout: Vec<u8>,
  stderr: Vec<u8>,
  truncated: bool,
}

impl Capped {
  fn push(&mut self, is_err: bool, data: &[u8]) {
    let buf = if is_err { &mut self.stderr } else { &mut self.stdout };
    let room = DEFAULT_MAX_OUTPUT.saturating_sub(buf.len());
    if data.len() > room {
      buf.extend_from_slice(&data[..room]);
      self.truncated = true;
    } else {
      buf.extend_from_slice(data);
    }
  }
  fn into_result(self, started: Instant) -> ExecResult {
    ExecResult {
      stdout: String::from_utf8_lossy(&self.stdout).into_owned(),
      stderr: String::from_utf8_lossy(&self.stderr).into_owned(),
      truncated: self.truncated,
      duration_ms: started.elapsed().as_millis() as u64,
      ..Default::default()
    }
  }
}

fn note(r: &mut ExecResult, text: &str) {
  if !r.stderr.is_empty() && !r.stderr.ends_with('\n') {
    r.stderr.push('\n');
  }
  r.stderr.push_str("[Sinaps] ");
  r.stderr.push_str(text);
  r.stderr.push('\n');
}

fn stopped_result(cap: Capped, started: Instant, stop: &Stop, cancel: &Cancel) -> ExecResult {
  let mut r = cap.into_result(started);
  match stop {
    Stop::TimedOut => r.timed_out = true,
    Stop::Cancelled => {
      r.cancelled = true;
      r.cancel_reason = Some(cancel.reason());
    }
  }
  r
}

fn stream_ended_note(r: &mut ExecResult) {
  note(r, t("流在没有结果时结束。", "Stream ended without a result.", "Stream berakhir tanpa hasil."));
}

// Parser stream ---------------------------------------------------------------------------------

/// Parser Server-Sent Events minimal (event:, data:, komentar ':', baris kosong = kirim event).
#[derive(Default)]
pub struct SseParser {
  buf: Vec<u8>,
  event: String,
  data: Vec<String>,
}

impl SseParser {
  pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<(String, String)>, String> {
    self.buf.extend_from_slice(bytes);
    let mut out = Vec::new();
    while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
      let mut line: Vec<u8> = self.buf.drain(..=pos).collect();
      line.pop();
      if line.last() == Some(&b'\r') {
        line.pop();
      }
      let line = String::from_utf8_lossy(&line).into_owned();
      if line.is_empty() {
        if !self.data.is_empty() || !self.event.is_empty() {
          let ev = if self.event.is_empty() { "message".to_string() } else { std::mem::take(&mut self.event) };
          out.push((ev, self.data.join("\n")));
          self.data.clear();
        }
        continue;
      }
      if line.starts_with(':') {
        continue;
      }
      let (field, value) = match line.find(':') {
        Some(i) => (&line[..i], line[i + 1..].strip_prefix(' ').unwrap_or(&line[i + 1..])),
        None => (line.as_str(), ""),
      };
      match field {
        "event" => self.event = value.to_string(),
        "data" => self.data.push(value.to_string()),
        _ => {}
      }
    }
    if self.buf.len() > MAX_FRAME {
      return Err("SANDBOX_STREAM_LINE_TOO_LONG".into());
    }
    Ok(out)
  }
}

/// Parser envelope Connect: 1 byte flags + panjang u32 big-endian + pesan JSON.
#[derive(Default)]
pub struct ConnectParser {
  buf: Vec<u8>,
}

impl ConnectParser {
  pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<(u8, Vec<u8>)>, String> {
    self.buf.extend_from_slice(bytes);
    let mut out = Vec::new();
    while self.buf.len() >= 5 {
      let len = u32::from_be_bytes([self.buf[1], self.buf[2], self.buf[3], self.buf[4]]) as usize;
      if len > MAX_FRAME {
        return Err("SANDBOX_FRAME_TOO_LARGE".into());
      }
      if self.buf.len() < 5 + len {
        break;
      }
      let flags = self.buf[0];
      let msg = self.buf[5..5 + len].to_vec();
      self.buf.drain(..5 + len);
      out.push((flags, msg));
    }
    Ok(out)
  }
}

pub fn connect_envelope(msg: &[u8]) -> Vec<u8> {
  let mut v = Vec::with_capacity(5 + msg.len());
  v.push(0);
  v.extend_from_slice(&(msg.len() as u32).to_be_bytes());
  v.extend_from_slice(msg);
  v
}

// HTTP ------------------------------------------------------------------------------------------

fn client() -> Result<reqwest::Client, String> {
  reqwest::Client::builder()
    .redirect(reqwest::redirect::Policy::none())
    .connect_timeout(Duration::from_secs(15))
    .build()
    .map_err(|e| format!("SANDBOX_HTTP_CLIENT: {e}"))
}

fn checked(kind: &str, url: &str, ep: &Endpoints) -> Result<(), String> {
  if url_allowed(kind, url, ep) {
    return Ok(());
  }
  let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
  Err(format!("SANDBOX_HOST_NOT_ALLOWED: {host}"))
}

/// Baca body sampai `limit` byte. Hasil dalam: (body, dipotong?).
async fn read_body(resp: &mut reqwest::Response, limit: usize, deadline: Instant, cancel: &Cancel, tick: &mut Tick) -> Result<Result<(Vec<u8>, bool), String>, Stop> {
  let mut out = Vec::new();
  loop {
    match race(resp.chunk(), deadline, cancel, tick).await? {
      Ok(Some(b)) => {
        let room = limit.saturating_sub(out.len());
        if b.len() > room {
          out.extend_from_slice(&b[..room]);
          return Ok(Ok((out, true)));
        }
        out.extend_from_slice(&b);
      }
      Ok(None) => return Ok(Ok((out, false))),
      Err(e) => return Ok(Err(format!("SANDBOX_HTTP: {e}"))),
    }
  }
}

/// Pesan error dari body JSON layanan (InstaBox `{error:{code,message}}`, Connect `{code,message}`,
/// Daytona `{message}`/`{error}`). Body error layanan tidak memuat key kita.
fn error_text(service: &str, status: u16, body: &[u8]) -> String {
  let v: serde_json::Value = serde_json::from_slice(body).unwrap_or(serde_json::Value::Null);
  let obj = v.get("error").filter(|e| e.is_object()).unwrap_or(&v);
  let code = obj
    .get("code")
    .and_then(|c| c.as_str().map(str::to_string).or_else(|| c.as_i64().map(|n| n.to_string())))
    .unwrap_or_default();
  let msg = obj
    .get("message")
    .and_then(|m| m.as_str())
    .or_else(|| v.get("error").and_then(|e| e.as_str()))
    .map(str::to_string)
    .unwrap_or_else(|| String::from_utf8_lossy(&body[..body.len().min(300)]).into_owned());
  let hint = match status {
    401 | 403 => t("（密钥无效或权限不足）", " (key invalid or missing permission)", " (key salah atau izinnya kurang)"),
    404 => t("（找不到沙盒）", " (sandbox not found)", " (sandbox tidak ditemukan)"),
    409 => t("（沙盒未运行）", " (sandbox not running)", " (sandbox tidak sedang jalan)"),
    429 => t("（配额/频率限制，请稍后）", " (quota/rate limit, try later)", " (kuota/batas laju, coba nanti)"),
    _ => "",
  };
  let sep = if code.is_empty() { String::new() } else { format!("{code}: ") };
  format!("{service} HTTP {status}{hint}: {sep}{}", msg.chars().take(300).collect::<String>())
}

// Titik masuk -----------------------------------------------------------------------------------

/// Kontrak sama dengan `sinaps_local::exec`. Key diambil dari registry memori.
pub async fn exec(m: &crate::sinaps_exec::MachineConfig, command: &str, timeout: Duration, cancel: Cancel, tick: Tick) -> Result<ExecResult, String> {
  let key = get_key(&m.kind);
  exec_with(&Endpoints::official(), &m.kind, m.host.trim(), key, command, timeout, cancel, tick).await
}

/// Inti `exec` dengan alamat dan key eksplisit (dipakai harness dengan server tiruan).
#[allow(clippy::too_many_arguments)]
pub async fn exec_with(
  ep: &Endpoints,
  kind: &str,
  sandbox_id: &str,
  key: Option<Zeroizing<String>>,
  command: &str,
  timeout: Duration,
  cancel: Cancel,
  mut tick: Tick,
) -> Result<ExecResult, String> {
  if kind == "codespaces" {
    return Err(codespaces_unsupported_text());
  }
  if !KEY_KINDS.contains(&kind) {
    return Err(format!("EXEC_BAD_INPUT: kind {kind}"));
  }
  if !valid_sandbox_id(kind, sandbox_id) {
    return Err(t("沙盒 ID 无效。", "Invalid sandbox ID.", "ID sandbox tidak sah.").to_string());
  }
  let key = match key {
    Some(k) if !k.trim().is_empty() => k,
    _ => return Err(key_missing_text()),
  };
  if command.trim().is_empty() {
    return Err("EXEC_BAD_INPUT: command".into());
  }
  let timeout = timeout.max(Duration::from_secs(1));
  match kind {
    "instabox" => instabox(ep, sandbox_id, &key, command, timeout, &cancel, &mut tick).await,
    "e2b" => e2b(ep, sandbox_id, &key, command, timeout, &cancel, &mut tick).await,
    _ => daytona(ep, sandbox_id, &key, command, timeout, &cancel, &mut tick).await,
  }
}

// InstaBox --------------------------------------------------------------------------------------

async fn instabox(ep: &Endpoints, id: &str, key: &str, command: &str, timeout: Duration, cancel: &Cancel, tick: &mut Tick) -> Result<ExecResult, String> {
  let started = Instant::now();
  let server_secs = timeout.as_secs().clamp(1, INSTABOX_MAX_TIMEOUT_SEC);
  let deadline = started + Duration::from_secs(server_secs) + NET_GRACE;
  let url = format!("{}/v1/machines/{id}/exec", ep.instabox.trim_end_matches('/'));
  checked("instabox", &url, ep)?;
  let body = serde_json::to_vec(&serde_json::json!({ "cmd": command, "timeoutSeconds": server_secs })).map_err(|e| e.to_string())?;
  let req = client()?
    .post(&url)
    .header("X-API-Key", key)
    .header("Content-Type", "application/json")
    .header("Accept", "text/event-stream")
    .body(body);
  // Dokumen InstaBox: menutup stream membunuh perintah. Stream tertutup saat `resp` di-drop (keluar fungsi).
  let stopped = |cap: Capped, stop: Stop| {
    let mut r = stopped_result(cap, started, &stop, cancel);
    r.signal_sent = true;
    note(&mut r, t("已关闭流；按 InstaBox 文档这会结束命令。", "Stream closed; per InstaBox docs this kills the command.", "Stream ditutup; menurut dokumen InstaBox ini menghentikan perintah."));
    r
  };
  let mut cap = Capped::default();
  let mut resp = match race(req.send(), deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped(cap, stop)),
    Ok(Err(e)) => return Err(format!("InstaBox: {e}")),
    Ok(Ok(r)) => r,
  };
  let status = resp.status().as_u16();
  if status != 200 {
    let body = match read_body(&mut resp, MAX_ERROR_BODY, deadline, cancel, tick).await {
      Ok(Ok((b, _))) => b,
      _ => Vec::new(),
    };
    return Err(error_text("InstaBox", status, &body));
  }
  let mut sse = SseParser::default();
  loop {
    let chunk = match race(resp.chunk(), deadline, cancel, tick).await {
      Err(stop) => return Ok(stopped(cap, stop)),
      Ok(Err(e)) => return Err(format!("InstaBox: {e}")),
      Ok(Ok(None)) => {
        let mut r = cap.into_result(started);
        stream_ended_note(&mut r);
        return Ok(r);
      }
      Ok(Ok(Some(b))) => b,
    };
    for (event, data) in sse.feed(&chunk)? {
      match event.as_str() {
        "stdout" | "stderr" => {
          let v: serde_json::Value = serde_json::from_str(&data).unwrap_or_default();
          if let Some(s) = v.get("data").and_then(|d| d.as_str()) {
            cap.push(event == "stderr", s.as_bytes());
          }
        }
        "exit" => {
          let v: serde_json::Value = serde_json::from_str(&data).unwrap_or_default();
          let mut r = cap.into_result(started);
          r.exit_code = v.get("exitCode").and_then(|x| x.as_i64());
          r.exit_signal = v.get("signal").and_then(|x| x.as_str()).map(str::to_string);
          r.timed_out = v.get("timedOut").and_then(|x| x.as_bool()).unwrap_or(false);
          r.truncated |= v.get("truncated").and_then(|x| x.as_bool()).unwrap_or(false);
          if r.timed_out {
            r.signal_sent = true;
          }
          if v.get("oomKilled").and_then(|x| x.as_bool()).unwrap_or(false) {
            note(&mut r, t("进程因内存不足被终止。", "Process was killed for running out of memory.", "Proses dihentikan karena kehabisan memori."));
          }
          if timeout.as_secs() > INSTABOX_MAX_TIMEOUT_SEC {
            note(&mut r, t("InstaBox 最长 600 秒。", "InstaBox allows at most 600 seconds.", "InstaBox maksimal 600 detik."));
          }
          return Ok(r);
        }
        "error" => return Err(error_text("InstaBox", 200, data.as_bytes())),
        _ => {}
      }
    }
  }
}

// E2B -------------------------------------------------------------------------------------------

fn e2b_headers(rb: reqwest::RequestBuilder, id: &str, token: Option<&str>) -> reqwest::RequestBuilder {
  let rb = rb.header("Connect-Protocol-Version", "1").header("E2b-Sandbox-Id", id).header("E2b-Sandbox-Port", E2B_ENVD_PORT.to_string());
  match token {
    Some(tk) => rb.header("X-Access-Token", tk),
    None => rb,
  }
}

/// Baca stream process.Process/Start. `pid` diisi dari event start supaya pemanggil bisa mengirim SIGKILL.
#[allow(clippy::too_many_arguments)]
async fn e2b_stream(
  req: reqwest::RequestBuilder,
  started: Instant,
  deadline: Instant,
  cancel: &Cancel,
  tick: &mut Tick,
  cap: &mut Capped,
  pid: &mut Option<i64>,
) -> Result<Result<ExecResult, String>, Stop> {
  let mut resp = match race(req.send(), deadline, cancel, tick).await? {
    Err(e) => return Ok(Err(format!("E2B: {e}"))),
    Ok(r) => r,
  };
  let status = resp.status().as_u16();
  if status != 200 {
    let body = read_body(&mut resp, MAX_ERROR_BODY, deadline, cancel, tick).await?.map(|(b, _)| b).unwrap_or_default();
    return Ok(Err(error_text("E2B", status, &body)));
  }
  let mut parser = ConnectParser::default();
  loop {
    let chunk = match race(resp.chunk(), deadline, cancel, tick).await? {
      Err(e) => return Ok(Err(format!("E2B: {e}"))),
      Ok(None) => {
        let mut r = std::mem::take(cap).into_result(started);
        stream_ended_note(&mut r);
        return Ok(Ok(r));
      }
      Ok(Some(b)) => b,
    };
    let frames = match parser.feed(&chunk) {
      Ok(f) => f,
      Err(e) => return Ok(Err(e)),
    };
    for (flags, json) in frames {
      let v: serde_json::Value = serde_json::from_slice(&json).unwrap_or_default();
      if flags & 2 != 0 {
        if let Some(err) = v.get("error") {
          return Ok(Err(error_text("E2B", 200, err.to_string().as_bytes())));
        }
        continue;
      }
      let Some(ev) = v.get("event") else { continue };
      if let Some(s) = ev.get("start") {
        *pid = s.get("pid").and_then(|p| p.as_i64());
      } else if let Some(d) = ev.get("data") {
        for (name, is_err) in [("stdout", false), ("stderr", true)] {
          if let Some(b64) = d.get(name).and_then(|x| x.as_str()) {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
              cap.push(is_err, &bytes);
            }
          }
        }
      } else if let Some(end) = ev.get("end") {
        let mut r = std::mem::take(cap).into_result(started);
        // proto3 JSON tidak menulis nilai 0, jadi exitCode yang tidak ada = 0.
        r.exit_code = Some(end.get("exitCode").and_then(|x| x.as_i64()).unwrap_or(0));
        if !end.get("exited").and_then(|x| x.as_bool()).unwrap_or(true) {
          r.exit_signal = end.get("status").and_then(|x| x.as_str()).map(str::to_string);
        }
        if let Some(e) = end.get("error").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
          note(&mut r, e);
        }
        return Ok(Ok(r));
      }
    }
  }
}

async fn e2b(ep: &Endpoints, id: &str, key: &str, command: &str, timeout: Duration, cancel: &Cancel, tick: &mut Tick) -> Result<ExecResult, String> {
  let started = Instant::now();
  let deadline = started + timeout;
  let http = client()?;

  // Info sandbox: status + envdAccessToken (token envd, bukan API key).
  let info_url = format!("{}/sandboxes/{id}", ep.e2b_api.trim_end_matches('/'));
  checked("e2b", &info_url, ep)?;
  let mut resp = match race(http.get(&info_url).header("X-API-Key", key).send(), deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped_result(Capped::default(), started, &stop, cancel)),
    Ok(Err(e)) => return Err(format!("E2B: {e}")),
    Ok(Ok(r)) => r,
  };
  let status = resp.status().as_u16();
  let body = match read_body(&mut resp, MAX_ERROR_BODY * 4, deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped_result(Capped::default(), started, &stop, cancel)),
    Ok(Err(e)) => return Err(e),
    Ok(Ok((_, true))) => return Err("E2B: SANDBOX_BAD_RESPONSE (too large)".into()),
    Ok(Ok((b, false))) => Zeroizing::new(b),
  };
  if status != 200 {
    return Err(error_text("E2B", status, &body));
  }
  let info: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "E2B: SANDBOX_BAD_RESPONSE".to_string())?;
  let state = info.get("state").and_then(|s| s.as_str()).unwrap_or("").to_string();
  if !state.is_empty() && state != "running" {
    return Err(format!(
      "E2B: {} ({state})",
      t("沙盒未运行，请先恢复/启动。", "sandbox is not running; resume/start it first.", "sandbox tidak sedang jalan; lanjutkan/nyalakan dulu.")
    ));
  }
  let token: Option<Zeroizing<String>> = info.get("envdAccessToken").and_then(|s| s.as_str()).filter(|s| !s.is_empty()).map(|s| Zeroizing::new(s.to_string()));
  drop(info);
  let token_ref = token.as_ref().map(|s| s.as_str());

  let base = ep.e2b_sandbox.trim_end_matches('/');
  let start_url = format!("{base}/process.Process/Start");
  let signal_url = format!("{base}/process.Process/SendSignal");
  checked("e2b", &start_url, ep)?;
  let msg = serde_json::to_vec(&serde_json::json!({
    "process": { "cmd": "/bin/bash", "args": ["-l", "-c", command] },
    "stdin": false
  }))
  .map_err(|e| e.to_string())?;
  let remaining_ms = deadline.saturating_duration_since(Instant::now()).as_millis().max(1);
  let req = e2b_headers(http.post(&start_url), id, token_ref)
    .header("Content-Type", "application/connect+json")
    .header("Connect-Timeout-Ms", remaining_ms.to_string())
    .body(connect_envelope(&msg));

  let mut cap = Capped::default();
  let mut pid: Option<i64> = None;
  let stop = match e2b_stream(req, started, deadline, cancel, tick, &mut cap, &mut pid).await {
    Ok(res) => return res,
    Err(stop) => stop,
  };
  let mut r = stopped_result(cap, started, &stop, cancel);
  // Menutup stream tidak membunuh proses E2B, jadi kirim SIGKILL lewat SendSignal.
  let Some(p) = pid else {
    note(&mut r, t("PID 未知；沙盒中的进程可能仍在运行。", "PID unknown; the process in the sandbox may still be running.", "PID tidak diketahui; proses di sandbox mungkin masih jalan."));
    return Ok(r);
  };
  let body = serde_json::to_vec(&serde_json::json!({ "process": { "pid": p }, "signal": "SIGNAL_SIGKILL" })).unwrap_or_default();
  let sent = e2b_headers(http.post(&signal_url), id, token_ref)
    .header("Content-Type", "application/json")
    .timeout(Duration::from_secs(5))
    .body(body)
    .send()
    .await;
  if matches!(&sent, Ok(res) if res.status().is_success()) {
    r.signal_sent = true;
    note(&mut r, t("已向沙盒进程发送 SIGKILL。", "SIGKILL sent to the sandbox process.", "SIGKILL dikirim ke proses di sandbox."));
  } else {
    note(&mut r, t("发送 SIGKILL 失败；沙盒中的进程可能仍在运行。", "Sending SIGKILL failed; the process in the sandbox may still be running.", "Gagal mengirim SIGKILL; proses di sandbox mungkin masih jalan."));
  }
  Ok(r)
}

// Daytona ---------------------------------------------------------------------------------------

async fn daytona(ep: &Endpoints, id: &str, key: &str, command: &str, timeout: Duration, cancel: &Cancel, tick: &mut Tick) -> Result<ExecResult, String> {
  let started = Instant::now();
  let server_secs = timeout.as_secs().max(1);
  let deadline = started + Duration::from_secs(server_secs) + NET_GRACE;
  let http = client()?;
  let bearer = Zeroizing::new(format!("Bearer {key}"));
  let stopped = |stop: Stop| {
    let mut r = stopped_result(Capped::default(), started, &stop, cancel);
    note(&mut r, t("Daytona 没有停止 execute 命令的官方接口；沙盒中的进程可能仍在运行。", "Daytona has no official way to stop an execute command; the process in the sandbox may still be running.", "Daytona tidak punya cara resmi menghentikan perintah execute; proses di sandbox mungkin masih jalan."));
    r
  };

  let proxy_q = format!("{}/api/sandbox/{id}/toolbox-proxy-url", ep.daytona_api.trim_end_matches('/'));
  checked("daytona", &proxy_q, ep)?;
  let mut resp = match race(http.get(&proxy_q).header("Authorization", bearer.as_str()).send(), deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped(stop)),
    Ok(Err(e)) => return Err(format!("Daytona: {e}")),
    Ok(Ok(r)) => r,
  };
  let status = resp.status().as_u16();
  let body = match read_body(&mut resp, MAX_ERROR_BODY, deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped(stop)),
    Ok(Err(e)) => return Err(e),
    Ok(Ok((b, _))) => b,
  };
  if status != 200 {
    return Err(error_text("Daytona", status, &body));
  }
  let proxy = serde_json::from_slice::<serde_json::Value>(&body)
    .ok()
    .and_then(|v| v.get("url").and_then(|u| u.as_str()).map(str::to_string))
    .ok_or_else(|| "Daytona: SANDBOX_BAD_RESPONSE".to_string())?;
  let exec_url = format!("{}/{id}/process/execute", proxy.trim_end_matches('/'));
  checked("daytona", &exec_url, ep)?;

  let req_body = serde_json::to_vec(&serde_json::json!({ "command": command, "timeout": server_secs })).map_err(|e| e.to_string())?;
  let send = http.post(&exec_url).header("Authorization", bearer.as_str()).header("Content-Type", "application/json").body(req_body).send();
  let mut resp = match race(send, deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped(stop)),
    Ok(Err(e)) => return Err(format!("Daytona: {e}")),
    Ok(Ok(r)) => r,
  };
  let status = resp.status().as_u16();
  let (body, cut) = match read_body(&mut resp, MAX_BODY, deadline, cancel, tick).await {
    Err(stop) => return Ok(stopped(stop)),
    Ok(Err(e)) => return Err(e),
    Ok(Ok(x)) => x,
  };
  if status == 408 {
    // Dokumen SDK: perintah dihentikan saat timeout habis.
    let mut r = Capped::default().into_result(started);
    r.timed_out = true;
    r.signal_sent = true;
    note(&mut r, &error_text("Daytona", status, &body));
    return Ok(r);
  }
  if status != 200 {
    return Err(error_text("Daytona", status, &body));
  }
  let mut cap = Capped::default();
  if cut {
    let mut r = cap.into_result(started);
    r.truncated = true;
    note(&mut r, t("输出超过 1 MiB，无法读取结果。", "Output over 1 MiB; the result could not be read.", "Output lebih dari 1 MiB; hasil tidak bisa dibaca."));
    return Ok(r);
  }
  let v: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "Daytona: SANDBOX_BAD_RESPONSE".to_string())?;
  cap.push(false, v.get("result").and_then(|x| x.as_str()).unwrap_or("").as_bytes());
  let mut r = cap.into_result(started);
  r.exit_code = v.get("exitCode").and_then(|x| x.as_i64());
  Ok(r)
}
