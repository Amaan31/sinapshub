//! Sinaps Hub Gelombang H: agen yang memakai mesin di semua platform (desktop + Android).
//!
//! - `handle_machine_tool`: satu panggilan tool machine_list/machine_exec (siapkan → klasifikasi bahaya →
//!   kartu persetujuan bila perlu → `AgentMachines::run`). Dipakai loop computer use desktop
//!   (`group_transport::execute_openai_computer_use_loop`) dan loop mesin di bawah, supaya aturannya sama:
//!   perintah berbahaya SELALU kartu, juga di AutoAll.
//! - `execute_openai_machine_agent_loop`: chat completions OpenAI-compatible dengan tool mesin saja
//!   (tanpa tool desktop/MCP). Jalan di Android dan di desktop tanpa computer use.
//! - `execute_cli_on_machine`: giliran agen CLI dijalankan DI mesin pilihan (`cli_machine_ref`) lewat
//!   `sinaps_exec::run_on_machine`, dengan kunci sementara + log per mesin yang sama.
//! - `AgentForeground` (Android): layanan latar depan selama agen bekerja + tombol Hentikan di notifikasi.
use crate::sinaps_exec::{AgentMachines, Prepared};
use crate::storage::{
  ComputerUseApprovalMode, DirectApprovalOption, DirectApprovalRequest, ExternalAgentKind, ExternalAgentRecord,
};
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;
use uuid::Uuid;

pub type ApprovalFuture = Pin<Box<dyn Future<Output = Result<String, String>> + Send>>;

fn t<'a>(zh: &'a str, en: &'a str, id: &'a str) -> &'a str {
  crate::session_manager::ui_text(zh, en, id)
}

// ------------------------------------------------------------------------------------------------
// Pemilihan jalur
// ------------------------------------------------------------------------------------------------

/// Agen API memakai loop mesin bila diizinkan per agen, ada mesin "Izinkan agen", dan agen itu tidak
/// sedang memakai loop computer use desktop (yang sudah membawa tool mesin sendiri).
pub fn should_use_machine_loop(agent: &ExternalAgentRecord, has_machines: bool, is_desktop: bool, cu_enabled: bool) -> bool {
  agent.kind == ExternalAgentKind::OpenaiApi
    && agent.enable_machine_tools
    && has_machines
    && !(is_desktop && agent.enable_computer_use && cu_enabled)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliRoute {
  /// Proses lokal (perilaku lama, desktop saja).
  Local,
  /// Jalankan di mesin dengan ref ini.
  Machine(String),
  /// HP tanpa mesin dipilih.
  NeedsMachine,
}

pub fn cli_route(agent: &ExternalAgentRecord, is_mobile: bool) -> CliRoute {
  match agent.cli_machine_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
    Some(r) => CliRoute::Machine(r.to_string()),
    None if is_mobile => CliRoute::NeedsMachine,
    None => CliRoute::Local,
  }
}

pub fn needs_machine_text() -> String {
  t(
    "手机上的 CLI 成员必须选择一台机器来运行（编辑成员 → 运行机器）。",
    "A CLI member on the phone must run on a machine. Edit the member and pick a machine.",
    "Anggota CLI di HP harus dijalankan di sebuah mesin. Edit anggota lalu pilih mesinnya.",
  )
  .to_string()
}

/// Validasi `cli_machine_ref` dari form (hanya bentuk; keberadaan mesin dicek saat dijalankan).
pub fn clean_machine_ref(raw: Option<&str>) -> Result<Option<String>, String> {
  match raw.map(str::trim).filter(|s| !s.is_empty()) {
    None => Ok(None),
    Some(r) if r.len() <= 128 && !r.chars().any(|c| c.is_control()) => Ok(Some(r.to_string())),
    Some(_) => Err(t("机器标识无效", "Invalid machine reference", "Referensi mesin tidak valid").to_string()),
  }
}

// ------------------------------------------------------------------------------------------------
// Satu panggilan tool mesin (bersama)
// ------------------------------------------------------------------------------------------------

pub enum MachineToolResult {
  /// Isi pesan `role: tool` untuk model.
  Content(String),
  /// Tombol darurat ditekan; pemanggil menghentikan loop.
  Stopped,
}

pub struct ToolStep<'a> {
  pub step: u32,
  pub step_u8: u8,
  pub lim_u8: u8,
  /// Label langkah yang sudah diformat pemanggil, mis. "第 3/20 步".
  pub label: &'a str,
}

pub fn is_machine_tool(name: &str) -> bool {
  name == "machine_list" || name == "machine_exec"
}

