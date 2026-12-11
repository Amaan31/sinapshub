//! Sinaps Hub Gelombang H: mesin "HP ini / PC ini" (kind = "local").
//!
//! Pilihan (lihat laporan W2 Gelombang H):
//! - Android: shell bawaan `/system/bin/sh` (+ toybox) di sandbox app. Tidak perlu memasang apa pun,
//!   tapi hanya perintah dasar Android; tidak ada apt/Ubuntu. Untuk Ubuntu/CLI (OpenCode dll.) pakai
//!   Termux lewat SSH 127.0.0.1:8022 (mesin "ssh" biasa, kunci SSH app).
//! - Linux/macOS: `/bin/sh -c`.
//! - Windows: `cmd.exe /D /S /C` (selalu ada, mulai cepat, tanpa profil PowerShell/kebijakan eksekusi).
//!
//! Aturan sama dengan cabang ssh/adb di `sinaps_exec::run_on_machine`: batas waktu, `cancel` dicek
//! tiap 200 ms, `tick()` (heartbeat kunci sementara) tiap ~1 dtk, output dibatasi
//! `DEFAULT_MAX_OUTPUT` per stream (sisanya tetap dibaca lalu dibuang). Proses jalan di process group
//! sendiri; berhenti = TERM ke seluruh grup, 2 dtk kemudian KILL (Windows: `taskkill /T /F`).
//! Folder kerja = `<data app>/machines/local-home` (HOME). Variabel lingkungan yang namanya mirip
//! rahasia (KEY/TOKEN/SECRET/PASSWORD/AUTH/COOKIE/SESSION/...) TIDAK diwariskan.
//!
//! Terminal interaktif: unix memakai PTY (`openpty`, sesi baru + terminal pengendali); kalau PTY
//! gagal, atau di Windows (ConPTY belum dipakai), memakai pipa dengan gema lokal per baris.
use crate::sinaps_ssh::{Cancel, ExecResult, ShellEvent, ShellSink};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

pub const HOME_REL: &str = "machines/local-home";
pub const MAX_LOCAL_SHELLS: usize = 4;
const CANCEL_POLL: Duration = Duration::from_millis(200);
const KILL_GRACE: Duration = Duration::from_secs(2);

#[cfg(target_os = "android")]
pub const SHELL: &str = "/system/bin/sh";
#[cfg(all(unix, not(target_os = "android")))]
pub const SHELL: &str = "/bin/sh";
#[cfg(windows)]
pub const SHELL: &str = "cmd.exe";

/// Folder kerja mesin lokal (dibuat bila belum ada) + subfolder `.tmp` untuk TMPDIR (Android tidak punya /tmp).
pub fn ensure_home(data_dir: &Path) -> Result<PathBuf, String> {
  let home = data_dir.join(HOME_REL);
  std::fs::create_dir_all(home.join(".tmp")).map_err(|e| format!("LOCAL_HOME: {e}"))?;
  Ok(home)
}

// ------------------------------------------------------------------------------------------------
// Lingkungan bersih
// ------------------------------------------------------------------------------------------------

const SECRET_PARTS: &[&str] = &[
  "KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "PASSPHRASE", "_PASS", "PASS_", "CREDENTIAL", "AUTH", "PRIVATE", "BEARER",
  "SESSION", "COOKIE", "SIGNATURE", "CERT", "DSN", "DATABASE_URL", "CONN_STR", "CONNECTION_STRING", "WEBHOOK", "SALT",
  "IBAN", "SSN", "WALLET", "MNEMONIC", "SEED",
];
/// Variabel yang tidak boleh diwariskan walau namanya tidak tampak rahasia.
const DROP_EXACT: &[&str] = &["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "HISTFILE", "PROMPT_COMMAND", "BASH_ENV", "ENV"];

pub fn is_secret_env(name: &str) -> bool {
  let n = name.to_ascii_uppercase();
  if n == "PASS" || DROP_EXACT.contains(&n.as_str()) {
    return true;
  }
  SECRET_PARTS.iter().any(|p| n.contains(p))
}

/// Lingkungan untuk proses lokal: warisan tanpa rahasia, lalu HOME/PWD/TMPDIR diarahkan ke folder kerja.
pub fn build_env<I: IntoIterator<Item = (String, String)>>(inherited: I, home: &Path, term: Option<&str>) -> Vec<(String, String)> {
  let mut out: Vec<(String, String)> = inherited
    .into_iter()
    .filter(|(k, _)| !k.is_empty() && !is_secret_env(k))
    .filter(|(k, _)| !matches!(k.to_ascii_uppercase().as_str(), "HOME" | "PWD" | "OLDPWD" | "TMPDIR" | "TEMP" | "TMP" | "TERM" | "USERPROFILE"))
    .collect();
  let h = home.to_string_lossy().into_owned();
  let tmp = home.join(".tmp").to_string_lossy().into_owned();
  out.push(("HOME".into(), h.clone()));
  out.push(("PWD".into(), h.clone()));
  out.push(("TMPDIR".into(), tmp.clone()));
  if cfg!(windows) {
    out.push(("USERPROFILE".into(), h));
    out.push(("TEMP".into(), tmp.clone()));
    out.push(("TMP".into(), tmp));
  }
  if !out.iter().any(|(k, _)| k.eq_ignore_ascii_case("PATH")) {
    out.push(("PATH".into(), default_path().into()));
  }
  if let Some(t) = term {
    out.push(("TERM".into(), t.into()));
  }
  out
}

fn default_path() -> &'static str {
  if cfg!(target_os = "android") {
    "/product/bin:/apex/com.android.runtime/bin:/apex/com.android.art/bin:/system_ext/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin:/vendor/xbin"
  } else if cfg!(windows) {
    "C:\\Windows\\System32;C:\\Windows"
  } else {
    "/usr/local/bin:/usr/bin:/bin"
  }
}

