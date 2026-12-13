//! Sinaps Hub Gelombang G: agen API menjalankan perintah di mesin pinjaman (SSH / adb).
//!
//! - Registry mesin (tanpa rahasia) diisi frontend lewat `sinaps_exec_machines_set`, disimpan di
//!   `sinaps-exec-machines.json`. Hanya mesin `agentAllowed` yang terlihat oleh agen.
//! - Auth agen: kunci SSH app (sinaps_ssh) atau kunci adb app. Password tidak didukung untuk agen.
//! - Kunci sementara (sinaps_leases): diambil sebelum perintah pertama, dicek `is_valid` sebelum
//!   SETIAP perintah, heartbeat tiap ≤20 detik selama perintah berjalan, dilepas saat loop agen selesai
//!   (Drop `AgentMachines`).
//! - Log per mesin JSONL (`sinaps-exec-logs/<ref>.jsonl`, rotasi 2 MB), rahasia disamarkan.
#![cfg_attr(not(desktop), allow(dead_code))]
use crate::sinaps_exec_guard::{classify_command, clip, redact_secrets, Danger};
use crate::sinaps_leases::{self, AcquireResult, LeaseHolder};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const MACHINES_FILE: &str = "sinaps-exec-machines.json";
pub const LOG_DIR: &str = "sinaps-exec-logs";
pub const LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
pub const MODEL_MAX_BYTES: usize = 8 * 1024;
pub const AGENT_DEFAULT_TIMEOUT_SEC: u64 = 60;
pub const AGENT_MAX_TIMEOUT_SEC: u64 = 30 * 60;
const HEARTBEAT_EVERY: Duration = Duration::from_secs(20);

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init(dir: &Path) {
  let _ = DATA_DIR.set(dir.to_path_buf());
}

fn dir() -> Result<&'static Path, String> {
  DATA_DIR.get().map(|p| p.as_path()).ok_or_else(|| "EXEC_NOT_READY".to_string())
}

fn t<'a>(zh: &'a str, en: &'a str, id: &'a str) -> &'a str {
  crate::session_manager::ui_text(zh, en, id)
}

// ------------------------------------------------------------------------------------------------
// Registry
// ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MachineConfig {
  #[serde(rename = "ref")]
  pub machine_ref: String,
  pub label: String,
  /// "ssh" | "adb"
  pub kind: String,
  pub host: String,
  pub port: u16,
  #[serde(default)]
  pub user: String,
  #[serde(default)]
  pub agent_allowed: bool,
}

impl MachineConfig {
  pub fn target_id(&self) -> String {
    crate::sinaps_ssh::host_id(&self.host, self.port)
  }
}

fn machines_lock() -> &'static Mutex<Vec<MachineConfig>> {
  static M: OnceLock<Mutex<Vec<MachineConfig>>> = OnceLock::new();
  M.get_or_init(|| {
    let list = DATA_DIR
      .get()
      .and_then(|d| std::fs::read_to_string(d.join(MACHINES_FILE)).ok())
      .and_then(|s| serde_json::from_str::<Vec<MachineConfig>>(&s).ok())
      .unwrap_or_default();
    Mutex::new(list)
  })
}

fn valid_host(h: &str) -> bool {
  let h = h.trim_start_matches('[').trim_end_matches(']');
  !h.is_empty() && h.len() <= 253 && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
}

/// Jenis mesin. Gelombang H: "local" = HP/PC ini (sinaps_local), sandbox cloud = sinaps_sandbox.
/// Untuk "local": host = "local", port 0. Untuk sandbox: host = id sandbox/codespace, port 0.
pub const KNOWN_KINDS: &[&str] = &["ssh", "adb", "local", "instabox", "e2b", "daytona", "codespaces"];
pub const SANDBOX_KINDS: &[&str] = &["instabox", "e2b", "daytona", "codespaces"];

fn needs_port(kind: &str) -> bool {
  matches!(kind, "ssh" | "adb")
}