fn short_command(cmd: &str) -> String {
  let c = cmd.split_whitespace().collect::<Vec<_>>().join(" ");
  let c = crate::sinaps_exec_guard::redact_secrets(&c);
  if c.chars().count() > 60 {
    format!("{}…", c.chars().take(60).collect::<String>())
  } else {
    c
  }
}

/// Err hanya bila callback persetujuan gagal (diteruskan apa adanya seperti loop desktop).
#[allow(clippy::too_many_arguments)]
pub async fn handle_machine_tool<FP, FA>(
  machines: &mut AgentMachines,
  tool_name: &str,
  args: &Value,
  approval_mode: ComputerUseApprovalMode,
  step: ToolStep<'_>,
  trace_log: &mut Vec<String>,
  on_progress: &mut FP,
  on_request_approval: &mut FA,
  is_stopped: &(dyn Fn() -> bool + Send + Sync),
) -> Result<MachineToolResult, String>
where
  FP: FnMut(u8, u8, String, String),
  FA: FnMut(DirectApprovalRequest) -> ApprovalFuture,
{
  let ToolStep { step: step_n, step_u8, lim_u8, label: step_lbl } = step;
  if tool_name == "machine_list" {
    return Ok(MachineToolResult::Content(machines.list_text()));
  }
  let p = match machines.prepare(args) {
    Err(e) => return Ok(MachineToolResult::Content(format!("ERROR: {e}"))),
    Ok(p) => p,
  };
  // Perintah berbahaya SELALU butuh kartu (juga di AutoAll / "izinkan sesi"). Perintah aman
  // diperlakukan seperti shell: AutoAll otomatis, mode lain minta kartu kecuali perintah
  // PERSIS ini di mesin yang sama sudah diizinkan untuk sesi ini.
  let dangerous = !p.danger.is_empty();
  let need = dangerous
    || match approval_mode {
      ComputerUseApprovalMode::AutoAll => false,
      _ => !machines.session_approved(&p),
    };
  let mut approval = "auto";
  let mut approved = true;
  if need {
    on_progress(step_u8, lim_u8, format!("{}: {}", t("等待确认", "Waiting for approval", "Menunggu persetujuan"), p.machine.label), trace_log.join("\n"));
    let req = approval_request(&p, dangerous, step_lbl);
    // Gelombang I: kartu berbahaya hanya sah bila PIN diperiksa backend untuk kartu+perintah ini.
    let gate = dangerous.then(|| (req.approval_id.clone(), crate::sinaps_pin_gate::binding(&p.machine.machine_ref, &p.command)));
    if let Some((id, b)) = &gate {
      crate::sinaps_pin_gate::expect(id, b);
    }
    let decision = match on_request_approval(req).await {
      Ok(d) => d,
      Err(e) => {
        if let Some((id, _)) = &gate {
          crate::sinaps_pin_gate::forget(id);
        }
        return Err(e);
      }
    };
    let pin_ok = match &gate {
      Some((id, b)) => crate::sinaps_pin_gate::take(id, b),
      None => true,
    };
    match decision.as_str() {
      "allow_once" if dangerous && !pin_ok => {
        machines.log_denied(&p);
        trace_log.push(format!("• [{step_n}] {}: {} $ {}", t("缺少 PIN", "PIN missing", "PIN belum dimasukkan"), p.machine.label, short_command(&p.command)));
        return Ok(MachineToolResult::Content(crate::sinaps_pin_gate::missing_pin_text().to_string()));
      }
      "allow_once" => approval = "card",
      "allow_session" if !dangerous => {
        machines.approve_session(&p);
        approval = "card";
      }
      _ => approved = false,
    }
  }
  if is_stopped() {
    return Ok(MachineToolResult::Stopped);
  }
  let short = short_command(&p.command);
  if !approved {
    machines.log_denied(&p);
    trace_log.push(format!("• [{step_n}] {}: {} $ {short}", t("已拒绝", "Denied", "Ditolak"), p.machine.label));
    return Ok(MachineToolResult::Content(
      t(
        "用户拒绝运行此命令。不要改写后重试；请回复用户。",
        "The user denied this command. Do not retry it rewritten; reply to the user.",
        "Amaan menolak perintah ini. Jangan coba lagi dengan perintah yang diubah; balas ke Amaan.",
      )
      .to_string(),
    ));
  }
  let lbl = format!("{} $ {short}", p.machine.label);
  on_progress(step_u8, lim_u8, lbl.clone(), format!("{step_lbl}: {lbl}"));
  trace_log.push(format!("• [{step_n}] {lbl}"));
  let timeout = args.get("timeout_sec").and_then(|v| v.as_u64());
  Ok(MachineToolResult::Content(machines.run(&p, timeout, approval).await))
}