// ------------------------------------------------------------------------------------------------
// exec sekali jalan
// ------------------------------------------------------------------------------------------------

fn push_capped(buf: &mut Vec<u8>, data: &[u8], cap: usize, truncated: &mut bool) {
  let room = cap.saturating_sub(buf.len());
  if data.len() > room {
    *truncated = true;
  }
  buf.extend_from_slice(&data[..data.len().min(room)]);
}

type Captured = Arc<Mutex<(Vec<u8>, bool)>>;

/// Baca satu stream sampai habis; simpan paling banyak `cap` byte di `out` (bisa dibaca walau tugas
/// dibatalkan, mis. pipa masih dipegang proses latar).
async fn drain<R: AsyncRead + Unpin>(mut r: R, cap: usize, out: Captured) {
  let mut chunk = vec![0u8; 8192];
  loop {
    match r.read(&mut chunk).await {
      Ok(0) | Err(_) => break,
      Ok(n) => {
        if let Ok(mut g) = out.lock() {
          let (buf, cut) = &mut *g;
          push_capped(buf, &chunk[..n], cap, cut);
        }
      }
    }
  }
}

fn build_command(home: &Path, command: &str) -> tokio::process::Command {
  #[cfg(unix)]
  let mut c = {
    let mut c = tokio::process::Command::new(SHELL);
    c.arg("-c").arg(command);
    // Grup proses sendiri supaya TERM/KILL mengenai anak-cucunya juga.
    c.process_group(0);
    c
  };
  #[cfg(windows)]
  let mut c = {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    let mut c = tokio::process::Command::new(SHELL);
    // /S + kutip luar: cmd.exe mengambil teks di antara kutip pertama dan terakhir apa adanya.
    c.raw_arg(format!("/D /S /C \"{command}\""));
    c.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    c
  };
  c.env_clear();
  c.envs(build_env(std::env::vars(), home, None));
  c.current_dir(home);
  c.stdin(std::process::Stdio::null());
  c.stdout(std::process::Stdio::piped());
  c.stderr(std::process::Stdio::piped());
  c.kill_on_drop(true);
  c
}

/// Kirim sinyal ke seluruh grup proses. true = sinyal terkirim.
#[cfg(unix)]
fn signal_group(pid: u32, sig: libc::c_int) -> bool {
  let pid = pid as libc::pid_t;
  if pid <= 0 {
    return false;
  }
  // SAFETY: kill(2) dengan pid negatif = grup proses yang dibuat oleh process_group(0)/setsid untuk anak ini.
  unsafe { libc::kill(-pid, sig) == 0 }
}

#[cfg(windows)]
fn kill_tree(pid: u32) -> bool {
  std::process::Command::new("taskkill")
    .args(["/T", "/F", "/PID", &pid.to_string()])
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null())
    .status()
    .map(|s| s.success())
    .unwrap_or(false)
}

#[cfg(unix)]
fn signal_name(sig: i32) -> String {
  match sig {
    1 => "HUP".into(),
    2 => "INT".into(),
    3 => "QUIT".into(),
    6 => "ABRT".into(),
    9 => "KILL".into(),
    13 => "PIPE".into(),
    15 => "TERM".into(),
    n => n.to_string(),
  }
}

fn fill_status(res: &mut ExecResult, st: &std::process::ExitStatus) {
  res.exit_code = st.code().map(i64::from);
  #[cfg(unix)]
  {
    use std::os::unix::process::ExitStatusExt;
    if let Some(s) = st.signal() {
      res.exit_signal = Some(signal_name(s));
    }
  }
}