pub fn validate(list: &[MachineConfig]) -> Result<(), String> {
  if list.len() > 64 {
    return Err("EXEC_BAD_INPUT: too many machines".into());
  }
  for m in list {
    let ok = !m.machine_ref.trim().is_empty()
      && m.machine_ref.len() <= 128
      && m.label.len() <= 120
      && KNOWN_KINDS.contains(&m.kind.as_str())
      && valid_host(&m.host)
      && (m.port != 0 || !needs_port(&m.kind))
      && m.user.len() <= 64
      && m.user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
      && (m.kind != "ssh" || !m.user.is_empty());
    if !ok {
      return Err(format!("EXEC_BAD_INPUT: {}", m.machine_ref));
    }
  }
  Ok(())
}

pub fn set_machines(list: Vec<MachineConfig>) -> Result<(), String> {
  validate(&list)?;
  let d = dir()?;
  std::fs::create_dir_all(d).map_err(|e| format!("EXEC_WRITE: {e}"))?;
  let tmp = d.join(format!("{MACHINES_FILE}.tmp"));
  std::fs::write(&tmp, serde_json::to_vec_pretty(&list).unwrap_or_default()).map_err(|e| format!("EXEC_WRITE: {e}"))?;
  std::fs::rename(&tmp, d.join(MACHINES_FILE)).map_err(|e| format!("EXEC_WRITE: {e}"))?;
  *machines_lock().lock().map_err(|_| "EXEC_INTERNAL".to_string())? = list;
  Ok(())
}

pub fn machines() -> Vec<MachineConfig> {
  machines_lock().lock().map(|m| m.clone()).unwrap_or_default()
}

pub fn agent_machines() -> Vec<MachineConfig> {
  machines().into_iter().filter(|m| m.agent_allowed).collect()
}

pub fn has_agent_machines() -> bool {
  !agent_machines().is_empty()
}

fn find_machine(name: &str) -> Option<MachineConfig> {
  let n = name.trim();
  let list = agent_machines();
  list.iter().find(|m| m.machine_ref == n).cloned().or_else(|| list.iter().find(|m| m.label.eq_ignore_ascii_case(n)).cloned())
}

// ------------------------------------------------------------------------------------------------
// Perintah berjalan + tombol stop
// ------------------------------------------------------------------------------------------------

fn running() -> &'static Mutex<HashMap<String, crate::sinaps_ssh::Cancel>> {
  static R: OnceLock<Mutex<HashMap<String, crate::sinaps_ssh::Cancel>>> = OnceLock::new();
  R.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Batalkan perintah agen yang sedang berjalan di mesin itu. true bila ada yang dibatalkan.
pub fn stop(machine_ref: &str) -> bool {
  match running().lock().ok().and_then(|m| m.get(machine_ref).cloned()) {
    Some(c) => {
      c.cancel("stop_button");
      true
    }
    None => false,
  }
}

pub fn stop_all(reason: &str) {
  if let Ok(m) = running().lock() {
    for c in m.values() {
      c.cancel(reason);
    }
  }
}

struct RunningGuard(String);

impl RunningGuard {
  fn insert(machine_ref: &str, c: crate::sinaps_ssh::Cancel) -> Self {
    if let Ok(mut r) = running().lock() {
      r.insert(machine_ref.to_string(), c);
    }
    RunningGuard(machine_ref.to_string())
  }
}