pub fn approval_request(p: &Prepared, dangerous: bool, step_lbl: &str) -> DirectApprovalRequest {
  let mut options = vec![DirectApprovalOption {
    label: t("允许本次", "Allow once", "Izinkan sekali").to_string(),
    decision: "allow_once".to_string(),
    destructive: dangerous,
  }];
  if !dangerous {
    options.push(DirectApprovalOption {
      label: t("本轮允许此命令", "Allow this exact command for this task", "Izinkan perintah persis ini selama tugas").to_string(),
      decision: "allow_session".to_string(),
      destructive: false,
    });
  }
  options.push(DirectApprovalOption { label: t("拒绝", "Deny", "Tolak").to_string(), decision: "deny".to_string(), destructive: !dangerous });
  DirectApprovalRequest {
    provider: "desktop".to_string(),
    approval_id: Uuid::new_v4().hyphenated().to_string(),
    conversation_id: None,
    dispatch_id: None,
    display_hint: Some(
      if dangerous {
        t("危险的远程命令", "Dangerous remote command", "Perintah jarak jauh berbahaya")
      } else {
        t("远程机器命令", "Remote machine command", "Perintah mesin jarak jauh")
      }
      .to_string(),
    ),
    message_revision: None,
    allow_always_scope: None,
    input_mode: None,
    input_placeholder: None,
    summary: format!("{step_lbl}: {}", p.card_summary()),
    options,
  }
}

// ------------------------------------------------------------------------------------------------
// Loop agen mesin (lintas platform)
// ------------------------------------------------------------------------------------------------

/// Batas langkah bawaan bila pengaturan computer use = 0 (tanpa batas di desktop). Loop mesin selalu
/// berbatas; di batas, kartu "lanjut / berhenti".
pub const MACHINE_LOOP_DEFAULT_STEPS: u32 = 30;
pub const MACHINE_LOOP_MORE_STEPS: u32 = 20;
const REPEAT_LIMIT: u32 = 4;
const FAIL_LIMIT: u32 = 5;

pub fn machine_loop_step_limit(max_steps_setting: u8) -> u32 {
  if max_steps_setting == 0 {
    MACHINE_LOOP_DEFAULT_STEPS
  } else {
    u32::from(max_steps_setting.min(100))
  }
}

fn step_label(step: u32, limit: u32) -> String {
  match crate::session_manager::ui_text("zh", "en", "id") {
    "zh" => format!("第 {step}/{limit} 步"),
    "en" => format!("Step {step}/{limit}"),
    _ => format!("Langkah {step}/{limit}"),
  }
}

fn stopped_text(trace_log: &[String]) -> String {
  format!(
    "{}\n\n{}",
    trace_log.join("\n"),
    t("已触发急停，机器任务已中止。", "Emergency stop triggered. The machine task was stopped.", "Tombol darurat ditekan. Tugas di mesin dihentikan.")
  )
  .trim()
  .to_string()
}

fn http_error_message(raw_json: &str) -> String {
  serde_json::from_str::<Value>(raw_json)
    .ok()
    .and_then(|v| v.get("error").and_then(|e| e.get("message")).and_then(|m| m.as_str()).map(|s| s.to_string()))
    .unwrap_or_else(|| raw_json.chars().take(240).collect())
}

/// Loop agen API dengan tool machine_list/machine_exec saja.
#[allow(clippy::too_many_arguments)]
pub async fn execute_openai_machine_agent_loop<FP, FA>(
  agent: &ExternalAgentRecord,
  system_prompt: &str,
  user_prompt: &str,
  attachments: &[crate::protocol_client::DirectUploadAttachment],
  approval_mode: ComputerUseApprovalMode,
  max_steps_setting: u8,
  on_progress: FP,
  on_request_approval: FA,
) -> Result<String, String>
where
  FP: FnMut(u8, u8, String, String),
  FA: FnMut(DirectApprovalRequest) -> ApprovalFuture,
{
  let endpoint = crate::group_transport::build_openai_endpoint(&agent.base_url);
  let client = crate::platform::new_reqwest_client_builder()
    .connect_timeout(Duration::from_secs(15))
    .timeout(Duration::from_secs(120))
    .build()
    .map_err(|e| format!("{}: {e}", t("初始化 API HTTP 客户端失败", "Failed to create the API HTTP client", "Gagal membuat klien HTTP API")))?;
  let user_content = crate::group_transport::build_openai_user_content(user_prompt, attachments);
  run_machine_loop(
    &client,
    &endpoint,
    agent,
    system_prompt,
    user_content,
    approval_mode,
    max_steps_setting,
    on_progress,
    on_request_approval,
    &crate::desktop_tools::is_emergency_stopped,
  )
  .await
}