/// Inti exec (tanpa Tauri, dipakai unit test). `max_output` per stream.
pub async fn run_command(
  home: &Path,
  command: &str,
  timeout: Duration,
  max_output: usize,
  cancel: Cancel,
  mut tick: Box<dyn FnMut() -> bool + Send>,
  tick_every: Duration,
) -> Result<ExecResult, String> {
  let start = Instant::now();
  let mut child = build_command(home, command).spawn().map_err(|e| format!("LOCAL_SPAWN_FAILED: {e}"))?;
  let pid = child.id().unwrap_or(0);
  let out_buf: Captured = Arc::default();
  let err_buf: Captured = Arc::default();
  let out_task = child.stdout.take().map(|s| tokio::spawn(drain(s, max_output, out_buf.clone())));
  let err_task = child.stderr.take().map(|s| tokio::spawn(drain(s, max_output, err_buf.clone())));
  let mut res = ExecResult::default();
  let deadline = tokio::time::Instant::now() + timeout.max(Duration::from_millis(1));
  let mut poll = tokio::time::interval(CANCEL_POLL);
  poll.tick().await;
  let mut next_tick = Instant::now() + tick_every;
  let mut stop: Option<&'static str> = None;
  let mut status: Option<std::process::ExitStatus> = None;
  if cancel.is_cancelled() {
    stop = Some("cancel");
  }
  while stop.is_none() {
    tokio::select! {
      st = child.wait() => {
        status = Some(st.map_err(|e| format!("LOCAL_WAIT_FAILED: {e}"))?);
        break;
      }
      _ = tokio::time::sleep_until(deadline) => { stop = Some("timeout"); }
      _ = poll.tick() => {
        if cancel.is_cancelled() {
          stop = Some("cancel");
        } else if Instant::now() >= next_tick {
          next_tick = Instant::now() + tick_every;
          if !tick() {
            cancel.cancel("lease_lost");
            stop = Some("cancel");
          }
        }
      }
    }
  }
  if let Some(kind) = stop {
    if kind == "timeout" {
      res.timed_out = true;
    } else {
      res.cancelled = true;
      res.cancel_reason = Some(cancel.reason());
    }
    #[cfg(unix)]
    {
      res.signal_sent = signal_group(pid, libc::SIGTERM);
      match tokio::time::timeout(KILL_GRACE, child.wait()).await {
        Ok(Ok(st)) => status = Some(st),
        _ => {
          signal_group(pid, libc::SIGKILL);
          let _ = child.start_kill();
          status = tokio::time::timeout(Duration::from_secs(2), child.wait()).await.ok().and_then(|r| r.ok());
        }
      }
      // Cucu yang masih hidup di grup yang sama: KILL juga (tidak dihitung sebagai galat).
      signal_group(pid, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
      res.signal_sent = kill_tree(pid);
      let _ = child.start_kill();
      status = tokio::time::timeout(KILL_GRACE, child.wait()).await.ok().and_then(|r| r.ok());
    }
  }
  if let Some(st) = &status {
    fill_status(&mut res, st);
  }
  // Pipa bisa tetap terbuka oleh proses latar (mis. `sleep 100 &`); jangan menunggu lama.
  let grace = if stop.is_some() { Duration::from_millis(500) } else { Duration::from_secs(2) };
  for task in [out_task, err_task].into_iter().flatten() {
    let abort = task.abort_handle();
    if tokio::time::timeout(grace, task).await.is_err() {
      abort.abort();
    }
  }
  for (buf, is_out) in [(&out_buf, true), (&err_buf, false)] {
    let (bytes, cut) = buf.lock().map(|g| (g.0.clone(), g.1)).unwrap_or_default();
    res.truncated |= cut;
    let s = String::from_utf8_lossy(&bytes).into_owned();
    if is_out {
      res.stdout = s;
    } else {
      res.stderr = s;
    }
  }
  res.duration_ms = start.elapsed().as_millis() as u64;
  Ok(res)
}

/// Satu perintah di perangkat ini. Kontrak sama dengan cabang ssh/adb di `sinaps_exec::run_on_machine`.
pub async fn exec(
  data_dir: &Path,
  m: &crate::sinaps_exec::MachineConfig,
  command: &str,
  timeout: Duration,
  cancel: Cancel,
  tick: Box<dyn FnMut() -> bool + Send>,
) -> Result<ExecResult, String> {
  if m.kind != "local" {
    return Err("EXEC_BAD_INPUT: kind".into());
  }
  let home = ensure_home(data_dir)?;
  run_command(&home, command, timeout, crate::sinaps_ssh::DEFAULT_MAX_OUTPUT, cancel, tick, Duration::from_secs(1)).await
}

// ------------------------------------------------------------------------------------------------
// Terminal interaktif lokal
// ------------------------------------------------------------------------------------------------

struct LocalShell {
  write: Box<dyn Fn(Vec<u8>) -> Result<(), String> + Send + Sync>,
  resize: Box<dyn Fn(u16, u16) + Send + Sync>,
  close: Box<dyn Fn() + Send + Sync>,
}

fn shells() -> &'static Mutex<HashMap<String, Arc<LocalShell>>> {
  static S: OnceLock<Mutex<HashMap<String, Arc<LocalShell>>>> = OnceLock::new();
  S.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn shell_count() -> usize {
  shells().lock().map(|m| m.len()).unwrap_or(0)
}

fn get_shell(id: &str) -> Result<Arc<LocalShell>, String> {
  shells().lock().map_err(|_| "SSH_INTERNAL".to_string())?.get(id).cloned().ok_or_else(|| "SSH_SESSION_NOT_FOUND".to_string())
}

fn remove_shell(id: &str) {
  if let Ok(mut m) = shells().lock() {
    m.remove(id);
  }
}

#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedShell {
  pub session_id: String,
  /// true = PTY asli (warna, resize, Ctrl+C). false = mode pipa (gema lokal per baris).
  pub pty: bool,
}