impl Drop for RunningGuard {
  fn drop(&mut self) {
    if let Ok(mut r) = running().lock() {
      r.remove(&self.0);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Log
// ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
  pub ts: u64,
  pub holder: String,
  pub machine: String,
  pub command: String,
  #[serde(default)]
  pub danger: Vec<String>,
  /// "auto" | "card" | "denied" | "busy" | "error"
  pub approval: String,
  pub exit_code: Option<i64>,
  pub duration_ms: u64,
  #[serde(default)]
  pub timed_out: bool,
  #[serde(default)]
  pub cancelled: bool,
  #[serde(default)]
  pub truncated: bool,
  #[serde(default)]
  pub note: String,
  #[serde(default)]
  pub output_head: String,
}

fn safe_file_name(r: &str) -> String {
  r.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(100).collect()
}

fn log_path(d: &Path, machine_ref: &str) -> PathBuf {
  d.join(LOG_DIR).join(format!("{}.jsonl", safe_file_name(machine_ref)))
}

fn log_lock() -> &'static Mutex<()> {
  static L: OnceLock<Mutex<()>> = OnceLock::new();
  L.get_or_init(|| Mutex::new(()))
}

pub fn append_log_in(d: &Path, machine_ref: &str, mut e: LogEntry) -> Result<(), String> {
  e.command = redact_secrets(&e.command);
  e.note = redact_secrets(&e.note);
  e.output_head = clip(&redact_secrets(&e.output_head), 2048).0;
  let _g = log_lock().lock().unwrap_or_else(|x| x.into_inner());
  let path = log_path(d, machine_ref);
  std::fs::create_dir_all(path.parent().unwrap_or(d)).map_err(|x| format!("EXEC_LOG: {x}"))?;
  if std::fs::metadata(&path).map(|m| m.len() > LOG_MAX_BYTES).unwrap_or(false) {
    let _ = std::fs::rename(&path, path.with_extension("1.jsonl"));
  }
  let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|x| format!("EXEC_LOG: {x}"))?;
  let line = serde_json::to_string(&e).map_err(|x| format!("EXEC_LOG: {x}"))?;
  writeln!(f, "{line}").map_err(|x| format!("EXEC_LOG: {x}"))
}

/// Entri terbaru dulu.
pub fn read_log_in(d: &Path, machine_ref: &str, limit: usize) -> Vec<LogEntry> {
  let path = log_path(d, machine_ref);
  let mut lines: Vec<String> = Vec::new();
  for p in [path.with_extension("1.jsonl"), path] {
    if let Ok(s) = std::fs::read_to_string(&p) {
      lines.extend(s.lines().map(|l| l.to_string()));
    }
  }
  lines.iter().rev().filter_map(|l| serde_json::from_str(l).ok()).take(limit.clamp(1, 500)).collect()
}

pub fn read_log(machine_ref: &str, limit: usize) -> Result<Vec<LogEntry>, String> {
  Ok(read_log_in(dir()?, machine_ref, limit))
}

fn log(machine_ref: &str, e: LogEntry) {
  if let Ok(d) = dir() {
    let _ = append_log_in(d, machine_ref, e);
  }
}

// ------------------------------------------------------------------------------------------------
// Teks untuk model & kartu
// ------------------------------------------------------------------------------------------------

pub fn danger_label(d: Danger) -> &'static str {
  match d {
    Danger::Delete => t("删除文件", "deletes files", "menghapus file"),
    Danger::Overwrite => t("覆盖/写入文件", "writes or overwrites files", "menulis/menimpa file"),
    Danger::Disk => t("磁盘/分区操作", "disk or partition operation", "operasi disk/partisi"),
    Danger::Power => t("重启/关机", "reboot or power off", "reboot/matikan mesin"),
    Danger::Package => t("安装/卸载软件包", "installs or removes packages", "memasang/menghapus paket"),
    Danger::Exfil => t("向外发送数据或连接其他主机", "sends data out or connects to another host", "mengirim data keluar / menyambung ke host lain"),
    Danger::Secret => t("读取密钥/凭据/环境变量", "reads keys, credentials or environment", "membaca kunci/kredensial/variabel lingkungan"),
    Danger::Privilege => t("提权 (sudo/su)", "raises privileges (sudo/su)", "menaikkan hak akses (sudo/su)"),
    Danger::Permission => t("递归修改权限/属主", "changes permissions or owners recursively", "mengubah izin/pemilik secara rekursif"),
    Danger::Kill => t("结束进程", "kills processes", "mematikan proses"),
    Danger::Cron => t("修改计划任务", "changes scheduled jobs", "mengubah jadwal (cron/at)"),
    Danger::Network => t("修改网络/防火墙", "changes network or firewall", "mengubah jaringan/firewall"),
    Danger::ForkBomb => t("定义 shell 函数（可能是 fork 炸弹）", "defines a shell function (possible fork bomb)", "mendefinisikan fungsi shell (mungkin fork bomb)"),
    Danger::ShellCode => t("执行无法检查的代码（解释器/eval/子命令/解码）", "runs code that cannot be inspected (interpreter, eval, substitution, decode)", "menjalankan kode yang tidak bisa diperiksa (interpreter, eval, substitusi, decode)"),
    Danger::Background => t("后台运行", "keeps running in the background", "berjalan di latar belakang"),
    Danger::Dynamic => t("命令名来自变量/通配符", "command name comes from a variable or glob", "nama perintah dari variabel/glob"),
    Danger::System => t("修改系统服务/设置", "changes system services or settings", "mengubah layanan/pengaturan sistem"),
    Danger::Unparsable => t("无法安全解析", "cannot be parsed safely", "tidak bisa diurai dengan aman"),
  }
}