/// Inti loop (tanpa konstruksi klien), dipisah supaya bisa diuji dengan server tiruan lokal.
#[allow(clippy::too_many_arguments)]
pub async fn run_machine_loop<FP, FA>(
  client: &reqwest::Client,
  endpoint: &str,
  agent: &ExternalAgentRecord,
  system_prompt: &str,
  user_content: Value,
  approval_mode: ComputerUseApprovalMode,
  max_steps_setting: u8,
  mut on_progress: FP,
  mut on_request_approval: FA,
  is_stopped: &(dyn Fn() -> bool + Send + Sync),
) -> Result<String, String>
where
  FP: FnMut(u8, u8, String, String),
  FA: FnMut(DirectApprovalRequest) -> ApprovalFuture,
{
  crate::desktop_tools::reset_emergency_stop();
  let base_sys = if system_prompt.trim().is_empty() {
    t("你是运行在 Sinaps Hub 中的助手。", "You are an assistant running inside Sinaps Hub.", "Kamu asisten yang berjalan di Sinaps Hub.")
  } else {
    system_prompt.trim()
  };
  let mut messages: Vec<Value> = vec![
    serde_json::json!({ "role": "system", "content": format!("{base_sys}\n\n{}", crate::sinaps_exec::prompt_text()) }),
    serde_json::json!({ "role": "user", "content": user_content }),
  ];
  let tools = crate::sinaps_exec::tool_schemas();
  let stop_fn: fn() -> bool = crate::desktop_tools::is_emergency_stopped;
  let stop_check: std::sync::Arc<dyn Fn() -> bool + Send + Sync> = std::sync::Arc::new(stop_fn);
  // Drop di akhir fungsi (semua jalur return, juga saat future dibatalkan) melepas kunci sementara mesin.
  let mut machines = AgentMachines::new(
    &agent.id,
    &format!("{} ({})", agent.name, t("API 代理", "API agent", "agen API")),
    "machine agent",
    stop_check,
  );
  let mut limit = machine_loop_step_limit(max_steps_setting);
  let mut step: u32 = 0;
  let mut trace_log: Vec<String> = Vec::new();
  let mut last_sig: Option<String> = None;
  let mut repeat_count: u32 = 0;
  let mut consecutive_errors: u32 = 0;

  loop {
    step += 1;
    let step_u8 = step.min(255) as u8;
    let lim_u8 = limit.min(255) as u8;
    if is_stopped() {
      return Ok(stopped_text(&trace_log));
    }
    if step > 1 {
      let lbl = step_label(step, limit);
      on_progress(
        step_u8,
        lim_u8,
        t("规划下一步…", "Planning the next step…", "Merencanakan langkah berikutnya…").to_string(),
        format!("{lbl}: {}", t("规划下一步…", "Planning the next step…", "Merencanakan langkah berikutnya…")),
      );
    }
    let body = serde_json::json!({
      "model": agent.model,
      "stream": false,
      "messages": messages,
      "tools": tools,
      "tool_choice": "auto"
    });
    let mut req = client.post(endpoint).header(reqwest::header::CONTENT_TYPE, "application/json").body(serde_json::to_vec(&body).map_err(|e| e.to_string())?);
    if !agent.api_key.trim().is_empty() {
      req = req.bearer_auth(agent.api_key.trim());
    }
    let resp = req
      .send()
      .await
      .map_err(|e| format!("{}: {e}", t("请求模型 API 失败", "Model API request failed", "Permintaan ke API model gagal")))?;
    let status = resp.status();
    let raw_json = resp
      .text()
      .await
      .map_err(|e| format!("{}: {e}", t("读取模型响应失败", "Failed to read the model response", "Gagal membaca respons model")))?;
    if !status.is_success() {
      return Err(format!("HTTP {}: {}", status.as_u16(), http_error_message(&raw_json).trim()));
    }
    let parsed: Value = serde_json::from_str(&raw_json).map_err(|e| format!("JSON: {e}"))?;
    let msg_obj = parsed
      .get("choices")
      .and_then(|c| c.get(0))
      .and_then(|c0| c0.get("message"))
      .cloned()
      .ok_or_else(|| "API response is missing choices[0].message".to_string())?;
    let text_content = msg_obj.get("content").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let tool_calls = msg_obj.get("tool_calls").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if tool_calls.is_empty() {
      if text_content.is_empty() {
        return Ok(if trace_log.is_empty() { t("已完成。", "Done.", "Selesai.").to_string() } else { trace_log.join("\n") });
      }
      return Ok(text_content);
    }
    messages.push(msg_obj);

    for tc in tool_calls {
      if is_stopped() {
        return Ok(stopped_text(&trace_log));
      }
      let call_id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("call_0").to_string();
      let func = tc.get("function").unwrap_or(&Value::Null);
      let tool_name = func.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
      let raw_args = func.get("arguments").and_then(|v| v.as_str()).unwrap_or("{}");
      let args_val: Value = serde_json::from_str(raw_args).unwrap_or_else(|_| serde_json::json!({}));

      if !is_machine_tool(&tool_name) {
        messages.push(serde_json::json!({
          "role": "tool",
          "tool_call_id": call_id,
          "content": format!("ERROR: unknown tool `{tool_name}`. Only machine_list and machine_exec are available.")
        }));
        continue;
      }
      let sig = format!("{tool_name}::{args_val}");
      if last_sig.as_deref() == Some(sig.as_str()) {
        repeat_count += 1;
      } else {
        last_sig = Some(sig);
        repeat_count = 1;
      }
      if repeat_count >= REPEAT_LIMIT {
        return Ok(format!(
          "{}\n\n{}",
          trace_log.join("\n"),
          t(
            "同一命令连续调用 4 次，已自动停止以免死循环。请检查机器状态或给出进一步指示。",
            "The same command was called 4 times in a row, so the task stopped automatically to avoid a loop. Check the machine or give further instructions.",
            "Perintah yang sama dipanggil 4 kali berturut-turut, jadi tugas dihentikan otomatis supaya tidak berputar terus. Cek mesinnya atau beri instruksi lanjutan.",
          )
        )
        .trim()
        .to_string());
      }
      let lbl = step_label(step, limit);
      let res = handle_machine_tool(
        &mut machines,
        &tool_name,
        &args_val,
        approval_mode,
        ToolStep { step, step_u8, lim_u8, label: &lbl },
        &mut trace_log,
        &mut on_progress,
        &mut on_request_approval,
        is_stopped,
      )
      .await?;
      let content = match res {
        MachineToolResult::Stopped => return Ok(stopped_text(&trace_log)),
        MachineToolResult::Content(c) => c,
      };
      if content.starts_with("ERROR:") {
        consecutive_errors += 1;
        if consecutive_errors >= FAIL_LIMIT {
          return Ok(format!(
            "{}\n\n{}",
            trace_log.join("\n"),
            t(
              "连续 5 次工具执行失败，已自动停下等待你的指示。",
              "Tools failed 5 times in a row. Stopped automatically, waiting for your instructions.",
              "Alat gagal 5 kali berturut-turut. Dihentikan otomatis, menunggu instruksimu.",
            )
          )
          .trim()
          .to_string());
        }
      } else {
        consecutive_errors = 0;
      }
      messages.push(serde_json::json!({ "role": "tool", "tool_call_id": call_id, "content": content }));
    }

    if step >= limit {
      on_progress(step_u8, lim_u8, t("已达步数上限", "Step limit reached", "Batas langkah tercapai").to_string(), trace_log.join("\n"));
      let req = DirectApprovalRequest {
        provider: "desktop".to_string(),
        approval_id: Uuid::new_v4().hyphenated().to_string(),
        conversation_id: None,
        dispatch_id: None,
        display_hint: Some(t("步数上限确认", "Step limit", "Batas langkah").to_string()),
        message_revision: None,
        allow_always_scope: None,
        input_mode: None,
        input_placeholder: None,
        summary: match crate::session_manager::ui_text("zh", "en", "id") {
          "zh" => format!("已执行 {step} 步，任务尚未完成，是否继续？"),
          "en" => format!("{step} steps done and the task is not finished. Continue?"),
          _ => format!("Sudah {step} langkah dan tugas belum selesai. Lanjutkan?"),
        },
        options: vec![
          DirectApprovalOption {
            label: match crate::session_manager::ui_text("zh", "en", "id") {
              "zh" => format!("继续再跑 {MACHINE_LOOP_MORE_STEPS} 步"),
              "en" => format!("Continue {MACHINE_LOOP_MORE_STEPS} more steps"),
              _ => format!("Lanjut {MACHINE_LOOP_MORE_STEPS} langkah lagi"),
            },
            decision: "continue_more".to_string(),
            destructive: false,
          },
          DirectApprovalOption { label: t("停止任务", "Stop task", "Hentikan tugas").to_string(), decision: "stop".to_string(), destructive: true },
        ],
      };
      if on_request_approval(req).await?.as_str() == "continue_more" {
        limit = step + MACHINE_LOOP_MORE_STEPS;
      } else {
        return Ok(format!(
          "{}\n\n{}",
          trace_log.join("\n"),
          match crate::session_manager::ui_text("zh", "en", "id") {
            "zh" => format!("已在第 {step} 步暂停任务。"),
            "en" => format!("Task paused at step {step}."),
            _ => format!("Tugas dijeda di langkah {step}."),
          }
        )
        .trim()
        .to_string());
      }
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Agen CLI di mesin
// ------------------------------------------------------------------------------------------------

pub const CLI_DEFAULT_TIMEOUT_SEC: u64 = 15 * 60;
/// Baris perintah dikirim sebagai satu argumen `sh -c` di mesin; Linux membatasi satu argumen 128 KiB
/// (MAX_ARG_STRLEN). Prompt dipotong bagian tengahnya supaya muat.
pub const CLI_MAX_COMMAND_BYTES: usize = 100 * 1024;
const CLI_PROMPT_HEAD_BYTES: usize = 20 * 1024;

/// Kutip satu kata untuk shell POSIX (sh/bash/dash/mksh/zsh): `'...'`, kutip tunggal di dalam → `'\''`.
pub fn shell_quote(s: &str) -> String {
  if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '=' | '@' | '%' | '+' | ',')) {
    return s.to_string();
  }
  let mut out = String::with_capacity(s.len() + 2);
  out.push('\'');
  for ch in s.chars() {
    if ch == '\'' {
      out.push_str("'\\''");
    } else {
      out.push(ch);
    }
  }
  out.push('\'');
  out
}

fn floor_char(s: &str, mut i: usize) -> usize {
  i = i.min(s.len());
  while i > 0 && !s.is_char_boundary(i) {
    i -= 1;
  }
  i
}

fn ceil_char(s: &str, mut i: usize) -> usize {
  i = i.min(s.len());
  while i < s.len() && !s.is_char_boundary(i) {
    i += 1;
  }
  i
}

/// Potong bagian tengah prompt bila lebih dari `budget` byte (awal = instruksi sistem, akhir = pesan terbaru).
pub fn clip_prompt_middle(prompt: &str, budget: usize) -> String {
  if prompt.len() <= budget {
    return prompt.to_string();
  }
  let marker = "\n\n[... dipotong / truncated ...]\n\n";
  let head = floor_char(prompt, CLI_PROMPT_HEAD_BYTES.min(budget / 4));
  let tail_len = budget.saturating_sub(head + marker.len());
  let tail_start = ceil_char(prompt, prompt.len().saturating_sub(tail_len));
  format!("{}{marker}{}", &prompt[..head], &prompt[tail_start..])
}

/// Susun baris perintah shell dari konfigurasi pengguna (command/args/workdir) + prompt.
/// Mode placeholder `{prompt}` → prompt jadi argumen terkutip, stdin dari /dev/null.
/// Tanpa placeholder → `printf '%s\n' '<prompt>' | cmd args` (stdin). Model tidak menyusun perintah ini.
pub fn build_remote_cli_command(command: &str, args: &[String], workdir: Option<&str>, prompt: &str) -> Result<String, String> {
  let cmd = command.trim();
  if cmd.is_empty() || cmd.chars().any(|c| c.is_control()) {
    return Err(t("CLI 命令无效", "Invalid CLI command", "Perintah CLI tidak valid").to_string());
  }
  let prompt: String = prompt.chars().filter(|c| *c != '\0').collect();
  let compose = |p: &str| -> String {
    let (final_args, stdin_payload) = crate::group_transport::build_cli_args_and_stdin(args, p);
    let mut parts: Vec<String> = Vec::new();
    if let Some(dir) = workdir.map(str::trim).filter(|d| !d.is_empty()) {
      parts.push(format!("cd {} &&", shell_quote(dir)));
    }
    if let Some(input) = stdin_payload.as_deref() {
      parts.push(format!("printf '%s\\n' {} |", shell_quote(input)));
    }
    parts.push(shell_quote(cmd));
    parts.extend(final_args.iter().map(|a| shell_quote(a)));
    if stdin_payload.is_none() {
      parts.push("</dev/null".to_string());
    }
    parts.join(" ")
  };
  let full = compose(&prompt);
  if full.len() <= CLI_MAX_COMMAND_BYTES {
    return Ok(full);
  }
  let overhead = compose("").len();
  // Kutip tunggal bisa memperbesar prompt hingga 4x ('\'' per kutip) bila placeholder muncul berkali-kali;
  // kurangi bertahap sampai muat.
  let mut budget = CLI_MAX_COMMAND_BYTES.saturating_sub(overhead + 64);
  for _ in 0..8 {
    let attempt = compose(&clip_prompt_middle(&prompt, budget));
    if attempt.len() <= CLI_MAX_COMMAND_BYTES {
      return Ok(attempt);
    }
    budget = budget * 3 / 4;
  }
  Err(t("提示过长，无法发送到机器。", "The prompt is too long to send to the machine.", "Prompt terlalu panjang untuk dikirim ke mesin.").to_string())
}

/// Ringkasan untuk log/kunci: tanpa isi prompt.
pub fn cli_log_label(command: &str, args: &[String]) -> String {
  let shown: Vec<String> = args.iter().map(|a| if a.contains("{prompt}") { a.replace("{prompt}", "<prompt>") } else { a.clone() }).collect();
  let uses_placeholder = args.iter().any(|a| a.contains("{prompt}"));
  format!("{}{} {}", if uses_placeholder { "" } else { "<prompt> | " }, command.trim(), shown.join(" ")).trim().to_string()
}

/// Ubah hasil eksekusi jadi balasan anggota CLI (sudah disamarkan).
pub fn cli_reply_from_result(r: &crate::sinaps_ssh::ExecResult) -> Result<String, String> {
  let redact = crate::sinaps_exec_guard::redact_secrets;
  let out = redact(r.stdout.trim());
  let err_head: String = redact(r.stderr.trim()).chars().take(400).collect();
  if r.timed_out {
    return Err(format!(
      "{}{}",
      t("CLI 运行超时，已停止。", "The CLI timed out and was stopped.", "CLI melewati batas waktu dan dihentikan."),
      if out.is_empty() { String::new() } else { format!("\n\n{out}") }
    ));
  }
  if r.cancelled {
    return Err(t(
      "已停止。机器上的进程可能仍在运行。",
      "Stopped. The process on the machine may still be running.",
      "Dihentikan. Proses di mesin mungkin masih berjalan.",
    )
    .to_string());
  }
  let cut = if r.truncated { format!("\n\n[{}]", t("输出已截断", "output truncated", "output dipotong")) } else { String::new() };
  match r.exit_code {
    Some(0) | None if !out.is_empty() => Ok(format!("{out}{cut}")),
    Some(code) if code != 0 && out.is_empty() => Err(if err_head.is_empty() { format!("CLI exit {code}") } else { format!("CLI exit {code}: {err_head}") }),
    Some(_) if !out.is_empty() => Ok(format!("{out}{cut}")),
    _ => Err(if err_head.is_empty() {
      t("CLI 未输出内容。", "The CLI printed nothing.", "CLI tidak mengeluarkan output.").to_string()
    } else {
      err_head
    }),
  }
}

/// Jalankan satu giliran agen CLI di mesin `machine_ref`. Perintah berasal dari konfigurasi pengguna,
/// jadi tanpa kartu per giliran; tetap memakai kunci sementara, log per mesin, batas waktu & output,
/// dan tombol darurat/stop.
pub async fn execute_cli_on_machine<F>(agent: &ExternalAgentRecord, machine_ref: &str, prompt: &str, mut on_progress: F) -> Result<String, String>
where
  F: FnMut(String),
{
  let machine = crate::sinaps_exec::machines()
    .into_iter()
    .find(|m| m.machine_ref == machine_ref)
    .ok_or_else(|| t("找不到所选机器（已删除或尚未同步）。", "The selected machine was not found (deleted or not synced yet).", "Mesin yang dipilih tidak ditemukan (sudah dihapus atau belum tersinkron).").to_string())?;
  if !machine.agent_allowed {
    return Err(format!(
      "{} {}",
      machine.label,
      t("未开启「允许 AI 代理在此机器运行命令」。", "does not have \"Allow AI agents to run commands on this machine\" turned on.", "belum mencentang \"Izinkan agen AI menjalankan perintah di mesin ini\".")
    ));
  }
  let command = build_remote_cli_command(&agent.command, &agent.args, agent.workdir.as_deref(), prompt)?;
  let log_label = cli_log_label(&agent.command, &agent.args);
  crate::desktop_tools::reset_emergency_stop();
  let stop_fn: fn() -> bool = crate::desktop_tools::is_emergency_stopped;
  let mut machines = AgentMachines::new(
    &agent.id,
    &format!("{} ({})", agent.name, t("CLI 代理", "CLI agent", "agen CLI")),
    &format!("CLI: {}", agent.command.trim()),
    std::sync::Arc::new(stop_fn),
  );
  on_progress(match crate::session_manager::ui_text("zh", "en", "id") {
    "zh" => format!("正在 {} 上运行 {}…（完成后显示结果）", machine.label, agent.command.trim()),
    "en" => format!("Running {} on {}… (the result appears when it finishes)", agent.command.trim(), machine.label),
    _ => format!("Menjalankan {} di {}… (hasil muncul setelah selesai)", agent.command.trim(), machine.label),
  });
  let p = Prepared { machine, command, danger: Vec::new(), log_command: Some(log_label) };
  let r = machines.run_raw(&p, Some(CLI_DEFAULT_TIMEOUT_SEC), "config").await?;
  cli_reply_from_result(&r)
}

// ------------------------------------------------------------------------------------------------
// Tombol Hentikan dari notifikasi Android + layanan latar depan
// ------------------------------------------------------------------------------------------------

/// Dipanggil saat tombol "Hentikan" di notifikasi agen ditekan.
#[cfg_attr(not(mobile), allow(dead_code))]
pub fn stop_from_notification() {
  crate::desktop_tools::trigger_emergency_stop();
  crate::sinaps_exec::stop_all("notification_stop");
}

/// Teks notifikasi. `machine_ref` = mesin agen CLI; tanpa itu dipakai nama mesin bila hanya satu
/// mesin diizinkan untuk agen.
pub fn foreground_text(agent_name: &str, machine_ref: Option<&str>) -> String {
  let target = match machine_ref {
    Some(r) => crate::sinaps_exec::machines().into_iter().find(|m| m.machine_ref == r).map(|m| m.label).unwrap_or_else(|| r.to_string()),
    None => {
      let list = crate::sinaps_exec::agent_machines();
      match list.as_slice() {
        [one] => one.label.clone(),
        _ => t("机器", "your machines", "mesin").to_string(),
      }
    }
  };
  match crate::session_manager::ui_text("zh", "en", "id") {
    "zh" => format!("{agent_name}：代理正在 {target} 上工作"),
    "en" => format!("{agent_name}: agent is working on {target}"),
    _ => format!("{agent_name}: agen sedang bekerja di {target}"),
  }
}

/// Event progres loop mesin (payload sama dengan `desktop-control-progress`); frontend menampilkan
/// bilah "Agen bekerja di mesin" + tombol Hentikan (stop_desktop_control = tombol darurat).
pub const PROGRESS_EVENT: &str = "sinaps-agent-progress";

#[cfg(any(desktop, mobile))]
pub fn emit_progress_idle(app: &tauri::AppHandle) {
  let _ = tauri::Emitter::emit(
    app,
    PROGRESS_EVENT,
    crate::desktop_tools::DesktopControlProgress { active: false, step: 0, max_steps: 0, action: String::new(), target_name: String::new() },
  );
}

/// Selama nilai ini hidup, Android menjalankan layanan latar depan `SinapsAgentService`.
/// Di desktop tidak melakukan apa-apa. Beberapa agen sekaligus: layanan berhenti saat penjaga terakhir lepas.
#[cfg(any(desktop, mobile))]
pub struct AgentForeground {
  #[cfg(target_os = "android")]
  app: tauri::AppHandle,
}

#[cfg(target_os = "android")]
fn fg_count() -> &'static std::sync::atomic::AtomicUsize {
  static C: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
  &C
}