/// Buka shell lokal interaktif. Event sama dengan terminal SSH (`ShellEvent`), id sesi = uuid.
pub fn open_shell(data_dir: &Path, cols: u32, rows: u32, sink: ShellSink) -> Result<OpenedShell, String> {
  if shell_count() >= MAX_LOCAL_SHELLS {
    return Err("SSH_TOO_MANY_SESSIONS".into());
  }
  let home = ensure_home(data_dir)?;
  let id = uuid::Uuid::new_v4().simple().to_string();
  #[cfg(unix)]
  {
    let cols = cols.clamp(2, 1000) as u16;
    let rows = rows.clamp(2, 500) as u16;
    match pty::open(&home, &id, cols, rows, sink.clone()) {
      Ok(sh) => {
        shells().lock().map_err(|_| "SSH_INTERNAL".to_string())?.insert(id.clone(), Arc::new(sh));
        pty::start_reader(&id);
        return Ok(OpenedShell { session_id: id, pty: true });
      }
      Err(e) => {
        sink(ShellEvent::Data { session_id: id.clone(), data: format!("[PTY tidak tersedia ({e}); memakai mode pipa]\r\n").into_bytes() });
      }
    }
  }
  #[cfg(not(unix))]
  let _ = (cols, rows);
  let sh = pipe::open(&home, &id, sink)?;
  shells().lock().map_err(|_| "SSH_INTERNAL".to_string())?.insert(id.clone(), Arc::new(sh));
  Ok(OpenedShell { session_id: id, pty: false })
}

pub fn shell_write(session_id: &str, data: Vec<u8>) -> Result<(), String> {
  if data.len() > 64 * 1024 {
    return Err("SSH_BAD_INPUT: too much input".into());
  }
  (get_shell(session_id)?.write)(data)
}

pub fn shell_resize(session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
  (get_shell(session_id)?.resize)(cols.clamp(2, 1000) as u16, rows.clamp(2, 500) as u16);
  Ok(())
}

pub fn shell_close(session_id: &str) -> Result<(), String> {
  (get_shell(session_id)?.close)();
  Ok(())
}

#[cfg(unix)]
mod pty {
  use super::*;
  use std::fs::File;
  use std::io::{Read, Write};
  use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
  use std::os::unix::process::CommandExt;

  struct Pending {
    reader: File,
    child: std::process::Child,
    sink: ShellSink,
  }