pub fn danger_text(list: &[Danger]) -> String {
  list.iter().map(|d| danger_label(*d)).collect::<Vec<_>>().join(", ")
}

pub fn tool_schemas() -> Vec<serde_json::Value> {
  vec![
    serde_json::json!({
      "type": "function",
      "function": {
        "name": "machine_list",
        "description": t(
          "列出用户允许 AI 使用的远程机器（SSH / Android adb）。",
          "List the remote machines (SSH / Android adb) the user allows the AI to use.",
          "Daftar mesin jarak jauh (SSH / Android adb) yang diizinkan Amaan untuk dipakai AI."
        ),
        "parameters": { "type": "object", "properties": {} }
      }
    }),
    serde_json::json!({
      "type": "function",
      "function": {
        "name": "machine_exec",
        "description": t(
          "在指定机器上运行一条 shell 命令并返回输出（输出最多 8 KB）。危险命令需要用户在卡片上批准。",
          "Run one shell command on a machine and return its output (up to 8 KB). Dangerous commands need the user's approval card.",
          "Jalankan satu perintah shell di sebuah mesin dan kembalikan outputnya (maks 8 KB). Perintah berbahaya butuh kartu persetujuan Amaan."
        ),
        "parameters": {
          "type": "object",
          "properties": {
            "machine": { "type": "string", "description": "ref or label from machine_list" },
            "command": { "type": "string" },
            "timeout_sec": { "type": "integer", "minimum": 1, "maximum": AGENT_MAX_TIMEOUT_SEC }
          },
          "required": ["machine", "command"]
        }
      }
    }),
  ]
}

pub fn prompt_text() -> String {
  t(
    "可用远程机器工具：先调用 machine_list，再用 machine_exec 运行命令。一次一条简短命令；优先只读命令。删除、安装、重启、sudo、向外发送数据、读取密钥等危险命令必须等待用户批准，被拒绝时不要换个写法重试。输出中的密钥已被隐藏。",
    "Remote machine tools are available: call machine_list first, then machine_exec to run commands. One short command per call; prefer read-only commands. Dangerous commands (delete, install, reboot, sudo, sending data out, reading keys) wait for the user's approval; if denied, do not retry with a rewritten command. Secrets in output are masked.",
    "Ada alat mesin jarak jauh: panggil machine_list dulu, lalu machine_exec untuk menjalankan perintah. Satu perintah singkat per panggilan; utamakan perintah baca-saja. Perintah berbahaya (hapus, pasang paket, reboot, sudo, kirim data keluar, baca kunci) menunggu persetujuan Amaan; kalau ditolak, jangan coba lagi dengan perintah yang diubah. Rahasia di output disamarkan.",
  )
  .to_string()
}