#[cfg(any(desktop, mobile))]
impl AgentForeground {
  #[cfg_attr(not(target_os = "android"), allow(unused_variables))]
  pub fn start(app: &tauri::AppHandle, text: String) -> Self {
    #[cfg(target_os = "android")]
    {
      fg_count().fetch_add(1, std::sync::atomic::Ordering::SeqCst);
      let app2 = app.clone();
      tauri::async_runtime::spawn(async move {
        let args = serde_json::json!({ "op": "agentServiceStart", "text": text });
        if let Err(e) = crate::platform::mobile::phone_control(&app2, args).await {
          eprintln!("[sinaps-agent] foreground service: {e}");
        } else if fg_count().load(std::sync::atomic::Ordering::SeqCst) == 0 {
          // Agen sudah selesai sebelum layanan sempat menyala (urutan task tidak dijamin).
          let _ = crate::platform::mobile::phone_control(&app2, serde_json::json!({ "op": "agentServiceStop" })).await;
        }
      });
      Self { app: app.clone() }
    }
    #[cfg(not(target_os = "android"))]
    {
      Self {}
    }
  }
}

#[cfg(any(desktop, mobile))]
impl Drop for AgentForeground {
  fn drop(&mut self) {
    #[cfg(target_os = "android")]
    {
      let prev = fg_count()
        .fetch_update(std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst, |c| Some(c.saturating_sub(1)))
        .unwrap_or(0);
      if prev <= 1 {
        let app2 = self.app.clone();
        tauri::async_runtime::spawn(async move {
          // Agen baru mulai di sela-sela → biarkan layanan tetap menyala.
          if fg_count().load(std::sync::atomic::Ordering::SeqCst) == 0 {
            let _ = crate::platform::mobile::phone_control(&app2, serde_json::json!({ "op": "agentServiceStop" })).await;
          }
        });
      }
    }
  }
}