  fn pending() -> &'static Mutex<HashMap<String, Pending>> {
    static P: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
  }

  fn cloexec(fd: RawFd) {
    // SAFETY: fcntl pada fd milik kita.
    unsafe {
      let flags = libc::fcntl(fd, libc::F_GETFD);
      if flags >= 0 {
        libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
      }
    }
  }

  fn set_winsize(fd: RawFd, cols: u16, rows: u16) {
    let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: ioctl TIOCSWINSZ dengan pointer ke winsize yang valid.
    unsafe {
      libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws as *const libc::winsize);
    }
  }

  pub(super) fn open(home: &Path, id: &str, cols: u16, rows: u16, sink: ShellSink) -> Result<LocalShell, String> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let mut ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: openpty menulis dua fd baru; nama & termios = NULL (bawaan), winsize valid.
    let rc = unsafe {
      libc::openpty(&mut master, &mut slave, std::ptr::null_mut::<libc::c_char>(), std::ptr::null_mut::<libc::termios>(), &mut ws)
    };
    if rc != 0 || master < 0 || slave < 0 {
      return Err(format!("openpty: {}", std::io::Error::last_os_error()));
    }
    // SAFETY: fd baru dari openpty, dimiliki tepat satu kali di sini.
    let master = unsafe { File::from_raw_fd(master) };
    let slave = unsafe { OwnedFd::from_raw_fd(slave) };
    cloexec(master.as_raw_fd());
    cloexec(slave.as_raw_fd());
    let stdin_fd = slave.try_clone().map_err(|e| format!("dup: {e}"))?;
    let stdout_fd = slave.try_clone().map_err(|e| format!("dup: {e}"))?;
    let mut cmd = std::process::Command::new(SHELL);
    cmd.env_clear()
      .envs(build_env(std::env::vars(), home, Some("xterm-256color")))
      .current_dir(home)
      .stdin(std::process::Stdio::from(stdin_fd))
      .stdout(std::process::Stdio::from(stdout_fd))
      .stderr(std::process::Stdio::from(slave));
    // SAFETY: setsid dan ioctl(TIOCSCTTY) aman dipanggil setelah fork (async-signal-safe).
    unsafe {
      cmd.pre_exec(|| {
        if libc::setsid() < 0 {
          return Err(std::io::Error::last_os_error());
        }
        if libc::ioctl(0, libc::TIOCSCTTY as _, 0 as libc::c_int) < 0 {
          return Err(std::io::Error::last_os_error());
        }
        Ok(())
      });
    }
    let child = cmd.spawn().map_err(|e| format!("spawn: {e}"))?;
    let pid = child.id();
    let reader = master.try_clone().map_err(|e| format!("dup: {e}"))?;
    let writer = Arc::new(Mutex::new(master));
    pending().lock().map_err(|_| "SSH_INTERNAL".to_string())?.insert(id.to_string(), Pending { reader, child, sink });
    let w2 = writer.clone();
    Ok(LocalShell {
      write: Box::new(move |data| {
        let mut f = writer.lock().map_err(|_| "SSH_INTERNAL".to_string())?;
        f.write_all(&data).map_err(|_| "SSH_SESSION_NOT_FOUND".to_string())
      }),
      resize: Box::new(move |c, r| {
        if let Ok(f) = w2.lock() {
          set_winsize(f.as_raw_fd(), c, r);
        }
      }),
      close: Box::new(move || {
        signal_group(pid, libc::SIGHUP);
        std::thread::spawn(move || {
          std::thread::sleep(Duration::from_secs(1));
          signal_group(pid, libc::SIGKILL);
        });
      }),
    })
  }

  /// Baca output PTY di thread sendiri sampai shell keluar (EIO/EOF), lalu kirim Closed.
  pub(super) fn start_reader(id: &str) {
    let Some(Pending { mut reader, mut child, sink }) = pending().lock().ok().and_then(|mut m| m.remove(id)) else { return };
    let sid = id.to_string();
    std::thread::spawn(move || {
      let mut buf = vec![0u8; 8192];
      loop {
        match reader.read(&mut buf) {
          Ok(0) => break,
          Ok(n) => sink(ShellEvent::Data { session_id: sid.clone(), data: buf[..n].to_vec() }),
          Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
          Err(_) => break,
        }
      }
      let reason = match child.wait() {
        Ok(st) => match (st.code(), std::os::unix::process::ExitStatusExt::signal(&st)) {
          (Some(c), _) => format!("exit {c}"),
          (None, Some(s)) => format!("signal {}", signal_name(s)),
          _ => "closed".into(),
        },
        Err(_) => "closed".into(),
      };
      // Sisa proses di grup (mis. job latar) ikut dihentikan saat shell keluar.
      signal_group(child.id(), libc::SIGKILL);
      remove_shell(&sid);
      sink(ShellEvent::Closed { session_id: sid, reason });
    });
  }
}

/// Mode pipa (Windows, atau unix saat PTY gagal): tanpa PTY, jadi tidak ada gema/editing dari shell.
/// App menggema baris sendiri, Enter mengirim baris, Backspace menghapus, Ctrl+C membuang baris.
pub mod pipe {
  use super::*;

  /// Olah ketikan xterm untuk mode pipa. Mengembalikan (data ke shell, gema ke layar).
  pub fn pipe_input(line: &mut Vec<u8>, data: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let mut to_shell = Vec::new();
    let mut echo = Vec::new();
    let mut i = 0;
    while i < data.len() {
      let b = data[i];
      match b {
        b'\r' | b'\n' => {
          to_shell.extend_from_slice(line);
          to_shell.extend_from_slice(if cfg!(windows) { b"\r\n" } else { b"\n" });
          line.clear();
          echo.extend_from_slice(b"\r\n");
          if b == b'\r' && data.get(i + 1) == Some(&b'\n') {
            i += 1;
          }
        }
        0x7f | 0x08 => {
          if !line.is_empty() {
            // Hapus satu karakter utuh: byte lanjutan UTF-8 (10xxxxxx) lalu byte awalnya.
            while let Some(c) = line.pop() {
              if (c & 0xC0) != 0x80 {
                break;
              }
            }
            echo.extend_from_slice(b"\x08 \x08");
          }
        }
        0x03 => {
          line.clear();
          echo.extend_from_slice(b"^C\r\n");
        }
        0x1b => {
          // Lewati urutan escape (panah dll.): mode pipa tidak mendukung riwayat/kursor.
          if data.get(i + 1) == Some(&b'[') {
            i += 2;
            while i < data.len() && !(0x40..=0x7e).contains(&data[i]) {
              i += 1;
            }
          }
        }
        b'\t' => {
          line.push(b'\t');
          echo.push(b' ');
        }
        c if c < 0x20 => {}
        c => {
          line.push(c);
          echo.push(c);
        }
      }
      i += 1;
    }
    (to_shell, echo)
  }