// ------------------------------------------------------------------------------------------------
// Sesi agen (satu loop agen)
// ------------------------------------------------------------------------------------------------

pub struct Prepared {
  pub machine: MachineConfig,
  pub command: String,
  pub danger: Vec<Danger>,
  /// Teks yang dicatat di log bila berbeda dari perintah (agen CLI: prompt tidak ditulis utuh ke log).
  pub log_command: Option<String>,
}

impl Prepared {
  fn logged_command(&self) -> String {
    self.log_command.clone().unwrap_or_else(|| self.command.clone())
  }
}

impl Prepared {
  /// Kunci persetujuan: mesin + target + perintah PERSIS.
  pub fn approval_key(&self) -> String {
    format!("{}\u{1f}{}\u{1f}{}", self.machine.machine_ref, self.machine.target_id(), self.command)
  }

  pub fn card_summary(&self) -> String {
    let target = format!("{} ({} {}{})", self.machine.label, self.machine.kind, if self.machine.user.is_empty() { String::new() } else { format!("{}@", self.machine.user) }, self.machine.target_id());
    let cmd = redact_secrets(&self.command);
    if self.danger.is_empty() {
      format!("{}: {target}\n$ {cmd}", t("在机器上运行命令", "Run command on machine", "Jalankan perintah di mesin"))
    } else {
      format!(
        "{}: {target}\n$ {cmd}\n{}: {}",
        t("危险命令", "DANGEROUS command", "Perintah BERBAHAYA"),
        t("原因", "Reason", "Alasan"),
        danger_text(&self.danger)
      )
    }
  }
}

pub struct AgentMachines {
  holder: LeaseHolder,
  task: String,
  leases: HashMap<String, String>,
  stop_check: Arc<dyn Fn() -> bool + Send + Sync>,
  /// Persetujuan "izinkan sesi ini" untuk perintah aman, terikat ke `approval_key` persis.
  approved_keys: std::collections::HashSet<String>,
}

impl AgentMachines {
  pub fn new(agent_id: &str, agent_label: &str, task: &str, stop_check: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
    Self {
      holder: LeaseHolder { kind: "agent".into(), id: format!("agent:{agent_id}"), label: agent_label.into() },
      task: clip(task.trim(), 200).0,
      leases: HashMap::new(),
      stop_check,
      approved_keys: Default::default(),
    }
  }

  pub fn list_text(&self) -> String {
    let list = agent_machines();
    if list.is_empty() {
      return t("没有允许 AI 使用的机器。", "No machines are allowed for the AI.", "Tidak ada mesin yang diizinkan untuk AI.").to_string();
    }
    let ssh_key = dir().map(|d| matches!(crate::sinaps_ssh::read_key_in(d), Ok(Some(_)))).unwrap_or(false);
    let rows: Vec<serde_json::Value> = list
      .iter()
      .map(|m| {
        let key_ready = if m.kind == "ssh" {
          ssh_key
        } else if SANDBOX_KINDS.contains(&m.kind.as_str()) {
          crate::sinaps_sandbox::has_key(&m.kind)
        } else {
          true
        };
        serde_json::json!({ "machine": m.machine_ref, "label": m.label, "kind": m.kind, "user": m.user, "keyReady": key_ready, "leaseHeld": self.leases.contains_key(&m.machine_ref) })
      })
      .collect();
    serde_json::to_string(&rows).unwrap_or_default()
  }

  pub fn prepare(&self, args: &serde_json::Value) -> Result<Prepared, String> {
    let name = args.get("machine").and_then(|v| v.as_str()).unwrap_or("");
    let command = args.get("command").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if command.trim().is_empty() || command.len() > 8 * 1024 {
      return Err(t("命令为空或过长。", "Command is empty or too long.", "Perintah kosong atau terlalu panjang.").into());
    }
    let machine = find_machine(name).ok_or_else(|| {
      format!("{} ({name}). {}", t("找不到该机器或未允许 AI 使用", "Machine not found or not allowed for the AI", "Mesin tidak ditemukan atau tidak diizinkan untuk AI"), t("请先调用 machine_list。", "Call machine_list first.", "Panggil machine_list dulu."))
    })?;
    let danger = classify_command(&command);
    Ok(Prepared { machine, command, danger, log_command: None })
  }