  /// xterm butuh CRLF; output shell lewat pipa hanya LF.
  pub fn lf_to_crlf(data: &[u8], prev_cr: &mut bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 16);
    for &b in data {
      if b == b'\n' && !*prev_cr {
        out.push(b'\r');
      }
      out.push(b);
      *prev_cr = b == b'\r';
    }
    out
  }

  pub(super) fn open(home: &Path, id: &str, sink: ShellSink) -> Result<LocalShell, String> {
    let rt = tokio::runtime::Handle::try_current().map_err(|_| "LOCAL_NO_RUNTIME".to_string())?;
    let _guard = rt.enter();
    let mut cmd = tokio::process::Command::new(SHELL);
    #[cfg(unix)]
    {
      cmd.arg("-i");
      cmd.process_group(0);
    }
    #[cfg(windows)]
    {
      const CREATE_NO_WINDOW: u32 = 0x0800_0000;
      cmd.arg("/D");
      cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.env_clear()
      .envs(build_env(std::env::vars(), home, Some("dumb")))
      .current_dir(home)
      .stdin(std::process::Stdio::piped())
      .stdout(std::process::Stdio::piped())
      .stderr(std::process::Stdio::piped())
      .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("LOCAL_SPAWN_FAILED: {e}"))?;
    let pid = child.id().unwrap_or(0);
    let mut stdin = child.stdin.take().ok_or_else(|| "LOCAL_SPAWN_FAILED: stdin".to_string())?;
    let streams: Vec<Box<dyn AsyncRead + Unpin + Send>> = [
      child.stdout.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>),
      child.stderr.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>),
    ]
    .into_iter()
    .flatten()
    .collect();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let (kill_tx, mut kill_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let line = Arc::new(Mutex::new(Vec::<u8>::new()));
    for mut s in streams {
      let sink = sink.clone();
      let sid = id.to_string();
      rt.spawn(async move {
        let mut buf = vec![0u8; 8192];
        let mut prev_cr = false;
        loop {
          match s.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => sink(ShellEvent::Data { session_id: sid.clone(), data: lf_to_crlf(&buf[..n], &mut prev_cr) }),
          }
        }
      });
    }
    let sid = id.to_string();
    let sink2 = sink.clone();
    rt.spawn(async move {
      let reason: String = loop {
        tokio::select! {
          st = child.wait() => break match st {
            Ok(s) => s.code().map(|c| format!("exit {c}")).unwrap_or_else(|| "closed".into()),
            Err(_) => "closed".into(),
          },
          d = rx.recv() => match d {
            Some(d) => { if stdin.write_all(&d).await.is_err() || stdin.flush().await.is_err() { break "write_failed".into(); } }
            None => break "closed".into(),
          },
          _ = kill_rx.recv() => {
            #[cfg(unix)]
            { signal_group(pid, libc::SIGHUP); }
            #[cfg(windows)]
            { kill_tree(pid); }
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            break "closed".into();
          }
        }
      };
      #[cfg(unix)]
      signal_group(pid, libc::SIGKILL);
      remove_shell(&sid);
      sink2(ShellEvent::Closed { session_id: sid, reason });
    });
    let sid = id.to_string();
    Ok(LocalShell {
      write: Box::new(move |data| {
        let (to_shell, echo) = {
          let mut l = line.lock().map_err(|_| "SSH_INTERNAL".to_string())?;
          pipe_input(&mut l, &data)
        };
        if !echo.is_empty() {
          sink(ShellEvent::Data { session_id: sid.clone(), data: echo });
        }
        if !to_shell.is_empty() {
          tx.send(to_shell).map_err(|_| "SSH_SESSION_NOT_FOUND".to_string())?;
        }
        Ok(())
      }),
      resize: Box::new(|_, _| {}),
      close: Box::new(move || {
        let _ = kill_tx.send(());
      }),
    })
  }
}

#[cfg(test)]
mod tests {
  use super::pipe::{lf_to_crlf, pipe_input};
  use super::*;

  fn home() -> PathBuf {
    let d = std::env::temp_dir().join(format!("sinaps-local-test-{}", uuid::Uuid::new_v4().simple()));
    ensure_home(&d).unwrap()
  }

  fn no_tick() -> Box<dyn FnMut() -> bool + Send> {
    Box::new(|| true)
  }

  #[test]
  fn secret_env_names() {
    for n in ["OPENAI_API_KEY", "GITHUB_TOKEN", "aws_secret_access_key", "DB_PASSWORD", "SSH_AUTH_SOCK", "SESSION_ID", "MY_COOKIE", "PASS", "LD_PRELOAD", "DATABASE_URL"] {
      assert!(is_secret_env(n), "{n}");
    }
    for n in ["PATH", "LANG", "ANDROID_DATA", "PWD", "SHELL", "USER", "TERM", "LC_ALL", "ANDROID_ROOT"] {
      assert!(!is_secret_env(n), "{n}");
    }
  }

  #[test]
  fn env_overrides_home_and_drops_secrets() {
    let h = PathBuf::from("/data/x/machines/local-home");
    let env = build_env(
      vec![("HOME".into(), "/root".into()), ("API_KEY".into(), "s3cr3t".into()), ("PATH".into(), "/usr/bin".into()), ("LANG".into(), "C".into())],
      &h,
      Some("xterm-256color"),
    );
    let get = |k: &str| env.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    assert_eq!(get("HOME").as_deref(), Some("/data/x/machines/local-home"));
    assert_eq!(get("TMPDIR").as_deref(), Some("/data/x/machines/local-home/.tmp"));
    assert_eq!(get("API_KEY"), None);
    assert_eq!(get("PATH").as_deref(), Some("/usr/bin"));
    assert_eq!(get("TERM").as_deref(), Some("xterm-256color"));
    assert!(!env.iter().any(|(_, v)| v.contains("s3cr3t")));
    assert_eq!(env.iter().filter(|(k, _)| k == "HOME").count(), 1);
  }

  #[test]
  fn pipe_line_editing() {
    let nl: &[u8] = if cfg!(windows) { b"\r\n" } else { b"\n" };
    let mut l = Vec::new();
    let (s, e) = pipe_input(&mut l, b"lx\x7fs");
    assert!(s.is_empty());
    assert_eq!(e, b"lx\x08 \x08s");
    let (s, e) = pipe_input(&mut l, b" -a\r");
    assert_eq!(s, [b"ls -a".as_slice(), nl].concat());
    assert_eq!(e, b" -a\r\n");
    let (s, _) = pipe_input(&mut l, b"abc\x03\x1b[Ad\r");
    assert_eq!(s, [b"d".as_slice(), nl].concat());
    let mut l = "é".as_bytes().to_vec();
    pipe_input(&mut l, b"\x7f");
    assert!(l.is_empty());
    let mut l = "éx".as_bytes().to_vec();
    pipe_input(&mut l, b"\x7f");
    assert_eq!(l, "é".as_bytes());
  }