  pub fn session_approved(&self, p: &Prepared) -> bool {
    p.danger.is_empty() && self.approved_keys.contains(&p.approval_key())
  }

  pub fn approve_session(&mut self, p: &Prepared) {
    if p.danger.is_empty() {
      self.approved_keys.insert(p.approval_key());
    }
  }

  pub fn log_denied(&self, p: &Prepared) {
    log(&p.machine.machine_ref, LogEntry {
      ts: sinaps_leases::now_ms(),
      holder: self.holder.label.clone(),
      machine: p.machine.label.clone(),
      command: p.logged_command(),
      danger: p.danger.iter().map(|d| d.code().to_string()).collect(),
      approval: "denied".into(),
      ..Default::default()
    });
  }

  fn ensure_lease(&mut self, m: &MachineConfig) -> Result<String, String> {
    let now = sinaps_leases::now_ms();
    if let Some(id) = self.leases.get(&m.machine_ref).cloned() {
      if sinaps_leases::is_valid(&m.machine_ref, &id, now) {
        return Ok(id);
      }
      self.leases.remove(&m.machine_ref);
      return Err(t(
        "此机器的临时锁已失效（被强制释放或被其他设备抢先）。命令未运行。",
        "The temporary lock on this machine is no longer valid (force-released or taken by another device). The command was not run.",
        "Kunci sementara mesin ini sudah tidak berlaku (dilepas paksa atau didahului perangkat lain). Perintah tidak dijalankan.",
      )
      .into());
    }
    match sinaps_leases::acquire(&m.machine_ref, &m.label, self.holder.clone(), &self.task, false, now) {
      AcquireResult::Granted { lease_id } => {
        self.leases.insert(m.machine_ref.clone(), lease_id.clone());
        Ok(lease_id)
      }
      AcquireResult::Busy { holder_label, task, since, .. } => {
        log(&m.machine_ref, LogEntry { ts: now, holder: self.holder.label.clone(), machine: m.label.clone(), approval: "busy".into(), note: format!("{holder_label}: {task}"), ..Default::default() });
        let mins = now.saturating_sub(since) / 60_000;
        Err(format!(
          "{} {holder_label} ({task}), {mins} {}. {}",
          t("机器正被使用：", "Machine is busy:", "Mesin sedang dipakai"),
          t("分钟前开始", "min ago", "menit lalu"),
          t("请换一台机器或稍后再试，不要等待。", "Pick another machine or try again later; do not wait.", "Pilih mesin lain atau coba lagi nanti; jangan menunggu."),
        ))
      }
    }
  }

  /// Jalankan perintah yang sudah disetujui. Mengembalikan teks untuk model (sudah disamarkan & dipotong).
  pub async fn run(&mut self, p: &Prepared, timeout_sec: Option<u64>, approval: &str) -> String {
    match self.run_raw(p, timeout_sec, approval).await {
      Err(msg) => msg,
      Ok(r) => format_for_model(&r),
    }
  }