  #[test]
  fn crlf_translation() {
    let mut p = false;
    assert_eq!(lf_to_crlf(b"a\nb\r\nc", &mut p), b"a\r\nb\r\nc");
    let mut p = false;
    assert_eq!(lf_to_crlf(b"x\r", &mut p), b"x\r");
    assert_eq!(lf_to_crlf(b"\ny", &mut p), b"\ny");
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn exit_code_stdout_stderr_and_cwd() {
    let h = home();
    let r = run_command(&h, "echo hi; echo err >&2; pwd; exit 3", Duration::from_secs(10), 4096, Cancel::new(), no_tick(), Duration::from_secs(1)).await.unwrap();
    assert_eq!(r.exit_code, Some(3));
    assert!(r.stdout.starts_with("hi\n"));
    assert!(r.stdout.trim_end().ends_with("machines/local-home"), "{}", r.stdout);
    assert_eq!(r.stderr, "err\n");
    assert!(!r.timed_out && !r.cancelled && !r.truncated);
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn env_is_clean() {
    std::env::set_var("SINAPS_TEST_API_KEY", "jangan-bocor");
    std::env::set_var("SINAPS_TEST_PLAIN", "boleh");
    let h = home();
    let r = run_command(&h, "env", Duration::from_secs(10), 65536, Cancel::new(), no_tick(), Duration::from_secs(1)).await.unwrap();
    assert!(!r.stdout.contains("jangan-bocor"));
    assert!(r.stdout.contains("SINAPS_TEST_PLAIN=boleh"));
    assert!(r.stdout.contains(&format!("HOME={}", h.display())));
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn output_is_capped() {
    let h = home();
    let r = run_command(&h, "head -c 200000 /dev/zero | tr '\\0' a; echo done >&2", Duration::from_secs(20), 1024, Cancel::new(), no_tick(), Duration::from_secs(1)).await.unwrap();
    assert_eq!(r.stdout.len(), 1024);
    assert!(r.truncated);
    assert_eq!(r.stderr, "done\n");
    assert_eq!(r.exit_code, Some(0));
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn timeout_kills_whole_group() {
    let h = home();
    let marker = h.join("child-alive");
    let cmd = format!("(sleep 3; touch {}) & sleep 30", marker.display());
    let t0 = Instant::now();
    let r = run_command(&h, &cmd, Duration::from_millis(500), 4096, Cancel::new(), no_tick(), Duration::from_secs(1)).await.unwrap();
    assert!(r.timed_out);
    assert!(r.signal_sent);
    assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
    assert_eq!(r.exit_signal.as_deref(), Some("TERM"));
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!marker.exists(), "cucu proses masih hidup setelah dihentikan");
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn cancel_stops() {
    let h = home();
    let c = Cancel::new();
    let c2 = c.clone();
    tokio::spawn(async move {
      tokio::time::sleep(Duration::from_millis(300)).await;
      c2.cancel("tombol_stop");
    });
    let t0 = Instant::now();
    let r = run_command(&h, "trap '' TERM; sleep 30", Duration::from_secs(60), 4096, c, no_tick(), Duration::from_secs(1)).await.unwrap();
    assert!(r.cancelled);
    assert_eq!(r.cancel_reason.as_deref(), Some("tombol_stop"));
    // TERM diabaikan → KILL setelah masa tenggang.
    assert!(t0.elapsed() < Duration::from_secs(6), "{:?}", t0.elapsed());
    assert_eq!(r.exit_signal.as_deref(), Some("KILL"));
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn tick_false_cancels_as_lease_lost() {
    let h = home();
    let mut n = 0;
    let tick: Box<dyn FnMut() -> bool + Send> = Box::new(move || {
      n += 1;
      n < 2
    });
    let r = run_command(&h, "sleep 30", Duration::from_secs(60), 4096, Cancel::new(), tick, Duration::from_millis(300)).await.unwrap();
    assert!(r.cancelled);
    assert_eq!(r.cancel_reason.as_deref(), Some("lease_lost"));
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn background_job_does_not_hang_result() {
    let h = home();
    let t0 = Instant::now();
    let r = run_command(&h, "sleep 20 & echo ok", Duration::from_secs(30), 4096, Cancel::new(), no_tick(), Duration::from_secs(1)).await.unwrap();
    assert_eq!(r.exit_code, Some(0));
    assert!(r.stdout.contains("ok"));
    assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
  }

  type Collected = Arc<Mutex<(Vec<u8>, Option<String>)>>;

  fn collect_sink() -> (ShellSink, Collected) {
    let st: Collected = Arc::new(Mutex::new((Vec::new(), None)));
    let s2 = st.clone();
    let sink: ShellSink = Arc::new(move |ev| {
      let mut g = s2.lock().unwrap();
      match ev {
        ShellEvent::Data { data, .. } => g.0.extend_from_slice(&data),
        ShellEvent::Closed { reason, .. } => g.1 = Some(reason),
      }
    });
    (sink, st)
  }

  async fn wait_for(st: &Collected, f: impl Fn(&(Vec<u8>, Option<String>)) -> bool) -> bool {
    for _ in 0..100 {
      if f(&st.lock().unwrap()) {
        return true;
      }
      tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
  }

  fn text(st: &Collected) -> String {
    String::from_utf8_lossy(&st.lock().unwrap().0).into_owned()
  }

  #[cfg(unix)]
  #[tokio::test(flavor = "multi_thread")]
  async fn pty_shell_roundtrip_resize_and_close() {
    let d = std::env::temp_dir().join(format!("sinaps-local-pty-{}", uuid::Uuid::new_v4().simple()));
    let (sink, st) = collect_sink();
    let o = open_shell(&d, 80, 24, sink).unwrap();
    assert!(o.pty, "{}", text(&st));
    shell_write(&o.session_id, b"stty size; tty; echo SIAP-$((40+2))\r".to_vec()).unwrap();
    assert!(wait_for(&st, |g| String::from_utf8_lossy(&g.0).contains("SIAP-42")).await, "{}", text(&st));
    let out = text(&st);
    assert!(out.contains("24 80"), "{out}");
    assert!(out.contains("/dev/pts/"), "{out}");
    shell_resize(&o.session_id, 100, 30).unwrap();
    shell_write(&o.session_id, b"stty size\r".to_vec()).unwrap();
    assert!(wait_for(&st, |g| String::from_utf8_lossy(&g.0).contains("30 100")).await, "{}", text(&st));
    shell_close(&o.session_id).unwrap();
    assert!(wait_for(&st, |g| g.1.is_some()).await);
    assert!(shell_write(&o.session_id, b"x".to_vec()).is_err());
  }

  #[cfg(unix)]
  #[tokio::test(flavor = "multi_thread")]
  async fn pty_shell_exit_reports_closed() {
    let d = std::env::temp_dir().join(format!("sinaps-local-pty-{}", uuid::Uuid::new_v4().simple()));
    let (sink, st) = collect_sink();
    let o = open_shell(&d, 80, 24, sink).unwrap();
    shell_write(&o.session_id, b"exit 5\r".to_vec()).unwrap();
    assert!(wait_for(&st, |g| g.1.is_some()).await, "{}", text(&st));
    assert_eq!(st.lock().unwrap().1.as_deref(), Some("exit 5"));
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn pipe_shell_roundtrip() {
    let d = std::env::temp_dir().join(format!("sinaps-local-pipe-{}", uuid::Uuid::new_v4().simple()));
    let h = ensure_home(&d).unwrap();
    let (sink, st) = collect_sink();
    let id = "pipe-test".to_string();
    let sh = pipe::open(&h, &id, sink).unwrap();
    shells().lock().unwrap().insert(id.clone(), Arc::new(sh));
    shell_write(&id, b"echo PIPA-$((1+1))\r".to_vec()).unwrap();
    assert!(wait_for(&st, |g| String::from_utf8_lossy(&g.0).contains("PIPA-2\r\n")).await, "{}", text(&st));
    shell_close(&id).unwrap();
    assert!(wait_for(&st, |g| g.1.is_some()).await);
  }
}