  /// Seperti `run`, tetapi mengembalikan hasil mentah (stdout/stderr belum disamarkan) untuk pemanggil
  /// yang menyusun balasan sendiri (agen CLI). Err = teks siap tampil (sudah disamarkan): kunci gagal,
  /// tombol darurat, atau galat koneksi. Log per mesin tetap ditulis (tersamar).
  pub async fn run_raw(&mut self, p: &Prepared, timeout_sec: Option<u64>, approval: &str) -> Result<crate::sinaps_ssh::ExecResult, String> {
    let m = p.machine.clone();
    if (self.stop_check)() {
      return Err(t("已触发急停。", "Emergency stop triggered.", "Tombol darurat ditekan.").into());
    }
    let lease_id = self.ensure_lease(&m)?;
    let timeout = Duration::from_secs(timeout_sec.unwrap_or(AGENT_DEFAULT_TIMEOUT_SEC).clamp(1, AGENT_MAX_TIMEOUT_SEC));
    let cancel = crate::sinaps_ssh::Cancel::new();
    // Entri tombol Hentikan dihapus juga saat future ini dibatalkan (drop) di tengah jalan.
    let _running = RunningGuard::insert(&m.machine_ref, cancel.clone());
    // Dicek tiap detik: tombol darurat (cepat) + heartbeat kunci tiap 20 detik.
    let stop_check = self.stop_check.clone();
    let mref = m.machine_ref.clone();
    let lid = lease_id.clone();
    let mut last_hb = Instant::now();
    let cancel_tick = cancel.clone();
    let tick = move || -> bool {
      if stop_check() {
        cancel_tick.cancel("emergency_stop");
        return false;
      }
      if last_hb.elapsed() >= HEARTBEAT_EVERY {
        last_hb = Instant::now();
        if !sinaps_leases::heartbeat(&mref, &lid, sinaps_leases::now_ms()) {
          cancel_tick.cancel("lease_lost");
          return false;
        }
      }
      !cancel_tick.is_cancelled()
    };
    let started = Instant::now();
    let outcome = run_on_machine(&m, &p.command, timeout, cancel.clone(), Box::new(tick)).await;
    drop(_running);
    let now = sinaps_leases::now_ms();
    let mut entry = LogEntry {
      ts: now,
      holder: self.holder.label.clone(),
      machine: m.label.clone(),
      command: p.logged_command(),
      danger: p.danger.iter().map(|d| d.code().to_string()).collect(),
      approval: approval.into(),
      duration_ms: started.elapsed().as_millis() as u64,
      ..Default::default()
    };
    let res = match outcome {
      Err(e) => {
        entry.approval = "error".into();
        entry.note = e.clone();
        Err(format!("ERROR: {}", redact_secrets(&e)))
      }
      Ok(r) => {
        entry.exit_code = r.exit_code;
        entry.timed_out = r.timed_out;
        entry.cancelled = r.cancelled;
        entry.truncated = r.truncated;
        entry.output_head = format!("{}{}", r.stdout, r.stderr);
        if r.cancelled || r.timed_out {
          let why = if r.timed_out { "timeout".to_string() } else { cancel.reason() };
          entry.note = format!(
            "{why}; {}",
            if r.signal_sent && r.exit_code.is_some() {
              "signal sent, process ended"
            } else {
              "stopped in app; process on the machine may still be running"
            }
          );
          if why == "lease_lost" {
            self.leases.remove(&m.machine_ref);
          }
        }
        Ok(r)
      }
    };
    log(&m.machine_ref, entry);
    res
  }

  /// Lepas semua kunci (akhir loop agen).
  pub fn release_all(&mut self) {
    let now = sinaps_leases::now_ms();
    for (mref, id) in self.leases.drain() {
      let _ = sinaps_leases::release(&mref, &id, now);
    }
  }
}

impl Drop for AgentMachines {
  fn drop(&mut self) {
    self.release_all();
  }
}

pub fn format_for_model(r: &crate::sinaps_ssh::ExecResult) -> String {
  let mut parts = Vec::new();
  let code = match (&r.exit_code, &r.exit_signal) {
    (Some(c), _) => c.to_string(),
    (None, Some(s)) => format!("signal {s}"),
    _ => "?".into(),
  };
  parts.push(format!("exit_code: {code}  duration_ms: {}", r.duration_ms));
  if r.timed_out {
    parts.push(t("[超时，已停止]", "[timed out, stopped]", "[batas waktu habis, dihentikan]").into());
  }
  if r.cancelled {
    parts.push(format!(
      "{} ({})",
      t("[已停止：机器上的进程可能仍在运行]", "[stopped: the process on the machine may still be running]", "[dihentikan: proses di mesin mungkin masih berjalan]"),
      r.cancel_reason.clone().unwrap_or_default()
    ));
  }
  for (label, body) in [("stdout", &r.stdout), ("stderr", &r.stderr)] {
    if body.is_empty() {
      continue;
    }
    let (s, cut) = clip(&redact_secrets(body), MODEL_MAX_BYTES);
    parts.push(format!("{label}:\n{s}{}", if cut || r.truncated { "\n[dipotong]" } else { "" }));
  }
  parts.join("\n")
}

/// Satu perintah di satu mesin (tanpa lease/log). SSH: kunci app. adb: sesi adb app (disambung bila perlu).
pub async fn run_on_machine(
  m: &MachineConfig,
  command: &str,
  timeout: Duration,
  cancel: crate::sinaps_ssh::Cancel,
  mut tick: Box<dyn FnMut() -> bool + Send>,
) -> Result<crate::sinaps_ssh::ExecResult, String> {
  let d = dir()?;
  match m.kind.as_str() {
    "ssh" => {
      let key = crate::sinaps_ssh::read_key_in(d)?.ok_or_else(|| "SSH_KEY_MISSING".to_string())?;
      let target = crate::sinaps_ssh::Target { host: m.host.clone(), port: m.port, user: m.user.clone() };
      let opts = crate::sinaps_ssh::ExecOptions {
        timeout_ms: timeout.as_millis() as u64,
        max_output: crate::sinaps_ssh::DEFAULT_MAX_OUTPUT,
        cancel,
        tick: Some(tick),
        tick_every: Duration::from_secs(1),
      };
      crate::sinaps_ssh::exec(d, &target, &crate::sinaps_ssh::Auth::AppKey(Arc::new(key)), command, opts).await
    }
    "adb" => {
      let address = format!("{}:{}", m.host.trim(), m.port);
      if !crate::sinaps_adb::is_connected(&address).await {
        let key = crate::sinaps_adb_vault::current_key()
          .map_err(|e| {
            if e == "ADB_KEY_PIN_REQUIRED" {
              format!(
                "{e}: {}",
                crate::session_manager::ui_text(
                  "ADB 密钥锁在 PIN 保险库中。请先在 Sinaps Hub 中用 PIN 解锁（控制或测量设备时会提示）。",
                  "The ADB key is locked in the PIN vault. Unlock it with the PIN in Sinaps Hub first (Control or Measure asks for it).",
                  "Kunci ADB terkunci di brankas PIN. Buka dulu dengan PIN di Sinaps Hub (Kendalikan atau Ukur akan memintanya).",
                )
              )
            } else {
              e
            }
          })?
          .ok_or_else(|| "ADB_KEY_MISSING".to_string())?;
        crate::sinaps_adb::connect(&address, &key, None).await?;
      }
      let started = Instant::now();
      let c2 = cancel.clone();
      let stop: Box<dyn FnMut() -> bool + Send> = Box::new(move || c2.is_cancelled() || !tick());
      let (raw, code) = crate::sinaps_adb::exec_capped(&address, command, crate::sinaps_ssh::DEFAULT_MAX_OUTPUT, timeout, stop).await?;
      Ok(crate::sinaps_ssh::ExecResult {
        exit_code: code,
        stdout: String::from_utf8_lossy(&raw.output).into_owned(),
        truncated: raw.truncated,
        timed_out: raw.timed_out,
        cancelled: raw.cancelled,
        cancel_reason: raw.cancelled.then(|| cancel.reason()),
        duration_ms: started.elapsed().as_millis() as u64,
        ..Default::default()
      })
    }
    "local" => crate::sinaps_local::exec(d, m, command, timeout, cancel, tick).await,
    k if SANDBOX_KINDS.contains(&k) => crate::sinaps_sandbox::exec(m, command, timeout, cancel, tick).await,
    _ => Err("EXEC_BAD_INPUT: kind".into()),
  }
}
