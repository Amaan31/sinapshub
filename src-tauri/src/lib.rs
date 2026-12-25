#[cfg(desktop)]
mod browser_bridge;
mod desktop_tools;
mod free_proxy;
mod group_orchestrator;
mod group_transport;
#[cfg(desktop)]
mod im_channel;
#[cfg(desktop)]
mod mcp_bridge;
mod note_agent;
mod platform;
mod protocol_client;
mod protocol_cue;
mod protocol_dot;
mod protocol_hark;
mod protocol_muse;
mod protocol_xiaodou;
mod providers;
mod proxy_bridge;
mod self_hosted_sync;
mod session_manager;
mod sinaps_cookie_vault;
mod sinaps_adb;
mod sinaps_relay;
mod sinaps_adb_pair;
mod sinaps_scrcpy;
mod sinaps_session_check;
mod sinaps_agent;
mod sinaps_leases;
mod sinaps_local;
mod sinaps_runtime;
mod sinaps_mcp_http;
mod sinaps_mcp_machines;
mod sinaps_muse_policy;
mod sinaps_muse_api;
mod sinaps_muse_api_driver;
mod sinaps_master;
mod sinaps_pin_gate;
mod sinaps_adb_vault;
mod sinaps_env;
mod sinaps_exec;
mod sinaps_exec_guard;
mod sinaps_extensions;
mod sinaps_kantor_sync;
mod sinaps_sandbox;
mod sinaps_keyfile;
mod sinaps_secrets;
mod sinaps_ssh;
mod sinaps_tools;
mod singbox_sidecar;
mod site_adapters;
mod storage;
mod sync_bundle;
mod update_signature;
mod updater;

use platform::ProxyTestResult;
use session_manager::{
  CachedMediaPayload, ImportSyncBundleResponse, ManagerSnapshot, ScanQrResult, SessionManager,
  APP_TITLE,
};
use site_adapters::SiteAdaptersSnapshot;
use storage::{
  AccountKey, BrowserBridgeStatus, ComputerUseSettings, ExternalAgentKind, GroupMemberRole,
  GroupSharedSkill, GroupWorkflowMode, ImChannelConfig, ImChannelRuntimeStatus,
  ImWechatQrPollResult, ImWechatQrStartResult, LocalMcpStatus, McpServerConfig, McpToolTestResult,
  SubscriptionNode,
};
use sync_bundle::{
  CloudSyncConfigQrResult, CloudSyncPushResult, CloudSyncRequestConfig, CloudSyncTestResult,
  ExportSyncBundleResponse, LanSyncShareInfo, WebDavPushResult, WebDavTestResult,
};
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};
use updater::{InstallUpdateOutcome, InstallUpdateRequest, UpdateCheckResult};

#[cfg(desktop)]
static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(desktop)]
struct TrayItems {
  toggle: tauri::menu::MenuItem<tauri::Wry>,
  quit: tauri::menu::MenuItem<tauri::Wry>,
}

#[tauri::command]
async fn get_manager_state(mgr: State<'_, Arc<SessionManager>>) -> Result<ManagerSnapshot, String> {
  Ok(mgr.get_snapshot().await)
}

#[tauri::command]
async fn select_provider(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
) -> Result<ManagerSnapshot, String> {
  mgr.select_provider(&app, &provider_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn add_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
  alias: String,
  proxy_url: Option<String>,
  timezone: Option<String>,
  raw_cookies: Option<String>,
  proxy_pool_id: Option<String>,
  proxy_pool_node_id: Option<String>,
  proxy_via_relay: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  mgr
    .add_account(
      &app,
      &provider_id,
      &alias,
      proxy_url.as_deref(),
      timezone.as_deref(),
      raw_cookies.as_deref(),
      proxy_pool_id.as_deref(),
      proxy_pool_node_id.as_deref(),
      proxy_via_relay,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn rename_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
  uuid: String,
  alias: String,
  proxy_url: Option<String>,
  timezone: Option<String>,
  proxy_pool_id: Option<String>,
  proxy_pool_node_id: Option<String>,
  proxy_via_relay: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  mgr
    .update_account_settings(
      &app,
      &provider_id,
      &uuid,
      &alias,
      proxy_url.as_deref(),
      timezone.as_deref(),
      proxy_pool_id.as_deref(),
      proxy_pool_node_id.as_deref(),
      proxy_via_relay,
    )
    .await
}

#[tauri::command]
async fn copy_account_cookie(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以复制 Cookie".to_string());
  }
  mgr.copy_account_cookie(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn import_account_cookies(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  raw_cookies: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 Cookie".to_string());
  }
  mgr
    .import_account_cookies(&app, &provider_id, &uuid, &raw_cookies)
    .await
}

/// Sinaps Hub: akun yang punya cadangan sesi terenkripsi (brankas cookie).
#[tauri::command]
async fn cookie_vault_status(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<Vec<session_manager::CookieVaultStatusItem>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 Cookie".to_string());
  }
  mgr.cookie_vault_status(&app).await
}

#[tauri::command]
async fn restore_account_session(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<session_manager::RestoreSessionResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 Cookie".to_string());
  }
  mgr.restore_account_session(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn backup_account_session(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<usize, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 Cookie".to_string());
  }
  mgr.backup_account_session(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn delete_account_session_backup(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 Cookie".to_string());
  }
  mgr.delete_account_session_backup(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn start_cue_browser_login(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发起 Cue 登录".to_string());
  }
  mgr.start_cue_browser_login(&app, &uuid).await
}

#[tauri::command]
async fn import_cue_token_or_cookies(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
  raw_input: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 Cue 凭据".to_string());
  }
  mgr.import_cue_token_or_cookies(&app, &uuid, &raw_input).await
}

#[tauri::command]
async fn refresh_cue_account_status(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.refresh_cue_account_status(&app, &uuid).await
}

#[tauri::command]
async fn sync_cue_agents(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.sync_cue_agents(&app, &uuid).await
}

#[tauri::command]
async fn select_cue_agent(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  uuid: String,
  agent_uid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.select_cue_agent(&app, &uuid, &agent_uid).await
}

#[tauri::command]
async fn save_cue_custom_role(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  uuid: String,
  role_id: Option<String>,
  name: String,
  session_uid: Option<String>,
  role_prompt: Option<String>,
) -> Result<ManagerSnapshot, String> {
  mgr
    .save_cue_custom_role(
      &app,
      &uuid,
      role_id.as_deref(),
      &name,
      session_uid.as_deref(),
      role_prompt.as_deref(),
    )
    .await
}

#[tauri::command]
async fn delete_cue_custom_role(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  uuid: String,
  role_id: String,
) -> Result<ManagerSnapshot, String> {
  mgr.delete_cue_custom_role(&app, &uuid, &role_id).await
}

#[tauri::command]
async fn logout_cue_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.logout_cue_account(&app, &uuid).await
}

#[tauri::command]
async fn start_xiaodou_qr_login(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<session_manager::XiaodouQrStartResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发起小豆扫码登录".to_string());
  }
  mgr.start_xiaodou_qr_login(&uuid).await
}

#[tauri::command]
async fn poll_xiaodou_qr_login(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
  token: String,
) -> Result<session_manager::XiaodouQrPollResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以轮询小豆扫码状态".to_string());
  }
  mgr.poll_xiaodou_qr_login(&app, &uuid, &token).await
}

#[tauri::command]
async fn logout_xiaodou_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以退出小豆账号".to_string());
  }
  mgr.logout_xiaodou_account(&app, &uuid).await
}

#[tauri::command]
async fn start_dot_browser_login(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发起 ChatGPT Dot 授权登录".to_string());
  }
  mgr.start_dot_browser_login(&app, &uuid).await
}

#[tauri::command]
async fn cancel_dot_browser_login(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以取消 ChatGPT Dot 登录等待".to_string());
  }
  mgr.cancel_dot_browser_login(&app, &uuid).await
}

#[tauri::command]
async fn complete_dot_oauth_callback(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
  input: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入 ChatGPT Dot 授权凭据".to_string());
  }
  mgr.complete_dot_oauth_callback(&app, &uuid, &input).await
}

#[tauri::command]
async fn logout_dot_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以退出 ChatGPT Dot 账号".to_string());
  }
  mgr.logout_dot_account(&app, &uuid).await
}

#[tauri::command]
async fn send_xiaodou_sms_code(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
  mobile: String,
) -> Result<session_manager::XiaodouSmsSendResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发送小豆短信验证码".to_string());
  }
  mgr.send_xiaodou_sms_code(&uuid, &mobile).await
}

#[tauri::command]
async fn login_xiaodou_sms_code(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
  mobile: String,
  code: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以登录小豆账号".to_string());
  }
  mgr.login_xiaodou_sms_code(&app, &uuid, &mobile, &code).await
}

#[tauri::command]
async fn open_xiaodou_sso_login(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以打开小豆认证窗口".to_string());
  }
  mgr.open_xiaodou_sso_login(&app, &uuid).await
}

#[tauri::command]
async fn check_xiaodou_login_status(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以同步小豆登录态".to_string());
  }
  mgr.check_xiaodou_login_status(&app, &uuid).await
}

#[tauri::command]
async fn cancel_cue_browser_waiting(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以取消浏览器等待".to_string());
  }
  mgr.cancel_cue_browser_waiting(&app, &uuid).await
}

#[tauri::command]
async fn reopen_hark_browser_login(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉起 Hark 登录".to_string());
  }
  mgr.reopen_hark_browser_login(&app, &uuid).await
}

#[tauri::command]
async fn cancel_hark_browser_waiting(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以取消浏览器等待".to_string());
  }
  mgr.cancel_hark_browser_waiting(&app, &uuid).await
}

#[tauri::command]
async fn send_cue_direct_message(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
  content: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发送 Cue 单聊消息".to_string());
  }
  mgr.send_cue_direct_message(&app, &uuid, &content).await
}

#[tauri::command]
async fn clear_cue_direct_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以开启 Cue 新对话".to_string());
  }
  mgr.clear_cue_direct_chat(&app, &uuid).await
}

#[tauri::command]
async fn set_account_lightweight_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  enabled: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以切换轻量单聊模式".to_string());
  }
  mgr
    .set_account_lightweight_chat(&app, &provider_id, &uuid, enabled)
    .await
}

#[tauri::command]
async fn prewarm_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以预热账号".to_string());
  }
  mgr.prewarm_account(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn batch_set_lightweight_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enabled: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以批量切换轻量模式".to_string());
  }
  mgr.batch_set_lightweight_chat(&app, enabled).await
}

#[tauri::command]
async fn send_direct_message(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  content: String,
  attachments: Option<Vec<crate::protocol_client::DirectUploadAttachment>>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发送单聊消息".to_string());
  }
  mgr
    .send_direct_message(&app, &provider_id, &uuid, &content, attachments)
    .await
}

#[tauri::command]
async fn resolve_direct_approval(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  msg_id: String,
  decision: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以处理单聊授权".to_string());
  }
  mgr
    .resolve_direct_approval(&app, &provider_id, &uuid, &msg_id, &decision)
    .await
}

#[tauri::command]
async fn clear_direct_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以开启新对话".to_string());
  }
  mgr.clear_direct_chat(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn cancel_direct_message(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  msg_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以停止单聊回复".to_string());
  }
  mgr
    .cancel_direct_message(&app, &provider_id, &uuid, &msg_id)
    .await
}

#[tauri::command]
async fn retry_direct_message(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  msg_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以重试单聊回复".to_string());
  }
  mgr
    .retry_direct_message(&app, &provider_id, &uuid, &msg_id)
    .await
}

#[tauri::command]
async fn export_chat_markdown(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  filename: String,
  content: String,
) -> Result<session_manager::ExportChatMarkdownResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导出对话记录".to_string());
  }
  mgr.export_chat_markdown(&app, &filename, &content).await
}

#[tauri::command]
async fn set_protocol_capture_enabled(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enabled: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以切换协议抓包诊断".to_string());
  }
  mgr.set_protocol_capture_enabled(&app, enabled).await
}

#[tauri::command]
async fn export_protocol_capture(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<session_manager::ExportProtocolCaptureResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导出协议抓包日志".to_string());
  }
  mgr.export_protocol_capture(&app).await
}

#[tauri::command]
async fn remove_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.remove_account(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn reorder_accounts(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  ordered_uuids: Vec<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以调整账号顺序".to_string());
  }
  mgr.reorder_accounts(&provider_id, ordered_uuids).await
}

#[tauri::command]
async fn reorder_providers(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  ordered_provider_ids: Vec<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以调整服务顺序".to_string());
  }
  mgr.reorder_providers(ordered_provider_ids).await
}

#[tauri::command]
async fn reorder_group_chats(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  ordered_group_ids: Vec<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以调整群聊顺序".to_string());
  }
  mgr.reorder_group_chats(ordered_group_ids).await
}

#[tauri::command]
async fn reveal_downloaded_file(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  download_id: u64,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以打开下载文件夹".to_string());
  }
  mgr.reveal_downloaded_file(download_id).await
}

#[tauri::command]
async fn pick_download_directory(
  app: AppHandle,
  webview: tauri::Webview,
  current_directory: Option<std::path::PathBuf>,
) -> Result<Option<String>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以选择下载目录".to_string());
  }
  #[cfg(desktop)]
  {
    use tauri_plugin_dialog::DialogExt;

    let mut dialog = app.dialog().file().set_parent(&webview.window());
    if let Some(directory) = current_directory
      .filter(|path| path.is_absolute() && path.is_dir())
      .or_else(|| app.path().download_dir().ok())
    {
      dialog = dialog.set_directory(directory);
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |path| {
      let _ = sender.send(path);
    });
    receiver
      .await
      .map_err(|_| "无法打开目录选择器".to_string())?
      .map(|path| {
        path.into_path()
          .map_err(|err| err.to_string())?
          .into_os_string()
          .into_string()
          .map_err(|_| "下载目录路径包含不支持的字符".to_string())
      })
      .transpose()
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, current_directory);
    Err("当前平台不支持选择下载目录".to_string())
  }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedLocalAttachment {
  name: String,
  mime_type: String,
  size: u64,
  is_binary: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  text_content: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  data_base64: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  preview_data_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  local_path: Option<String>,
}

#[cfg(desktop)]
fn infer_picked_mime(path: &std::path::Path) -> &'static str {
  let ext = path
    .extension()
    .and_then(|s| s.to_str())
    .map(|s| s.to_ascii_lowercase())
    .unwrap_or_default();
  match ext.as_str() {
    "png" => "image/png",
    "jpg" | "jpeg" => "image/jpeg",
    "webp" => "image/webp",
    "gif" => "image/gif",
    "bmp" => "image/bmp",
    "svg" => "image/svg+xml",
    "avif" => "image/avif",
    "heic" => "image/heic",
    "heif" => "image/heif",
    "ico" => "image/x-icon",
    "mp4" | "m4v" => "video/mp4",
    "webm" => "video/webm",
    "mov" => "video/quicktime",
    "mkv" => "video/x-matroska",
    "avi" => "video/x-msvideo",
    "mp3" => "audio/mpeg",
    "wav" => "audio/wav",
    "ogg" | "opus" => "audio/ogg",
    "m4a" => "audio/mp4",
    "flac" => "audio/flac",
    "aac" => "audio/aac",
    "pdf" => "application/pdf",
    "zip" => "application/zip",
    "7z" => "application/x-7z-compressed",
    "tar" => "application/x-tar",
    "gz" | "tgz" => "application/gzip",
    "json" => "application/json",
    "md" | "markdown" => "text/markdown",
    "csv" => "text/csv",
    "xml" => "application/xml",
    "html" | "htm" => "text/html",
    "txt" | "log" | "py" | "rs" | "ts" | "tsx" | "js" | "jsx" | "css" | "sql" | "sh"
    | "yaml" | "yml" | "toml" | "ini" => "text/plain",
    _ => "application/octet-stream",
  }
}

#[tauri::command]
async fn pick_local_attachment_files(
  app: AppHandle,
  webview: tauri::Webview,
  max_count: Option<usize>,
) -> Result<Vec<PickedLocalAttachment>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以选择附件".to_string());
  }
  #[cfg(desktop)]
  {
    use base64::Engine as _;
    use tauri_plugin_dialog::DialogExt;

    let cap = max_count.unwrap_or(6).clamp(1, 6);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app
      .dialog()
      .file()
      .set_parent(&webview.window())
      .pick_files(move |paths| {
        let _ = sender.send(paths);
      });
    let picked = receiver
      .await
      .map_err(|_| "无法打开文件选择器".to_string())?;
    let Some(file_paths) = picked else {
      return Ok(Vec::new());
    };
    const INLINE_UPLOAD_LIMIT: u64 = 20 * 1024 * 1024;
    let mut out = Vec::new();
    for fp in file_paths.into_iter().take(cap) {
      let Ok(path) = fp.into_path() else {
        continue;
      };
      let Ok(meta) = std::fs::metadata(&path) else {
        continue;
      };
      if !meta.is_file() {
        continue;
      }
      let size = meta.len();
      let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "file.bin".to_string());
      let abs_str = path.to_string_lossy().to_string();
      let mime = infer_picked_mime(&path).to_string();
      let is_img = mime.starts_with("image/");
      let is_media = is_img || mime.starts_with("video/") || mime.starts_with("audio/");

      if size > INLINE_UPLOAD_LIMIT {
        out.push(PickedLocalAttachment {
          name,
          mime_type: mime,
          size,
          is_binary: true,
          text_content: None,
          data_base64: None,
          preview_data_url: None,
          local_path: Some(abs_str),
        });
        continue;
      }

      let Ok(bytes) = std::fs::read(&path) else {
        continue;
      };
      if !is_media && bytes.len() <= 60 * 1024 && !bytes.contains(&0) {
        if let Ok(text) = std::str::from_utf8(&bytes) {
          out.push(PickedLocalAttachment {
            name,
            mime_type: mime,
            size,
            is_binary: false,
            text_content: Some(text.to_string()),
            data_base64: None,
            preview_data_url: None,
            local_path: Some(abs_str),
          });
          continue;
        }
      }
      let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
      let preview_data_url = if is_img && bytes.len() <= 12 * 1024 * 1024 {
        Some(format!("data:{mime};base64,{b64}"))
      } else {
        None
      };
      out.push(PickedLocalAttachment {
        name,
        mime_type: mime,
        size,
        is_binary: true,
        text_content: None,
        data_base64: Some(b64),
        preview_data_url,
        local_path: Some(abs_str),
      });
    }
    Ok(out)
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, max_count);
    Err("移动端请使用系统文件选择器".to_string())
  }
}

#[tauri::command]
async fn switch_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.switch_account(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn set_modal_active(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  active: bool,
) -> Result<ManagerSnapshot, String> {
  mgr.set_modal_active(&app, active).await
}

#[tauri::command]
async fn set_ui_zoom(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  zoom_percent: u16,
  persist: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以修改缩放比例".to_string());
  }
  mgr
    .set_ui_zoom(&app, zoom_percent, persist.unwrap_or(true))
    .await
}

#[tauri::command]
async fn set_desktop_drawer_open(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  open: bool,
) -> Result<(), String> {
  mgr.set_desktop_drawer_open(&app, open).await
}

#[tauri::command]
async fn set_desktop_left_pane_width(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  width: f64,
  top_offset: Option<f64>,
  viewport_width: Option<f64>,
  viewport_height: Option<f64>,
) -> Result<(), String> {
  mgr
    .set_desktop_left_pane_width(&app, width, top_offset, viewport_width, viewport_height)
    .await
}

#[tauri::command]
async fn set_app_theme(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  mode: String,
  effective_dark: bool,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以切换应用主题".to_string());
  }
  mgr.set_app_theme(&app, &mode, effective_dark).await
}

#[tauri::command]
async fn set_app_language(
  app: AppHandle,
  webview: tauri::Webview,
  language: String,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("Only the account manager can change the app language".to_string());
  }
  // Sinaps Hub: "id" (Bahasa Indonesia) punya mode native ketiga di Android
  // (AccountSessionLanguage), teks tray desktop sendiri, dan notifikasi Rust
  // (SessionManager::set_ui_language menerima "zh-CN" / "en" / "id").
  let english = match language.as_str() {
    "en" | "id" => true,
    "zh-CN" => false,
    _ => return Err("Unsupported app language".to_string()),
  };
  app.state::<Arc<SessionManager>>().set_ui_language(&language);

  #[cfg(desktop)]
  {
    let indonesian = language == "id";
    let (toggle, quit, tooltip) = if indonesian {
      ("Tampilkan / Sembunyikan Jendela", "Keluar dari Sinaps Hub", "Sinaps Hub · Pengelola Akun AI")
    } else if english {
      ("Show / Hide Window", "Quit Sinaps Hub", "Sinaps Hub · AI Account Manager")
    } else {
      ("显示 / 隐藏窗口", "退出Sinaps Hub", "Sinaps Hub · AI 助手账号切换器")
    };
    let items = app.state::<TrayItems>();
    items.toggle.set_text(toggle).map_err(|err| err.to_string())?;
    items.quit.set_text(quit).map_err(|err| err.to_string())?;
    if let Some(tray) = app.tray_by_id("main-tray") {
      tray.set_tooltip(Some(tooltip)).map_err(|err| err.to_string())?;
    }
  }

  #[cfg(mobile)]
  platform::mobile::set_ui_language(&app, english, language == "id").await?;

  Ok(())
}

#[tauri::command]
async fn open_official_site(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
) -> Result<ManagerSnapshot, String> {
  mgr.open_official_site(&app, &provider_id).await
}

#[tauri::command]
async fn resolve_uuid_conflict(
  mgr: State<'_, Arc<SessionManager>>,
  keep_provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  mgr.resolve_uuid_conflict(&keep_provider_id, &uuid).await
}

#[tauri::command]
async fn dismiss_notice(mgr: State<'_, Arc<SessionManager>>) -> Result<ManagerSnapshot, String> {
  Ok(mgr.dismiss_notice().await)
}

#[tauri::command]
async fn trigger_quota_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
) -> Result<ManagerSnapshot, String> {
  mgr.trigger_silent_sync(&app, true).await;
  Ok(mgr.get_snapshot().await)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn test_account_proxy(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  proxy_url: String,
  account_uuid: Option<String>,
  proxy_pool_id: Option<String>,
  proxy_pool_node_id: Option<String>,
  proxy_via_relay: Option<bool>,
) -> Result<ProxyTestResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以测试代理连接".to_string());
  }
  mgr
    .test_account_proxy(
      &app,
      &provider_id,
      &proxy_url,
      account_uuid.as_deref(),
      proxy_pool_id.as_deref(),
      proxy_pool_node_id.as_deref(),
      proxy_via_relay,
    )
    .await
}

#[tauri::command]
async fn update_relay_proxy_settings(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enabled: bool,
  pool_id: Option<String>,
  node_id: Option<String>,
  manual_url: Option<String>,
  bypass_tun: Option<bool>,
  enable_ipv6: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置全局前置线路代理".to_string());
  }
  mgr
    .update_relay_proxy_settings(
      &app,
      enabled,
      pool_id.as_deref(),
      node_id.as_deref(),
      manual_url.as_deref(),
      bypass_tun,
      enable_ipv6,
    )
    .await
}

#[tauri::command]
async fn fetch_subscription_nodes(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  source: String,
) -> Result<Vec<SubscriptionNode>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉取订阅节点".to_string());
  }
  mgr.fetch_subscription_nodes(&source).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn save_proxy_pool(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: Option<String>,
  name: String,
  raw_proxies: Vec<String>,
  timezone: Option<String>,
  account_keys: Vec<AccountKey>,
  subscription_url: Option<String>,
  node_filter: Option<String>,
  subscription_nodes: Option<Vec<SubscriptionNode>>,
  bypass_tun: Option<bool>,
  dynamic_rotating: Option<bool>,
  enable_ipv6: Option<bool>,
  country: Option<String>,
  free_auto_heal: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置代理池".to_string());
  }
  mgr
    .save_proxy_pool(
      &app,
      id.as_deref(),
      &name,
      &raw_proxies,
      timezone.as_deref(),
      &account_keys,
      subscription_url.as_deref(),
      node_filter.as_deref(),
      subscription_nodes,
      bypass_tun.unwrap_or(true),
      dynamic_rotating.unwrap_or(false),
      enable_ipv6,
      country.as_deref(),
      free_auto_heal.unwrap_or(false),
    )
    .await
}

#[tauri::command]
async fn sinaps_http_request(
  webview: tauri::Webview,
  request: sinaps_tools::SinapsHttpRequest,
) -> Result<sinaps_tools::SinapsHttpResponse, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  sinaps_tools::http_request(request).await
}

/// Sinaps Hub: tukar data Kantor WebView ↔ file sinkron (lihat sinaps_kantor_sync.rs).
#[tauri::command]
fn sinaps_kantor_exchange(
  webview: tauri::Webview,
  local: sinaps_kantor_sync::KantorSyncPart,
) -> Result<sinaps_kantor_sync::KantorSyncPart, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  // Gelombang G: kunci sementara mesin ikut bundel sebagai rekaman `lease`. Registry di
  // sinaps_leases tetap otoritatif; hasil gabung diterapkan balik (kunci perangkat lain).
  let now = storage::now_ms();
  let mut local = local;
  local.machine_locks.retain(|l| !l.lease && !l.machine_ref.starts_with(sinaps_kantor_sync::LEASE_REF_PREFIX));
  local.machine_locks.extend(sinaps_leases::export().into_iter().map(lease_to_lock));
  let merged = sinaps_kantor_sync::exchange(local, now)?;
  let incoming: Vec<sinaps_leases::LeaseRecord> = merged
    .machine_locks
    .iter()
    .filter(|l| l.lease && l.machine_ref.starts_with(sinaps_kantor_sync::LEASE_REF_PREFIX))
    .map(lock_to_lease)
    .collect();
  let lost = sinaps_leases::apply_remote(incoming, now);
  if !lost.is_empty() {
    use tauri::Emitter;
    let _ = webview.emit("sinaps-leases-lost", &lost);
  }
  Ok(merged)
}

fn lease_to_lock(r: sinaps_leases::LeaseRecord) -> sinaps_kantor_sync::KantorMachineLock {
  let (kind, id, label) = match &r.holder {
    Some(h) => (h.kind.clone(), h.id.clone(), h.label.clone()),
    None => (String::new(), String::new(), String::new()),
  };
  sinaps_kantor_sync::KantorMachineLock {
    machine_ref: format!("{}{}", sinaps_kantor_sync::LEASE_REF_PREFIX, r.machine_ref),
    machine_label: r.machine_label,
    owner: if id.is_empty() { None } else { Some(serde_json::json!({ "providerId": format!("lease:{kind}"), "uuid": id })) },
    owner_label: label,
    linked_at: r.acquired_at,
    based_on: r.based_on,
    updated_at: r.updated_at,
    released: r.released,
    lease: true,
    device: r.device,
    task: r.task,
    holder_kind: kind,
    heartbeat_at: r.heartbeat_at,
    ttl_ms: r.ttl_ms,
  }
}

fn lock_to_lease(l: &sinaps_kantor_sync::KantorMachineLock) -> sinaps_leases::LeaseRecord {
  let id = l
    .owner
    .as_ref()
    .and_then(|o| o.get("uuid"))
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .to_string();
  sinaps_leases::LeaseRecord {
    machine_ref: l.machine_ref.trim_start_matches(sinaps_kantor_sync::LEASE_REF_PREFIX).to_string(),
    machine_label: l.machine_label.clone(),
    holder: if id.is_empty() {
      None
    } else {
      Some(sinaps_leases::LeaseHolder { kind: l.holder_kind.clone(), id, label: l.owner_label.clone() })
    },
    task: l.task.clone(),
    lease_id: String::new(),
    device: l.device.clone(),
    acquired_at: l.linked_at,
    heartbeat_at: l.heartbeat_at,
    ttl_ms: l.ttl_ms,
    updated_at: l.updated_at,
    based_on: l.based_on,
    released: l.released,
  }
}

// ---- Gelombang L: cek sesi Muse / bangunkan VM / keepalive (skrip di WebView akun itu sendiri) ----

const SINAPS_SESSION_EVENT: &str = "sinaps-session-status";

async fn sinaps_session_run(app: &AppHandle, mgr: &Arc<SessionManager>, provider_id: &str, uuid: &str, wake: bool, trigger: &str) -> sinaps_session_check::SessionStatus {
  let key = sinaps_session_check::account_ref(provider_id, uuid);
  let _turn = sinaps_session_check::account_lock(&key).await;
  let eval = |js: String| {
    let app = app.clone();
    let mgr = Arc::clone(mgr);
    let (p, u) = (provider_id.to_string(), uuid.to_string());
    async move { mgr.sinaps_eval_in_account(&app, &p, &u, &js).await }
  };
  let st = sinaps_session_check::check(&eval, wake, trigger, &sinaps_session_check::Timing::default(), &sinaps_session_check::now_ms).await;
  let _ = sinaps_session_check::with_store(|s| s.record(&key, st.clone()));
  {
    use tauri::Emitter;
    let _ = app.emit(SINAPS_SESSION_EVENT, serde_json::json!({ "key": key, "status": st }));
  }
  st
}

#[tauri::command]
async fn sinaps_session_status(webview: tauri::Webview) -> Result<sinaps_session_check::Store, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_session_check::snapshot())
}

#[tauri::command]
async fn sinaps_session_check(
  webview: tauri::Webview,
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  provider_id: String,
  uuid: String,
  wake: bool,
) -> Result<sinaps_session_check::SessionStatus, String> {
  sinaps_manager_only(&webview)?;
  if provider_id != "muse" {
    return Err("SESSION_CHECK_MUSE_ONLY".to_string());
  }
  let mgr = Arc::clone(&mgr);
  Ok(sinaps_session_run(&app, &mgr, &provider_id, &uuid, wake, if wake { "wake" } else { "manual" }).await)
}

#[tauri::command]
async fn sinaps_session_set_keepalive(webview: tauri::Webview, provider_id: String, uuid: String, on: bool) -> Result<sinaps_session_check::Store, String> {
  sinaps_manager_only(&webview)?;
  let key = sinaps_session_check::account_ref(&provider_id, &uuid);
  sinaps_session_check::with_store(|s| s.entry(&key).keepalive = on)?;
  Ok(sinaps_session_check::snapshot())
}

#[tauri::command]
async fn sinaps_session_set_guard(webview: tauri::Webview, on: bool) -> Result<sinaps_session_check::Store, String> {
  sinaps_manager_only(&webview)?;
  sinaps_session_check::with_store(|s| s.guard_enabled = on)?;
  Ok(sinaps_session_check::snapshot())
}

/// Loop latar: tiap 30 menit, akun Muse yang keepalive-nya nyala dan sudah waktunya (aturan 6 jam/36 jam)
/// dicek tanpa membangunkan VM. Akun yang WebView-nya tidak hidup dicatat "notOpen" (dicoba lagi berikutnya).
async fn sinaps_session_keepalive_loop(app: AppHandle, mgr: Arc<SessionManager>) {
  loop {
    tokio::time::sleep(sinaps_session_check::KEEPALIVE_TICK).await;
    let refs = mgr.sinaps_muse_account_refs().await;
    let keys: Vec<String> = refs.iter().map(|(p, u)| sinaps_session_check::account_ref(p, u)).collect();
    let due = sinaps_session_check::snapshot().due(&keys, sinaps_session_check::now_ms() / 1000);
    for (p, u) in refs {
      if due.contains(&sinaps_session_check::account_ref(&p, &u)) {
        sinaps_session_run(&app, &mgr, &p, &u, false, "keepalive").await;
      }
    }
  }
}

fn sinaps_manager_only(webview: &tauri::Webview) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SinapsLeasesState {
  now: u64,
  ttl_ms: u64,
  leases: Vec<sinaps_leases::LeaseView>,
}

/// Gelombang G: kunci sementara mesin kerja (lihat sinaps_leases.rs).
#[tauri::command]
fn sinaps_leases_list(webview: tauri::Webview) -> Result<SinapsLeasesState, String> {
  sinaps_manager_only(&webview)?;
  let now = sinaps_leases::now_ms();
  Ok(SinapsLeasesState { now, ttl_ms: sinaps_leases::ttl(), leases: sinaps_leases::views(now) })
}

#[tauri::command]
fn sinaps_leases_acquire(
  webview: tauri::Webview,
  machine_ref: String,
  machine_label: String,
  holder: sinaps_leases::LeaseHolder,
  task: String,
  wait: bool,
) -> Result<sinaps_leases::AcquireResult, String> {
  sinaps_manager_only(&webview)?;
  if machine_ref.trim().is_empty() || holder.id.trim().is_empty() {
    return Err("LEASE_BAD_INPUT".to_string());
  }
  // Pemegang "agent" hanya boleh dibuat oleh loop agen di Rust, bukan dari WebView.
  if holder.kind == "agent" {
    return Err("LEASE_BAD_INPUT".to_string());
  }
  Ok(sinaps_leases::acquire(&machine_ref, &machine_label, holder, &task, wait, sinaps_leases::now_ms()))
}

#[tauri::command]
fn sinaps_leases_heartbeat(webview: tauri::Webview, machine_ref: String, lease_id: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_leases::heartbeat(&machine_ref, &lease_id, sinaps_leases::now_ms()))
}

#[tauri::command]
fn sinaps_leases_release(webview: tauri::Webview, machine_ref: String, lease_id: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_leases::release(&machine_ref, &lease_id, sinaps_leases::now_ms()))
}

#[tauri::command]
fn sinaps_leases_force_release(webview: tauri::Webview, machine_ref: String) -> Result<Option<String>, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_leases::force_release(&machine_ref, sinaps_leases::now_ms()))
}

#[tauri::command]
fn sinaps_leases_leave_queue(webview: tauri::Webview, machine_ref: String, holder_id: String) -> Result<(), String> {
  sinaps_manager_only(&webview)?;
  sinaps_leases::leave_queue(&machine_ref, &holder_id);
  Ok(())
}

#[tauri::command]
fn sinaps_leases_set_ttl(webview: tauri::Webview, ttl_ms: u64) -> Result<u64, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_leases::set_ttl(ttl_ms))
}

/// Sinaps Hub: status updater bertanda tangan untuk kartu Keamanan.
#[tauri::command]
fn sinaps_update_signing_status(webview: tauri::Webview) -> Result<updater::UpdateSigningStatus, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  Ok(updater::signing_status())
}

/// Sinaps Hub: tombol "Kendalikan" (adb). Gelombang I: kunci RSA adb milik app ada di brankas PIN
/// (`sinaps_adb_vault`, file `adb-key.pin`); kunci privat hanya di memori Rust setelah dibuka dengan PIN,
/// tidak pernah dikirim ke WebView dan tidak pernah ditulis ke log.
async fn sinaps_adb_key(create: bool) -> Result<Option<rsa::RsaPrivateKey>, String> {
  if let Some(key) = sinaps_adb_vault::current_key()? {
    return Ok(Some(key));
  }
  if !create {
    return Ok(None);
  }
  // RSA-2048 butuh beberapa detik di HP: jangan di thread async.
  let key = tauri::async_runtime::spawn_blocking(sinaps_adb::generate_key)
    .await
    .map_err(|e| format!("keygen task: {e}"))??;
  sinaps_adb_vault::store_new_key(key).map(Some)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SinapsAdbKeyStatus {
  exists: bool,
  fingerprint: Option<String>,
  error: Option<String>,
  /// Gelombang I: kunci ada tapi brankas PIN belum dibuka.
  locked: bool,
  /// Masih format lama; dipindah ke brankas saat dibuka dengan PIN.
  legacy: bool,
}

fn sinaps_adb_manager_only(webview: &tauri::Webview) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  Ok(())
}

#[tauri::command]
fn sinaps_adb_key_status(webview: tauri::Webview) -> Result<SinapsAdbKeyStatus, String> {
  sinaps_adb_manager_only(&webview)?;
  let st = sinaps_adb_vault::status();
  Ok(SinapsAdbKeyStatus { exists: st.exists, fingerprint: st.fingerprint, error: st.error, locked: st.locked, legacy: st.legacy })
}

/// Gelombang I: buka brankas kunci adb dengan PIN (diperiksa backend; salah 5x → terkunci 60 dtk).
/// Kunci format lama dipindah ke brankas di sini (kunci sama → perangkat tidak minta izin ulang).
#[tauri::command]
async fn sinaps_adb_unlock(webview: tauri::Webview, pin: String) -> Result<SinapsAdbKeyStatus, String> {
  sinaps_adb_manager_only(&webview)?;
  let st = tauri::async_runtime::spawn_blocking(move || sinaps_adb_vault::unlock(&pin))
    .await
    .map_err(|e| format!("unlock task: {e}"))??;
  Ok(SinapsAdbKeyStatus { exists: st.exists, fingerprint: st.fingerprint, error: st.error, locked: st.locked, legacy: st.legacy })
}

/// Gelombang I: kunci lagi brankas adb (dipanggil saat brankas PIN dikunci).
#[tauri::command]
fn sinaps_adb_lock(webview: tauri::Webview) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_adb_vault::lock();
  Ok(())
}

/// Hapus kunci adb app (perangkat harus mengizinkan kunci baru lagi).
#[tauri::command]
async fn sinaps_adb_key_reset(webview: tauri::Webview) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_adb_vault::reset()
}

/// Gelombang O: `address` boleh `relay:<machineId>`; `relay` opsional {workerUrl, token} hanya
/// untuk alamat relay dan disimpan di memori Rust (token dari brankas PIN, tidak pernah dilog /
/// dikembalikan ke UI). Stream scrcpy berikutnya memakai konfigurasi tersimpan itu.
#[tauri::command]
async fn sinaps_adb_connect(
  webview: tauri::Webview,
  address: String,
  relay: Option<sinaps_relay::RelayConfig>,
) -> Result<sinaps_adb::ConnectInfo, String> {
  sinaps_adb_manager_only(&webview)?;
  let key = sinaps_adb_key(true).await?.ok_or_else(|| "ADB_KEY_INVALID".to_string())?;
  sinaps_adb::connect(&address, &key, relay).await
}

/// Gelombang J: "Pasangkan dengan kode" (Wireless debugging Android 11+). Kunci adb app dari brankas PIN
/// dikirim ke perangkat lewat protokol pairing resmi AOSP (SPAKE2 + TLS 1.3); kode 6 digit tidak disimpan.
#[tauri::command]
async fn sinaps_adb_pair(webview: tauri::Webview, address: String, code: String) -> Result<sinaps_adb_pair::PairResult, String> {
  sinaps_adb_manager_only(&webview)?;
  let key = sinaps_adb_key(true).await?.ok_or_else(|| "ADB_KEY_INVALID".to_string())?;
  sinaps_adb_pair::pair(&address, &code, &key).await
}

#[tauri::command]
async fn sinaps_adb_screencap(webview: tauri::Webview, address: String) -> Result<sinaps_adb::Frame, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_adb::screencap(&address).await
}

#[tauri::command]
async fn sinaps_adb_input(webview: tauri::Webview, address: String, action: sinaps_adb::InputAction) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_adb::input(&address, action).await
}

/// Gelombang F: CPU/RAM/disk seluruh perangkat (untuk kartu "Mesin kerja"). Butuh sesi Kendalikan/ukur
/// yang sudah tersambung lewat sinaps_adb_connect.
#[tauri::command]
async fn sinaps_adb_stats(webview: tauri::Webview, address: String) -> Result<sinaps_adb::DeviceStats, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_adb::stats(&address).await
}

#[tauri::command]
async fn sinaps_adb_disconnect(webview: tauri::Webview, address: String) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_scrcpy::stop_address(&address).await;
  sinaps_adb::disconnect(&address).await;
  Ok(())
}

/// Gelombang L: layar live Kendalikan (scrcpy-server resmi v5.0.1, Apache-2.0). Kunci adb dari brankas PIN
/// (harus sudah dibuka). Pesan video biner dikirim lewat `on_event`; mengembalikan id sesi.
#[tauri::command]
async fn sinaps_adb_scrcpy_start(
  webview: tauri::Webview,
  address: String,
  on_event: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<u64, String> {
  sinaps_adb_manager_only(&webview)?;
  let key = sinaps_adb_key(false).await?.ok_or_else(|| "ADB_KEY_PIN_REQUIRED".to_string())?;
  let sink: sinaps_scrcpy::Sink = Arc::new(move |bytes: Vec<u8>| on_event.send(tauri::ipc::InvokeResponseBody::Raw(bytes)).is_ok());
  sinaps_scrcpy::start(&address, &key, sinaps_scrcpy::Opts::for_address(&address), sink).await
}

#[tauri::command]
async fn sinaps_adb_scrcpy_control(webview: tauri::Webview, id: u64, input: sinaps_scrcpy::ControlInput) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_scrcpy::control(id, input).await
}

#[tauri::command]
async fn sinaps_adb_scrcpy_stop(webview: tauri::Webview, id: u64) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_scrcpy::stop(id).await;
  Ok(())
}

/// Sinaps Hub Gelombang G: SSH (terminal + agen). Kunci privat SSH app tidak pernah dikirim ke WebView;
/// password datang dari brankas PIN di frontend per koneksi dan tidak disimpan di Rust.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SinapsSshConn {
  host: String,
  port: u16,
  user: String,
  /// "appKey" | "password"
  auth: String,
  #[serde(default)]
  password: Option<String>,
}

fn sinaps_ssh_auth(c: &SinapsSshConn) -> Result<(sinaps_ssh::Target, sinaps_ssh::Auth), String> {
  let dir = sinaps_ssh::data_dir()?;
  let auth = match c.auth.as_str() {
    "appKey" => sinaps_ssh::Auth::AppKey(Arc::new(sinaps_ssh::read_key_in(dir)?.ok_or_else(|| "SSH_KEY_MISSING".to_string())?)),
    "password" => sinaps_ssh::Auth::Password(c.password.clone().filter(|p| !p.is_empty()).ok_or_else(|| "SSH_PASSWORD_MISSING".to_string())?),
    _ => return Err("SSH_BAD_INPUT: auth".into()),
  };
  Ok((sinaps_ssh::Target { host: c.host.clone(), port: c.port, user: c.user.clone() }, auth))
}

#[tauri::command]
fn sinaps_ssh_key_status(webview: tauri::Webview) -> Result<sinaps_ssh::KeyStatus, String> {
  sinaps_adb_manager_only(&webview)?;
  Ok(sinaps_ssh::key_status_in(sinaps_ssh::data_dir()?))
}

#[tauri::command]
fn sinaps_ssh_key_create(webview: tauri::Webview) -> Result<sinaps_ssh::KeyStatus, String> {
  sinaps_adb_manager_only(&webview)?;
  let dir = sinaps_ssh::data_dir()?;
  sinaps_ssh::create_key_in(dir)?;
  Ok(sinaps_ssh::key_status_in(dir))
}

/// Hanya kunci publik OpenSSH (`ssh-ed25519 AAAA... sinaps@hub`).
#[tauri::command]
fn sinaps_ssh_key_public(webview: tauri::Webview) -> Result<Option<String>, String> {
  sinaps_adb_manager_only(&webview)?;
  Ok(sinaps_ssh::key_status_in(sinaps_ssh::data_dir()?).public_key)
}

#[tauri::command]
async fn sinaps_ssh_hostkey_check(webview: tauri::Webview, host: String, port: u16) -> Result<sinaps_ssh::HostKeyCheck, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_ssh::check_host(sinaps_ssh::data_dir()?, &host, port).await
}

/// Percayai sidik jari yang sudah ditampilkan ke Amaan. Sidik jari harus sama dengan yang disajikan
/// server SAAT INI (dicek ulang), jadi WebView tidak bisa menanam sidik jari sembarang.
#[tauri::command]
async fn sinaps_ssh_hostkey_trust(webview: tauri::Webview, host: String, port: u16, fingerprint: String, replace: bool) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  let dir = sinaps_ssh::data_dir()?;
  let now = sinaps_ssh::check_host(dir, &host, port).await?;
  if now.fingerprint != fingerprint {
    return Err(format!("SSH_HOSTKEY_CHANGED: old={fingerprint} new={}", now.fingerprint));
  }
  sinaps_ssh::trust_host(dir, &now.host_id, &now.fingerprint, &now.algorithm, replace, storage::now_ms())
}

#[tauri::command]
fn sinaps_ssh_hostkey_forget(webview: tauri::Webview, host: String, port: u16) -> Result<bool, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_ssh::forget_host(sinaps_ssh::data_dir()?, &sinaps_ssh::host_id(&host, port))
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SinapsSshDataEvent {
  session_id: String,
  data_b64: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SinapsSshClosedEvent {
  session_id: String,
  reason: String,
}

#[tauri::command]
async fn sinaps_ssh_open_shell(app: AppHandle, webview: tauri::Webview, conn: SinapsSshConn, cols: u32, rows: u32) -> Result<String, String> {
  sinaps_adb_manager_only(&webview)?;
  let (target, auth) = sinaps_ssh_auth(&conn)?;
  let sink: sinaps_ssh::ShellSink = Arc::new(move |ev| {
    use tauri::Emitter;
    match ev {
      sinaps_ssh::ShellEvent::Data { session_id, data } => {
        let _ = app.emit_to("manager", "sinaps-ssh-data", SinapsSshDataEvent { session_id, data_b64: sinaps_ssh::encode_b64(&data) });
      }
      sinaps_ssh::ShellEvent::Closed { session_id, reason } => {
        let _ = app.emit_to("manager", "sinaps-ssh-closed", SinapsSshClosedEvent { session_id, reason });
      }
    }
  });
  sinaps_ssh::open_shell(sinaps_ssh::data_dir()?, &target, &auth, cols, rows, sink).await
}

#[tauri::command]
fn sinaps_ssh_write(webview: tauri::Webview, session_id: String, data_b64: String) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_ssh::shell_write(&session_id, sinaps_ssh::decode_b64(&data_b64)?)
}

#[tauri::command]
fn sinaps_ssh_resize(webview: tauri::Webview, session_id: String, cols: u32, rows: u32) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_ssh::shell_resize(&session_id, cols, rows)
}

#[tauri::command]
fn sinaps_ssh_close(webview: tauri::Webview, session_id: String) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_ssh::shell_close(&session_id)
}

/// Sinaps Hub Gelombang H: terminal lokal "HP ini / PC ini" (sinaps_local). Event sama dengan SSH
/// (`sinaps-ssh-data` / `sinaps-ssh-closed`); id sesi uuid sehingga tidak bentrok dengan sesi SSH.
/// async: mode pipa (cadangan tanpa PTY) butuh konteks runtime tokio.
#[tauri::command]
async fn sinaps_local_shell_open(app: AppHandle, webview: tauri::Webview, cols: u32, rows: u32) -> Result<sinaps_local::OpenedShell, String> {
  sinaps_adb_manager_only(&webview)?;
  let sink: sinaps_ssh::ShellSink = Arc::new(move |ev| {
    use tauri::Emitter;
    match ev {
      sinaps_ssh::ShellEvent::Data { session_id, data } => {
        let _ = app.emit_to("manager", "sinaps-ssh-data", SinapsSshDataEvent { session_id, data_b64: sinaps_ssh::encode_b64(&data) });
      }
      sinaps_ssh::ShellEvent::Closed { session_id, reason } => {
        let _ = app.emit_to("manager", "sinaps-ssh-closed", SinapsSshClosedEvent { session_id, reason });
      }
    }
  });
  sinaps_local::open_shell(sinaps_ssh::data_dir()?, cols, rows, sink)
}

#[tauri::command]
fn sinaps_local_shell_write(webview: tauri::Webview, session_id: String, data_b64: String) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_local::shell_write(&session_id, sinaps_ssh::decode_b64(&data_b64)?)
}

#[tauri::command]
fn sinaps_local_shell_resize(webview: tauri::Webview, session_id: String, cols: u32, rows: u32) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_local::shell_resize(&session_id, cols, rows)
}

#[tauri::command]
fn sinaps_local_shell_close(webview: tauri::Webview, session_id: String) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_local::shell_close(&session_id)
}


/// Agent runtime di perangkat ini (Alpine lewat proot). Manager saja.
#[tauri::command]
fn sinaps_runtime_status(webview: tauri::Webview) -> Result<sinaps_runtime::RuntimeStatus, String> {
  sinaps_adb_manager_only(&webview)?;
  Ok(sinaps_runtime::status(sinaps_ssh::data_dir()?))
}

#[tauri::command]
async fn sinaps_runtime_install(webview: tauri::Webview, id: String, spec: String) -> Result<String, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_runtime::install_agent(sinaps_ssh::data_dir()?, &id, &spec).await
}

#[tauri::command]
async fn sinaps_runtime_run(webview: tauri::Webview, id: String, prompt: String) -> Result<String, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_runtime::run_agent(sinaps_ssh::data_dir()?, &id, &prompt).await
}

/// Tombol "Uji koneksi": perintah tetap `echo` + `uname`, bukan perintah bebas dari WebView.
#[tauri::command]
async fn sinaps_ssh_exec_once(webview: tauri::Webview, conn: SinapsSshConn) -> Result<sinaps_ssh::ExecResult, String> {
  sinaps_adb_manager_only(&webview)?;
  let (target, auth) = sinaps_ssh_auth(&conn)?;
  let opts = sinaps_ssh::ExecOptions { timeout_ms: 20_000, max_output: 4096, ..Default::default() };
  sinaps_ssh::exec(sinaps_ssh::data_dir()?, &target, &auth, "echo sinaps-ok; uname -sm", opts).await
}

#[tauri::command]
fn sinaps_exec_machines_set(webview: tauri::Webview, list: Vec<sinaps_exec::MachineConfig>) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_exec::set_machines(list)
}

/// Gelombang H: key sandbox untuk agen, hanya di memori proses (tidak ke disk/log/model).
/// Frontend memanggil ini setelah konfirmasi + PIN saat "Izinkan agen" dinyalakan untuk mesin sandbox.
#[tauri::command]
fn sinaps_sandbox_key_set(webview: tauri::Webview, kind: String, key: String) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  let key = zeroize::Zeroizing::new(key);
  sinaps_sandbox::set_key(&kind, &key)
}

/// Hapus key sandbox satu jenis, atau semua bila `kind` kosong (brankas dikunci).
#[tauri::command]
fn sinaps_sandbox_key_clear(webview: tauri::Webview, kind: Option<String>) -> Result<(), String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_sandbox::clear_key(kind.as_deref().filter(|k| !k.is_empty()));
  Ok(())
}

/// Jenis sandbox yang key-nya aktif (tanpa nilai key).
#[tauri::command]
fn sinaps_sandbox_key_status(webview: tauri::Webview) -> Result<Vec<String>, String> {
  sinaps_adb_manager_only(&webview)?;
  Ok(sinaps_sandbox::active_kinds())
}

#[tauri::command]
fn sinaps_exec_log_read(webview: tauri::Webview, machine_ref: String, limit: Option<usize>) -> Result<Vec<sinaps_exec::LogEntry>, String> {
  sinaps_adb_manager_only(&webview)?;
  sinaps_exec::read_log(&machine_ref, limit.unwrap_or(100))
}

/// Daftar mesin (tanpa rahasia) untuk pilihan "mesin CLI" di form agen.
#[tauri::command]
fn sinaps_exec_machines_list(webview: tauri::Webview) -> Result<Vec<sinaps_exec::MachineConfig>, String> {
  sinaps_adb_manager_only(&webview)?;
  Ok(sinaps_exec::machines())
}

#[tauri::command]
fn sinaps_exec_stop(webview: tauri::Webview, machine_ref: String) -> Result<bool, String> {
  sinaps_adb_manager_only(&webview)?;
  Ok(sinaps_exec::stop(&machine_ref))
}

/// Sinaps Hub Gelombang H: server MCP mesin untuk agen CLI (desktop + Android).
#[tauri::command]
fn sinaps_mcpm_status(webview: tauri::Webview) -> Result<sinaps_mcp_machines::MachinesMcpStatus, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_mcp_machines::status())
}

#[tauri::command]
async fn sinaps_mcpm_apply(
  webview: tauri::Webview,
  enabled: bool,
  port: u16,
  approval_mode: sinaps_mcp_machines::ApprovalMode,
) -> Result<sinaps_mcp_machines::MachinesMcpStatus, String> {
  sinaps_manager_only(&webview)?;
  sinaps_mcp_machines::apply(enabled, port, approval_mode).await
}

#[tauri::command]
fn sinaps_mcpm_pairing(webview: tauri::Webview, op: String) -> Result<serde_json::Value, String> {
  sinaps_manager_only(&webview)?;
  match op.as_str() {
    "start" => {
      let (code, expires_at_ms) = sinaps_mcp_machines::start_pairing()?;
      let st = sinaps_mcp_machines::status();
      Ok(serde_json::json!({ "code": code, "expiresAtMs": expires_at_ms, "pairUrl": format!("http://127.0.0.1:{}/pair", st.port), "endpoint": st.endpoint }))
    }
    "cancel" => {
      sinaps_mcp_machines::cancel_pairing();
      Ok(serde_json::json!({ "cancelled": true }))
    }
    _ => Err("Unknown pairing operation".to_string()),
  }
}

/// Token hanya dikembalikan ke jendela manager; frontend meminta PIN sebelum memanggil ini.
#[tauri::command]
fn sinaps_mcpm_token(webview: tauri::Webview, pin: String) -> Result<String, String> {
  sinaps_manager_only(&webview)?;
  // PIN diperiksa di backend; yang keluar token klien baru (token utama tidak pernah keluar).
  sinaps_mcp_machines::token_for_copy(&pin)
}

#[tauri::command]
async fn sinaps_mcpm_rotate_token(webview: tauri::Webview, pin: String) -> Result<sinaps_mcp_machines::MachinesMcpStatus, String> {
  sinaps_manager_only(&webview)?;
  sinaps_mcp_machines::rotate_token_with_pin(&pin).await
}

/// Daftarkan/ganti pemeriksa PIN di backend (dipanggil setelah PIN dibuat/diganti di Keamanan, dan
/// sekali saat PIN pertama dipakai untuk MCP bila backend belum punya).
#[tauri::command]
fn sinaps_mcpm_pin_sync(webview: tauri::Webview, pin: String, old_pin: Option<String>) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  // Gelombang I: kunci adb di brankas ikut dibungkus ulang dengan PIN baru. Urutan dibuat aman
  // (tinjauan Codex): PIN lama diverifikasi lewat penghitung salah-5x dulu, kunci adb dibungkus ulang,
  // baru PIN backend diganti; bila penggantian PIN gagal, bungkus ulang dibatalkan ke PIN lama.
  let rewrapped = match old_pin.as_deref() {
    Some(old) if old != pin && sinaps_mcp_machines::pin_is_set() && sinaps_adb_vault::status().exists => {
      if pin.len() != 6 || !pin.chars().all(|c| c.is_ascii_digit()) {
        return Err("MCPM_PIN_FORMAT".into());
      }
      sinaps_mcp_machines::verify_pin(old)?;
      sinaps_adb_vault::rewrap(old, &pin).map_err(|e| format!("ADB_KEY_REWRAP: {e}"))?;
      Some(old.to_string())
    }
    _ => None,
  };
  if let Err(e) = sinaps_mcp_machines::pin_sync(&pin, old_pin.as_deref()) {
    if let Some(old) = rewrapped {
      let _ = sinaps_adb_vault::rewrap(&pin, &old);
    }
    return Err(e);
  }
  Ok(true)
}

/// Gelombang V: perbaiki catatan PIN backend ke PIN brankas yang sudah terbukti benar di
/// frontend (brankas terbuka / verifikasi frontend lolos) tetapi ditolak catatan backend.
/// Hanya jendela manager; kunci ADB tidak disentuh.
#[tauri::command]
fn sinaps_mcpm_pin_repair(webview: tauri::Webview, pin: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  sinaps_mcp_machines::pin_repair(&pin)?;
  Ok(true)
}

/// Gelombang I: apakah kartu persetujuan ini (perintah mesin berbahaya) butuh PIN backend.
#[tauri::command]
fn sinaps_approval_pin_required(webview: tauri::Webview, approval_id: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_pin_gate::required(&approval_id))
}

/// Gelombang I: PIN untuk satu kartu berbahaya; diperiksa backend (salah 5x → terkunci 60 dtk).
#[tauri::command]
fn sinaps_approval_pin_confirm(webview: tauri::Webview, approval_id: String, pin: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  sinaps_pin_gate::confirm(&approval_id, &pin)?;
  Ok(true)
}

#[tauri::command]
fn sinaps_mcpm_approvals(webview: tauri::Webview) -> Result<Vec<serde_json::Value>, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_mcp_machines::pending_approvals())
}

#[tauri::command]
fn sinaps_mcpm_answer(webview: tauri::Webview, id: String, decision: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_mcp_machines::answer_approval(&id, &decision))
}

// ---------------------------------------------------------------------------------------------
// Gelombang K: API Muse (OpenAI-compatible dari akun Muse di app) + Master.
// ---------------------------------------------------------------------------------------------
#[tauri::command]
fn sinaps_museapi_status(webview: tauri::Webview) -> Result<sinaps_muse_api::MuseApiStatus, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_muse_api::status())
}

#[tauri::command]
async fn sinaps_museapi_apply(webview: tauri::Webview, input: sinaps_muse_api::ApplyInput) -> Result<sinaps_muse_api::MuseApiStatus, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api::apply(input).await
}

/// Buat API key klien (butuh PIN backend). Teks key hanya dikembalikan sekali.
#[tauri::command]
fn sinaps_museapi_create_key(webview: tauri::Webview, pin: String, label: String) -> Result<String, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api::create_key(&pin, &label)
}

#[tauri::command]
fn sinaps_museapi_rotate_key(webview: tauri::Webview, pin: String, id: String) -> Result<String, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api::rotate_key(&pin, &id)
}

#[tauri::command]
fn sinaps_museapi_revoke_key(webview: tauri::Webview, id: String) -> Result<bool, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api::revoke_key(&id)
}

#[tauri::command]
async fn sinaps_master_state(webview: tauri::Webview, mgr: State<'_, Arc<SessionManager>>, master_id: Option<String>) -> Result<sinaps_muse_api_driver::MasterView, String> {
  sinaps_manager_only(&webview)?;
  Ok(sinaps_muse_api_driver::master_state(&mgr, master_id.as_deref()).await)
}

#[tauri::command]
async fn sinaps_master_send(webview: tauri::Webview, app: tauri::AppHandle, mgr: State<'_, Arc<SessionManager>>, master_id: Option<String>, text: String, lang: String, setups: Option<std::collections::HashMap<String, sinaps_muse_api_driver::AiSetup>>) -> Result<sinaps_muse_api_driver::MasterView, String> {
  sinaps_manager_only(&webview)?;
  let mgr = Arc::clone(&mgr);
  sinaps_muse_api_driver::master_send(app, mgr, master_id.as_deref(), text, lang.starts_with("id"), setups.unwrap_or_default()).await
}

#[tauri::command]
async fn sinaps_voice_note(webview: tauri::Webview, app: tauri::AppHandle, lang: String) -> Result<serde_json::Value, String> {
  sinaps_manager_only(&webview)?;
  #[cfg(mobile)]
  {
    let r = platform::mobile::voice_note(&app, &lang).await?;
    Ok(serde_json::json!({ "text": r.text, "cancelled": r.cancelled }))
  }
  #[cfg(not(mobile))]
  {
    let _ = (app, lang);
    Err("VN native hanya di Android, ketik saja.".into())
  }
}

#[tauri::command]
async fn sinaps_master_set_members(webview: tauri::Webview, mgr: State<'_, Arc<SessionManager>>, master_id: Option<String>, order: Vec<String>, disabled: Vec<String>) -> Result<sinaps_muse_api_driver::MasterView, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api_driver::master_set_members(&mgr, master_id.as_deref(), order, disabled).await
}

#[tauri::command]
async fn sinaps_master_set_mode(webview: tauri::Webview, mgr: State<'_, Arc<SessionManager>>, master_id: Option<String>, query: Option<String>) -> Result<sinaps_muse_api_driver::MasterView, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api_driver::master_set_mode(&mgr, master_id.as_deref(), query).await
}

#[tauri::command]
async fn sinaps_master_clear(webview: tauri::Webview, mgr: State<'_, Arc<SessionManager>>, master_id: Option<String>) -> Result<sinaps_muse_api_driver::MasterView, String> {
  sinaps_manager_only(&webview)?;
  sinaps_muse_api_driver::master_clear(&mgr, master_id.as_deref()).await
}

/// Notifikasi sistem untuk kartu persetujuan mesin (supaya terlihat walau app di latar belakang).
fn sinaps_machine_approval_notify(app: &tauri::AppHandle, payload: &serde_json::Value) {
  use tauri_plugin_notification::{NotificationExt, PermissionState};
  let notif = app.notification();
  if notif.permission_state().unwrap_or(PermissionState::Denied) != PermissionState::Granted {
    return;
  }
  let client = payload.get("client").and_then(|v| v.as_str()).unwrap_or("MCP");
  let machine = payload.get("machine").and_then(|v| v.as_str()).unwrap_or("");
  let title = session_manager::ui_text("机器命令等待批准", "Machine command needs approval", "Perintah mesin menunggu persetujuan");
  let body = format!("{client} → {machine}");
  let _ = notif.builder().title(title).body(body).show();
}

/// Sinaps Hub: ekstensi Chrome (Windows/WebView2 saja).
#[tauri::command]
fn sinaps_extensions_status(webview: tauri::Webview) -> Result<sinaps_extensions::ExtensionsStatus, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  sinaps_extensions::status()
}

#[tauri::command]
fn sinaps_extensions_set_enabled(
  webview: tauri::Webview,
  enabled: bool,
) -> Result<sinaps_extensions::ExtensionsStatus, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  sinaps_extensions::set_enabled(enabled)
}

#[tauri::command]
fn sinaps_extensions_remove(
  webview: tauri::Webview,
  folder: String,
) -> Result<sinaps_extensions::ExtensionsStatus, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  sinaps_extensions::remove(&folder)
}

/// Pilih folder ekstensi yang sudah dibongkar lewat dialog, lalu salin. None = dibatalkan.
#[tauri::command]
async fn sinaps_extensions_install(
  app: AppHandle,
  webview: tauri::Webview,
) -> Result<Option<sinaps_extensions::ExtensionsStatus>, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  #[cfg(windows)]
  {
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog().file().set_parent(&webview.window()).pick_folder(move |path| {
      let _ = sender.send(path);
    });
    let picked = receiver.await.map_err(|_| "Could not open the folder picker".to_string())?;
    let Some(picked) = picked else {
      return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let result = tokio::task::spawn_blocking(move || sinaps_extensions::install_from_folder(&path))
      .await
      .map_err(|e| e.to_string())??;
    Ok(Some(result))
  }
  #[cfg(not(windows))]
  {
    let _ = app;
    Err("Chrome extensions are only available in the Windows (PC) version".to_string())
  }
}

/// Sinaps Hub: kode pairing MCP 6 digit (desktop). `start` membuat kode 5 menit sekali pakai,
/// `cancel` membatalkannya. Klien MCP lokal menukar kode lewat POST /pair.
#[tauri::command]
async fn sinaps_mcp_pairing(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  op: String,
) -> Result<serde_json::Value, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  #[cfg(desktop)]
  {
    match op.as_str() {
      "start" => {
        let status = mgr.get_local_mcp_status();
        if !status.running {
          return Err("Turn on the local MCP server first".to_string());
        }
        let (code, expires_at_ms) = mcp_bridge::start_mcp_pairing();
        Ok(serde_json::json!({
          "code": code,
          "expiresAtMs": expires_at_ms,
          "pairUrl": format!("http://127.0.0.1:{}/pair", status.port),
          "endpoint": status.endpoint,
        }))
      }
      "cancel" => {
        mcp_bridge::cancel_mcp_pairing();
        Ok(serde_json::json!({ "cancelled": true }))
      }
      _ => Err("Unknown pairing operation".to_string()),
    }
  }
  #[cfg(not(desktop))]
  {
    let _ = (mgr, op);
    Err("MCP pairing is only available on the desktop app".to_string())
  }
}

/// Sinaps Hub: gelembung mengambang & ambil alih HP (Android). `phoneAction` hanya boleh
/// dipanggil Hub setelah kartu persetujuan disetujui; di sini dibatasi ke operasi yang dikenal.
#[tauri::command]
async fn sinaps_phone_control(
  app: AppHandle,
  webview: tauri::Webview,
  op: String,
  badge: Option<i32>,
  action: Option<String>,
  x: Option<f64>,
  y: Option<f64>,
  text: Option<String>,
) -> Result<serde_json::Value, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  const OPS: &[&str] = &[
    "bubbleStatus",
    "bubbleStart",
    "bubbleStop",
    "bubbleBadge",
    "openOverlaySettings",
    "accessibilityStatus",
    "openAccessibilitySettings",
    "phoneAction",
    // Gelombang H: Termux di HP ini (status / minta izin RUN_COMMAND / nyalakan sshd).
    "termuxStatus",
    "termuxRequestPermission",
    "termuxStartSshd",
  ];
  if !OPS.contains(&op.as_str()) {
    return Err("Unknown phone operation".to_string());
  }
  const ACTIONS: &[&str] = &["back", "home", "recents", "notifications", "tap", "type", "read"];
  if op == "phoneAction" && !action.as_deref().is_some_and(|a| ACTIONS.contains(&a)) {
    return Err("Unknown phone action".to_string());
  }
  #[cfg(mobile)]
  {
    let args = serde_json::json!({
      "op": op,
      "badge": badge.unwrap_or(0).max(0),
      "action": action.unwrap_or_default(),
      "x": x.unwrap_or(0.0),
      "y": y.unwrap_or(0.0),
      "text": text,
    });
    return platform::mobile::phone_control(&app, args).await;
  }
  #[cfg(not(mobile))]
  {
    let _ = (app, badge, action, x, y, text);
    Err("Floating bubble and phone control are only available on Android".to_string())
  }
}

/// Sinaps Hub: apakah app berjalan di emulator / mesin cloud (proxy publik diblokir).
#[tauri::command]
fn sinaps_environment(webview: tauri::Webview) -> Result<sinaps_env::SinapsEnvironment, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  Ok(sinaps_env::environment())
}

/// Sinaps Hub: mode desktop per akun/situs (hanya Android; di PC halaman sudah versi desktop).
#[tauri::command]
async fn sinaps_set_desktop_mode(
  app: AppHandle,
  webview: tauri::Webview,
  provider_id: String,
  uuid: Option<String>,
  mode: String,
) -> Result<serde_json::Value, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  if !matches!(mode.as_str(), "on" | "off" | "default") {
    return Err("Invalid desktop mode".to_string());
  }
  #[cfg(mobile)]
  {
    return platform::mobile::set_desktop_mode(&app, &provider_id, uuid.as_deref(), &mode).await;
  }
  #[cfg(not(mobile))]
  {
    let _ = (app, provider_id, uuid);
    Err("Desktop mode is only needed on Android".to_string())
  }
}

#[tauri::command]
async fn sinaps_get_desktop_modes(app: AppHandle, webview: tauri::Webview) -> Result<serde_json::Value, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  #[cfg(mobile)]
  {
    return platform::mobile::get_desktop_modes(&app).await;
  }
  #[cfg(not(mobile))]
  {
    let _ = app;
    Ok(serde_json::json!({ "modes": {} }))
  }
}

#[tauri::command]
async fn sinaps_resource_usage(webview: tauri::Webview) -> Result<sinaps_tools::SinapsResourceUsage, String> {
  if webview.label() != "manager" {
    return Err("Only the manager window can call this".to_string());
  }
  Ok(sinaps_tools::resource_usage().await)
}

#[tauri::command]
async fn fetch_free_proxies(
  webview: tauri::Webview,
  country: String,
  protocols: Option<Vec<String>>,
  limit: Option<usize>,
) -> Result<free_proxy::FreeProxyFetchResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置代理池".to_string());
  }
  free_proxy::fetch_free_proxies(&country, &protocols.unwrap_or_default(), limit).await
}

#[tauri::command]
async fn list_free_proxy_countries(
  webview: tauri::Webview,
) -> Result<Vec<free_proxy::FreeProxyCountry>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置代理池".to_string());
  }
  free_proxy::list_free_proxy_countries().await
}

#[tauri::command]
async fn fetch_webshare_proxies(webview: tauri::Webview, api_key: String) -> Result<Vec<String>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置代理池".to_string());
  }
  free_proxy::fetch_webshare_proxies(&api_key).await
}

#[tauri::command]
fn get_pool_dead_nodes(webview: tauri::Webview, pool_id: String) -> Result<Vec<String>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置代理池".to_string());
  }
  Ok(proxy_bridge::pool_dead_nodes(&pool_id))
}

#[tauri::command]
async fn set_account_proxy_lock(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  locked: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置代理池".to_string());
  }
  mgr.set_account_proxy_lock(&app, &provider_id, &uuid, locked).await
}

#[tauri::command]
async fn rotate_account_proxy_session(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以刷新代理会话".to_string());
  }
  mgr
    .rotate_account_proxy_session(&app, &provider_id, &uuid)
    .await
}

#[tauri::command]
async fn delete_proxy_pool(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  pool_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除代理池".to_string());
  }
  mgr.delete_proxy_pool(&app, &pool_id).await
}

#[tauri::command]
async fn test_proxy_pool(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  raw_proxies: Vec<String>,
  subscription_nodes: Option<Vec<SubscriptionNode>>,
  bypass_tun: Option<bool>,
  enable_ipv6: Option<bool>,
) -> Result<Vec<session_manager::ProxyPoolNodeTestResult>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以测速代理池".to_string());
  }
  mgr
    .test_proxy_pool(
      &app,
      &provider_id,
      &raw_proxies,
      subscription_nodes,
      bypass_tun.unwrap_or(true),
      enable_ipv6,
    )
    .await
}

#[tauri::command]
async fn check_accounts_proxy_health(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
) -> Result<Vec<session_manager::AccountProxyHealthResult>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以检测代理延迟".to_string());
  }
  mgr.check_accounts_proxy_health(&provider_id).await
}

#[tauri::command]
async fn reload_account(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以刷新账号".to_string());
  }
  mgr.reload_account(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn clear_account_data(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以清理账号缓存".to_string());
  }
  mgr.clear_account_data(&app, &provider_id, &uuid).await
}

#[tauri::command]
async fn update_app_settings(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  minimize_to_tray: bool,
  global_shortcut: String,
  auto_approve: Option<bool>,
  isolate_same_proxy_keep_alive: Option<bool>,
  max_warm_desktop_views: Option<u8>,
  idle_reclaim_mins: Option<u16>,
  silent_sync_interval_mins: Option<u16>,
  enable_protocol_transport: Option<bool>,
  ui_zoom_percent: Option<u16>,
  reply_notification_enabled: Option<bool>,
  reply_sound_enabled: Option<bool>,
  reply_sound_preset: Option<String>,
  reply_sound_volume: Option<u8>,
  reply_sound_custom_name: Option<String>,
  reply_sound_custom_data_url: Option<String>,
  clear_reply_sound_custom: Option<bool>,
  notify_only_when_background: Option<bool>,
  download_directory: Option<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以修改应用设置".to_string());
  }
  mgr
    .update_app_settings(
      &app,
      minimize_to_tray,
      &global_shortcut,
      auto_approve,
      isolate_same_proxy_keep_alive,
      max_warm_desktop_views,
      idle_reclaim_mins,
      silent_sync_interval_mins,
      enable_protocol_transport,
      ui_zoom_percent,
      reply_notification_enabled,
      reply_sound_enabled,
      reply_sound_preset,
      reply_sound_volume,
      reply_sound_custom_name,
      reply_sound_custom_data_url,
      clear_reply_sound_custom,
      notify_only_when_background,
      download_directory,
    )
    .await
}

#[tauri::command]
async fn test_reply_notification(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enable_popup: bool,
  enable_sound: bool,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以测试通知".to_string());
  }
  mgr.test_reply_notification(&app, enable_popup, enable_sound).await
}

#[tauri::command]
async fn switch_direct_chat_topic(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  topic_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以切换对话话题".to_string());
  }
  mgr
    .switch_direct_chat_topic(&app, &provider_id, &uuid, &topic_id)
    .await
}

#[tauri::command]
async fn delete_direct_chat_topic(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
  uuid: String,
  topic_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除历史话题".to_string());
  }
  mgr
    .delete_direct_chat_topic(&app, &provider_id, &uuid, &topic_id)
    .await
}

#[tauri::command]
async fn save_prompt_template(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: Option<String>,
  shortcut: String,
  title: String,
  content: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以保存提示词模板".to_string());
  }
  mgr
    .save_prompt_template(&app, id.as_deref(), &shortcut, &title, &content)
    .await
}

#[tauri::command]
async fn delete_prompt_template(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除提示词模板".to_string());
  }
  mgr.delete_prompt_template(&app, &id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn upsert_note(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: Option<String>,
  title: String,
  content: String,
  tags: Vec<String>,
  pinned: bool,
  source_label: Option<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以保存笔记".to_string());
  }
  mgr
    .upsert_note(
      &app,
      id.as_deref(),
      &title,
      &content,
      tags,
      pinned,
      source_label.as_deref(),
    )
    .await
}

#[tauri::command]
async fn delete_note(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  note_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除笔记".to_string());
  }
  mgr.delete_note(&app, &note_id).await
}

#[tauri::command]
async fn set_ai_note_access(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enabled: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以切换 AI 笔记本权限".to_string());
  }
  mgr.set_ai_note_access(&app, enabled).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn resolve_ai_note_action(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  scope: String,
  target_id: String,
  msg_id: String,
  action_id: String,
  approve: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以处理 AI 笔记请求".to_string());
  }
  mgr
    .resolve_ai_note_action(&app, &scope, &target_id, &msg_id, &action_id, approve)
    .await
}

#[tauri::command]
async fn undo_ai_note_action(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  scope: String,
  target_id: String,
  msg_id: String,
  action_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以撤销 AI 笔记操作".to_string());
  }
  mgr
    .undo_ai_note_action(&app, &scope, &target_id, &msg_id, &action_id)
    .await
}

#[tauri::command]
async fn export_note_markdown(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  note_id: String,
) -> Result<session_manager::ExportChatMarkdownResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导出笔记".to_string());
  }
  mgr.export_note_markdown(&app, &note_id).await
}

#[tauri::command]
async fn add_custom_provider(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  name: String,
  short_name: Option<String>,
  entry_url: String,
  allowed_hosts: Option<Vec<String>>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以添加自定义站点".to_string());
  }
  mgr
    .add_custom_provider(
      &app,
      &name,
      short_name.as_deref(),
      &entry_url,
      allowed_hosts.unwrap_or_default(),
    )
    .await
}

#[tauri::command]
async fn delete_custom_provider(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  provider_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除自定义站点".to_string());
  }
  mgr.delete_custom_provider(&app, &provider_id).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserBridgeUpdateResponse {
  snapshot: ManagerSnapshot,
  status: BrowserBridgeStatus,
}

#[tauri::command]
async fn get_browser_bridge_status(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<BrowserBridgeStatus, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以查看浏览器伴侣状态".to_string());
  }
  #[cfg(desktop)]
  {
    Ok(mgr.get_browser_bridge_status().await)
  }
  #[cfg(not(desktop))]
  {
    let _ = mgr;
    Ok(BrowserBridgeStatus {
      supported: false,
      enabled: false,
      running: false,
      port: storage::DEFAULT_BROWSER_BRIDGE_PORT,
      connected_clients: 0,
      last_error: None,
      extension_dir: None,
    })
  }
}

#[tauri::command]
async fn get_local_mcp_status(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<LocalMcpStatus, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以查看本地 MCP 状态".to_string());
  }
  #[cfg(desktop)]
  {
    Ok(mgr.get_local_mcp_status())
  }
  #[cfg(not(desktop))]
  {
    let _ = mgr;
    Ok(LocalMcpStatus {
      supported: false,
      enabled: false,
      running: false,
      port: storage::default_local_mcp_port(),
      token: String::new(),
      endpoint: String::new(),
      last_error: None,
    })
  }
}

#[tauri::command]
async fn update_local_mcp_server(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enabled: bool,
  port: u16,
  regenerate_token: Option<bool>,
) -> Result<LocalMcpStatus, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置本地 MCP Server".to_string());
  }
  #[cfg(desktop)]
  {
    let (_snap, status) = mgr
      .update_local_mcp_server(&app, enabled, port, regenerate_token.unwrap_or(false))
      .await?;
    Ok(status)
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, enabled, port, regenerate_token);
    Err("本地 MCP Server 仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn upsert_mcp_server(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config: McpServerConfig,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以管理 MCP 扩展".to_string());
  }
  #[cfg(desktop)]
  {
    mgr.upsert_mcp_server(&app, config).await
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, config);
    Err("MCP 扩展仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn delete_mcp_server(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以管理 MCP 扩展".to_string());
  }
  #[cfg(desktop)]
  {
    mgr.delete_mcp_server(&app, &id).await
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, id);
    Err("MCP 扩展仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn test_mcp_server(
  webview: tauri::Webview,
  config: McpServerConfig,
) -> Result<McpToolTestResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以测试 MCP 扩展".to_string());
  }
  #[cfg(desktop)]
  {
    match mcp_bridge::list_server_tools(&config).await {
      Ok(tools) => Ok(McpToolTestResult {
        ok: true,
        tools,
        error: None,
      }),
      Err(err) => Ok(McpToolTestResult {
        ok: false,
        tools: Vec::new(),
        error: Some(err),
      }),
    }
  }
  #[cfg(not(desktop))]
  {
    let _ = config;
    Err("MCP 扩展仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn update_browser_bridge_config(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  enabled: bool,
  port: u16,
  max_agent_steps: u8,
  require_approval_for_sensitive: bool,
  regenerate_token: Option<bool>,
) -> Result<BrowserBridgeUpdateResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置浏览器伴侣".to_string());
  }
  #[cfg(desktop)]
  {
    let (snapshot, status) = mgr
      .update_browser_bridge_config(
        &app,
        enabled,
        port,
        max_agent_steps,
        require_approval_for_sensitive,
        regenerate_token.unwrap_or(false),
      )
      .await?;
    Ok(BrowserBridgeUpdateResponse { snapshot, status })
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, enabled, port, max_agent_steps, require_approval_for_sensitive, regenerate_token);
    Err("浏览器伴侣仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn open_browser_extension_dir(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<String, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以打开浏览器扩展目录".to_string());
  }
  #[cfg(desktop)]
  {
    mgr.open_browser_extension_dir().await
  }
  #[cfg(not(desktop))]
  {
    let _ = mgr;
    Err("浏览器伴侣仅支持桌面端".to_string())
  }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImChannelSaveResponse {
  snapshot: ManagerSnapshot,
  statuses: Vec<ImChannelRuntimeStatus>,
}

#[tauri::command]
async fn get_im_channel_statuses(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<Vec<ImChannelRuntimeStatus>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以查看消息通道状态".to_string());
  }
  #[cfg(desktop)]
  {
    Ok(mgr.get_im_channel_statuses().await)
  }
  #[cfg(not(desktop))]
  {
    let _ = mgr;
    Ok(Vec::new())
  }
}

#[tauri::command]
async fn save_im_channel(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  channel: ImChannelConfig,
) -> Result<ImChannelSaveResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以保存消息通道配置".to_string());
  }
  #[cfg(desktop)]
  {
    let (snapshot, statuses) = mgr.save_im_channel(&app, channel).await?;
    Ok(ImChannelSaveResponse { snapshot, statuses })
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, channel);
    Err("外部消息通道仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn delete_im_channel(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  channel_id: String,
) -> Result<ImChannelSaveResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除消息通道".to_string());
  }
  #[cfg(desktop)]
  {
    let (snapshot, statuses) = mgr.delete_im_channel(&app, channel_id).await?;
    Ok(ImChannelSaveResponse { snapshot, statuses })
  }
  #[cfg(not(desktop))]
  {
    let _ = (app, mgr, channel_id);
    Err("外部消息通道仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn start_wechat_ilink_qr_login(
  webview: tauri::Webview,
  base_url: Option<String>,
) -> Result<ImWechatQrStartResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发起微信扫码绑定".to_string());
  }
  #[cfg(desktop)]
  {
    crate::im_channel::start_wechat_qr_login(
      base_url
        .as_deref()
        .unwrap_or(storage::DEFAULT_WECHAT_ILINK_BASE_URL),
    )
    .await
  }
  #[cfg(not(desktop))]
  {
    let _ = base_url;
    Err("微信 iLink 通道仅支持桌面端".to_string())
  }
}

#[tauri::command]
async fn poll_wechat_ilink_qr_login(
  webview: tauri::Webview,
  base_url: Option<String>,
  qrcode: String,
) -> Result<ImWechatQrPollResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以轮询微信扫码状态".to_string());
  }
  #[cfg(desktop)]
  {
    crate::im_channel::poll_wechat_qr_login(
      base_url
        .as_deref()
        .unwrap_or(storage::DEFAULT_WECHAT_ILINK_BASE_URL),
      &qrcode,
    )
    .await
  }
  #[cfg(not(desktop))]
  {
    let _ = (base_url, qrcode);
    Err("微信 iLink 通道仅支持桌面端".to_string())
  }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn update_cloud_sync_config(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config: CloudSyncRequestConfig,
  sync_passphrase: String,
  auto_sync_enabled: bool,
  auto_pull_on_startup: bool,
  auto_push_on_auth: bool,
  auto_pull_on_resume: bool,
  auto_push_interval_mins: u16,
  auto_include_proxy: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置云端自动同步".to_string());
  }
  mgr
    .update_cloud_sync_config(
      &app,
      config,
      &sync_passphrase,
      auto_sync_enabled,
      auto_pull_on_startup,
      auto_push_on_auth,
      auto_pull_on_resume,
      auto_push_interval_mins,
      auto_include_proxy,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn export_cloud_sync_config_qr(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config: CloudSyncRequestConfig,
  sync_passphrase: String,
  auto_sync_enabled: bool,
  auto_pull_on_startup: bool,
  auto_push_on_auth: bool,
  auto_pull_on_resume: bool,
  auto_push_interval_mins: u16,
  auto_include_proxy: bool,
) -> Result<CloudSyncConfigQrResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以生成云同步配置码".to_string());
  }
  mgr
    .export_cloud_sync_config_qr(
      config,
      sync_passphrase,
      auto_sync_enabled,
      auto_pull_on_startup,
      auto_push_on_auth,
      auto_pull_on_resume,
      auto_push_interval_mins,
      auto_include_proxy,
    )
    .await
}

#[tauri::command]
async fn import_cloud_sync_config_uri(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config_uri: String,
  pull_now: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入云同步配置码".to_string());
  }
  mgr
    .import_cloud_sync_config_uri(&app, config_uri, pull_now.unwrap_or(true))
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn update_webdav_auto_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  url: String,
  username: String,
  password: String,
  filename: Option<String>,
  sync_passphrase: String,
  auto_sync_enabled: bool,
  auto_pull_on_startup: bool,
  auto_push_interval_mins: u16,
  auto_include_proxy: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以配置 WebDAV 自动同步".to_string());
  }
  mgr
    .update_webdav_auto_sync(
      &app,
      &url,
      &username,
      &password,
      filename.as_deref(),
      &sync_passphrase,
      auto_sync_enabled,
      auto_pull_on_startup,
      auto_push_interval_mins,
      auto_include_proxy,
    )
    .await
}

#[tauri::command]
async fn export_sync_bundle(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  passphrase: String,
  include_proxy: Option<bool>,
  account_keys: Option<Vec<String>>,
) -> Result<ExportSyncBundleResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导出同步备份".to_string());
  }
  mgr
    .export_sync_bundle(
      &app,
      passphrase,
      include_proxy.unwrap_or(false),
      account_keys,
    )
    .await
}

#[tauri::command]
async fn import_sync_bundle(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  bundle_json: String,
  passphrase: String,
  include_proxy: Option<bool>,
) -> Result<ImportSyncBundleResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以导入同步备份".to_string());
  }
  mgr
    .import_sync_bundle(&app, bundle_json, passphrase, include_proxy.unwrap_or(false))
    .await
}

#[tauri::command]
async fn start_lan_sync_share(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  passphrase: Option<String>,
  include_proxy: Option<bool>,
  account_keys: Option<Vec<String>>,
) -> Result<LanSyncShareInfo, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以开启局域网同步".to_string());
  }
  mgr
    .start_lan_sync_share(
      &app,
      passphrase,
      include_proxy.unwrap_or(false),
      account_keys,
    )
    .await
}

#[tauri::command]
async fn start_relay_sync_share(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  relay_url: Option<String>,
  include_proxy: Option<bool>,
  account_keys: Option<Vec<String>>,
) -> Result<LanSyncShareInfo, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以开启加密中转同步".to_string());
  }
  mgr
    .start_relay_sync_share(
      &app,
      relay_url,
      include_proxy.unwrap_or(false),
      account_keys,
    )
    .await
}

#[tauri::command]
async fn stop_lan_sync_share(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以停止同步共享".to_string());
  }
  mgr.stop_lan_sync_share(&app).await
}

#[tauri::command]
async fn pull_lan_sync_share(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  address: String,
  passphrase: String,
  include_proxy: Option<bool>,
) -> Result<ImportSyncBundleResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉取局域网同步".to_string());
  }
  mgr
    .pull_lan_sync_share(&app, address, passphrase, include_proxy.unwrap_or(false))
    .await
}

#[tauri::command]
async fn scan_sync_qr_code(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<ScanQrResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以调用扫码同步".to_string());
  }
  mgr.scan_sync_qr_code(&app).await
}

#[tauri::command]
async fn test_cloud_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config: CloudSyncRequestConfig,
) -> Result<CloudSyncTestResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以测试云端同步".to_string());
  }
  mgr.test_cloud_sync(&app, config).await
}

#[tauri::command]
async fn push_cloud_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config: CloudSyncRequestConfig,
  passphrase: String,
  include_proxy: Option<bool>,
  account_keys: Option<Vec<String>>,
) -> Result<CloudSyncPushResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以上传云端同步".to_string());
  }
  mgr
    .push_cloud_sync(
      &app,
      config,
      passphrase,
      include_proxy.unwrap_or(false),
      account_keys,
    )
    .await
}

#[tauri::command]
async fn pull_cloud_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  config: CloudSyncRequestConfig,
  passphrase: String,
  include_proxy: Option<bool>,
) -> Result<ImportSyncBundleResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉取云端同步".to_string());
  }
  mgr
    .pull_cloud_sync(&app, config, passphrase, include_proxy.unwrap_or(false))
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn self_hosted_sync_auth(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  url: String,
  username: String,
  password: String,
  invite_code: Option<String>,
  sync_passphrase: String,
  is_register: bool,
  sync_realtime_enabled: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以登录自建同步服务".to_string());
  }
  mgr
    .self_hosted_sync_auth(
      &app,
      url,
      username,
      password,
      invite_code,
      sync_passphrase,
      is_register,
      sync_realtime_enabled.unwrap_or(true),
    )
    .await
}

#[tauri::command]
async fn self_hosted_sync_list_devices(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<Vec<self_hosted_sync::SelfHostedDeviceInfo>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以查看已登录设备".to_string());
  }
  mgr.self_hosted_sync_list_devices(&app).await
}

#[tauri::command]
async fn self_hosted_sync_revoke_device(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  device_id: String,
) -> Result<Vec<self_hosted_sync::SelfHostedDeviceInfo>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以踢出同步设备".to_string());
  }
  mgr.self_hosted_sync_revoke_device(&app, &device_id).await
}

#[tauri::command]
async fn self_hosted_sync_logout(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以退出自建同步登录".to_string());
  }
  mgr.self_hosted_sync_logout(&app).await
}

#[tauri::command]
async fn self_hosted_sync_pull_events_now(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉取实时消息".to_string());
  }
  mgr.self_hosted_sync_pull_events_now(&app).await
}

#[tauri::command]
async fn test_webdav_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  url: String,
  username: String,
  password: String,
  filename: Option<String>,
) -> Result<WebDavTestResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以测试 WebDAV 同步".to_string());
  }
  mgr
    .test_webdav_sync(&app, url, username, password, filename)
    .await
}

#[tauri::command]
async fn push_webdav_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  url: String,
  username: String,
  password: String,
  filename: Option<String>,
  passphrase: String,
  include_proxy: Option<bool>,
  account_keys: Option<Vec<String>>,
) -> Result<WebDavPushResult, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以上传 WebDAV 同步".to_string());
  }
  mgr
    .push_webdav_sync(
      &app,
      url,
      username,
      password,
      filename,
      passphrase,
      include_proxy.unwrap_or(false),
      account_keys,
    )
    .await
}

#[tauri::command]
async fn pull_webdav_sync(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  url: String,
  username: String,
  password: String,
  filename: Option<String>,
  passphrase: String,
  include_proxy: Option<bool>,
) -> Result<ImportSyncBundleResponse, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉取 WebDAV 同步".to_string());
  }
  mgr
    .pull_webdav_sync(
      &app,
      url,
      username,
      password,
      filename,
      passphrase,
      include_proxy.unwrap_or(false),
    )
    .await
}

#[tauri::command]
async fn select_group_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: Option<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以切换群聊".to_string());
  }
  mgr.select_group_chat(&app, group_id).await
}

#[tauri::command]
async fn create_group_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  name: String,
  members: Vec<AccountKey>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以创建群聊".to_string());
  }
  mgr.create_group_chat(&app, name, members).await
}

#[tauri::command]
async fn update_group_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  name: String,
  members: Vec<AccountKey>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以编辑群聊".to_string());
  }
  mgr.update_group_chat(&app, group_id, name, members).await
}

#[tauri::command]
async fn delete_group_chat(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除群聊".to_string());
  }
  mgr.delete_group_chat(&app, group_id).await
}

#[tauri::command]
async fn send_group_message(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  content: String,
  target_members: Option<Vec<AccountKey>>,
  auto_channels: Option<Vec<String>>,
  attachments: Option<Vec<crate::protocol_client::DirectUploadAttachment>>,
  reply_to_id: Option<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以发送群聊消息".to_string());
  }
  mgr
    .send_group_message(&app, group_id, content, target_members, auto_channels, attachments, reply_to_id)
    .await
}

#[tauri::command]
async fn retry_group_message(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  msg_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以重试群聊消息".to_string());
  }
  mgr.retry_group_message(&app, group_id, msg_id).await
}

#[tauri::command]
async fn resolve_group_approval(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  msg_id: String,
  decision: String,
  input_text: Option<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以处理群聊授权".to_string());
  }
  mgr
    .resolve_group_approval(&app, group_id, msg_id, decision, input_text)
    .await
}

#[tauri::command]
async fn load_cached_media(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  cache_file: String,
) -> Result<CachedMediaPayload, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以读取媒体缓存".to_string());
  }
  mgr.load_cached_media(&app, cache_file).await
}

#[tauri::command]
async fn save_cached_media_to_downloads(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  cache_file: String,
  suggested_name: Option<String>,
) -> Result<String, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以保存附件".to_string());
  }
  mgr
    .save_cached_media_to_downloads(&app, cache_file, suggested_name)
    .await
}

#[tauri::command]
async fn sync_group_message_reply(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  msg_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以同步群聊回复".to_string());
  }
  mgr.sync_group_message_reply(&app, group_id, msg_id).await
}

#[tauri::command]
async fn clear_group_messages(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以清空群聊记录".to_string());
  }
  mgr.clear_group_messages(group_id).await
}

#[tauri::command]
async fn start_group_new_topic(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  keep_shared_context: bool,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以开启新话题".to_string());
  }
  mgr.start_group_new_topic(group_id, keep_shared_context).await
}

#[tauri::command]
async fn update_group_knowledge(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  shared_context: String,
  shared_skills: Vec<GroupSharedSkill>,
  member_roles: Vec<GroupMemberRole>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以保存群聊知识配置".to_string());
  }
  let snap = mgr
    .update_group_knowledge(group_id.clone(), shared_context, shared_skills, member_roles)
    .await?;
  mgr.enqueue_group_upsert_by_id(&app, &group_id).await;
  Ok(snap)
}

#[tauri::command]
async fn append_group_shared_context(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  snippet: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以沉淀群聊上下文".to_string());
  }
  let snap = mgr
    .append_group_shared_context(group_id.clone(), snippet)
    .await?;
  mgr.enqueue_group_upsert_by_id(&app, &group_id).await;
  Ok(snap)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn upsert_external_agent(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: Option<String>,
  kind: ExternalAgentKind,
  name: String,
  base_url: String,
  api_key: String,
  model: String,
  command: String,
  args: Vec<String>,
  workdir: Option<String>,
  provider_preset: Option<String>,
  supports_vision: Option<bool>,
  enable_computer_use: Option<bool>,
  enable_machine_tools: Option<bool>,
  cli_machine_ref: Option<String>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以管理 API / CLI 成员".to_string());
  }
  let res = mgr
    .upsert_external_agent(
      id,
      kind,
      name,
      base_url,
      api_key,
      model,
      command,
      args,
      workdir,
      provider_preset,
      supports_vision,
      enable_computer_use,
      enable_machine_tools,
      cli_machine_ref,
    )
    .await?;
  mgr.push_local_host_presence(&app).await;
  Ok(res)
}

#[tauri::command]
async fn fetch_openai_models(
  webview: tauri::Webview,
  base_url: String,
  api_key: String,
) -> Result<Vec<String>, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以拉取模型列表".to_string());
  }
  group_transport::fetch_openai_models(&base_url, &api_key).await
}

#[tauri::command]
async fn check_desktop_control_permissions(
  webview: tauri::Webview,
) -> Result<desktop_tools::DesktopPermissionStatus, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以检查桌面控制权限".to_string());
  }
  Ok(desktop_tools::check_permissions())
}

#[tauri::command]
async fn open_desktop_permission_settings(
  webview: tauri::Webview,
  kind: String,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以打开权限设置".to_string());
  }
  desktop_tools::open_permission_settings(&kind)
}

#[tauri::command]
async fn update_computer_use_settings(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  settings: ComputerUseSettings,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以修改桌面控制设置".to_string());
  }
  mgr.update_computer_use_settings(&app, settings).await
}

#[tauri::command]
async fn stop_desktop_control(
  app: AppHandle,
  webview: tauri::Webview,
) -> Result<(), String> {
  use tauri::Emitter;

  if webview.label() != "manager" {
    return Err("仅账号管理页可以停止桌面控制".to_string());
  }
  desktop_tools::trigger_emergency_stop();
  let _ = app.emit(
    "desktop-control-progress",
    desktop_tools::DesktopControlProgress {
      active: false,
      step: 0,
      max_steps: 0,
      action: "已手动停止".to_string(),
      target_name: String::new(),
    },
  );
  Ok(())
}

#[tauri::command]
async fn resolve_desktop_approval(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  approval_id: String,
  decision: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以处理桌面控制审批".to_string());
  }
  mgr
    .resolve_desktop_approval_by_id(&app, &approval_id, &decision)
    .await
}

#[tauri::command]
async fn delete_external_agent(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  id: String,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以删除 API / CLI 成员".to_string());
  }
  let res = mgr.delete_external_agent(id).await?;
  mgr.push_local_host_presence(&app).await;
  Ok(res)
}

#[tauri::command]
async fn update_group_workflow(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  workflow_mode: GroupWorkflowMode,
  max_relay_hops: u8,
  commander: Option<AccountKey>,
  cross_member_context: Option<bool>,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以修改协作模式".to_string());
  }
  mgr
    .update_group_workflow(group_id, workflow_mode, max_relay_hops, commander, cross_member_context)
    .await
}

#[tauri::command]
async fn reset_group_thread_binding(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  group_id: String,
  member: AccountKey,
) -> Result<ManagerSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以重置成员绑定会话".to_string());
  }
  mgr.reset_group_thread_binding(group_id, member).await
}

#[tauri::command]
async fn get_site_adapters(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<SiteAdaptersSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以查看站点适配规则".to_string());
  }
  Ok(mgr.get_site_adapters().await)
}

#[tauri::command]
async fn save_site_adapter_overrides(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
  raw_json: String,
) -> Result<SiteAdaptersSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以保存站点适配规则".to_string());
  }
  mgr.save_site_adapter_overrides(raw_json).await
}

#[tauri::command]
async fn reset_site_adapter_overrides(
  mgr: State<'_, Arc<SessionManager>>,
  webview: tauri::Webview,
) -> Result<SiteAdaptersSnapshot, String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以重置站点适配规则".to_string());
  }
  mgr.reset_site_adapter_overrides().await
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Result<UpdateCheckResult, String> {
  updater::check_for_updates(&app).await
}

#[tauri::command]
async fn download_and_install_update(
  app: AppHandle,
  request: InstallUpdateRequest,
) -> Result<InstallUpdateOutcome, String> {
  updater::download_and_install_update(&app, request).await
}

#[tauri::command]
async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
  updater::open_external_url(&app, &url).await
}

#[tauri::command]
async fn get_community_qr(force: Option<bool>) -> Result<updater::CommunityQrInfo, String> {
  updater::fetch_community_qr(force.unwrap_or(false)).await
}

#[tauri::command]
async fn window_control(
  app: AppHandle,
  webview: tauri::Webview,
  action: String,
) -> Result<(), String> {
  if webview.label() != "manager" {
    return Err("仅账号管理页可以控制主窗口".to_string());
  }
  #[cfg(desktop)]
  {
    let Some(win) = app.get_window("main") else {
      return Ok(());
    };
    match action.as_str() {
      "start_dragging" => {
        win.start_dragging().map_err(|e| format!("窗口拖拽失败: {e}"))?;
      }
      "minimize" => {
        win.minimize().map_err(|e| format!("最小化失败: {e}"))?;
      }
      "toggle_maximize" => {
        let max = win.is_maximized().unwrap_or(false);
        if max {
          win.unmaximize().map_err(|e| format!("还原窗口失败: {e}"))?;
        } else {
          win.maximize().map_err(|e| format!("最大化失败: {e}"))?;
        }
      }
      "close" => {
        win.close().map_err(|e| format!("关闭窗口失败: {e}"))?;
      }
      _ => {}
    }
  }
  #[cfg(not(desktop))]
  let _ = (app, action);
  Ok(())
}

#[cfg(desktop)]
fn resolve_default_app_data_dir() -> Option<std::path::PathBuf> {
  #[cfg(target_os = "macos")]
  {
    return std::env::var_os("HOME").map(|home| {
      std::path::PathBuf::from(home)
        .join("Library")
        .join("Application Support")
        .join("id.amaan.sinapshub")
    });
  }
  #[cfg(windows)]
  {
    return std::env::var_os("APPDATA")
      .map(|appdata| std::path::PathBuf::from(appdata).join("id.amaan.sinapshub"));
  }
  #[cfg(all(not(target_os = "macos"), not(windows)))]
  {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
      return Some(std::path::PathBuf::from(xdg).join("id.amaan.sinapshub"));
    }
    std::env::var_os("HOME").map(|home| {
      std::path::PathBuf::from(home)
        .join(".local")
        .join("share")
        .join("id.amaan.sinapshub")
    })
  }
}

#[cfg(desktop)]
fn try_forward_cue_callback_from_cli() -> bool {
  use std::io::Write;

  let mut args = std::env::args().skip(1);
  let mut callback_url: Option<String> = None;
  while let Some(arg) = args.next() {
    if arg == "--cue-callback" {
      callback_url = args.next();
      break;
    }
  }
  let Some(raw_url) = callback_url else {
    return false;
  };
  let Some(app_data_dir) = resolve_default_app_data_dir() else {
    return true;
  };
  let Ok(port_raw) = std::fs::read_to_string(app_data_dir.join("cue-callback-port")) else {
    return true;
  };
  let Ok(port) = port_raw.trim().parse::<u16>() else {
    return true;
  };
  let query = url::form_urlencoded::Serializer::new(String::new())
    .append_pair("url", &raw_url)
    .finish();
  if let Ok(mut stream) = std::net::TcpStream::connect(("127.0.0.1", port)) {
    let req = format!(
      "GET /cue-callback?{query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(req.as_bytes());
    let _ = stream.flush();
  }
  true
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // Android/iOS: rustls punya dua provider (ring + aws-lc-rs); tanpa provider
  // bawaan, WSS pertama (relay/Muse Noise) panic sebelum terkirim.
  sinaps_relay::ensure_crypto_provider();
  #[cfg(desktop)]
  if try_forward_cue_callback_from_cli() {
    return;
  }

  let builder = tauri::Builder::default()
    .plugin(tauri_plugin_notification::init());

  #[cfg(desktop)]
  let builder = builder
    .plugin(tauri_plugin_global_shortcut::Builder::new().build())
    .plugin(tauri_plugin_dialog::init());

  #[cfg(mobile)]
  let builder = builder.plugin(platform::mobile::init());

  builder
    .setup(|app| {
      let app_data_dir = app.path().app_data_dir()?;
      sinaps_extensions::init(&app_data_dir);
      sinaps_kantor_sync::init(&app_data_dir);
      updater::init_signing_log(&app_data_dir);
      sinaps_adb::init(&app_data_dir);
      sinaps_adb_vault::init(&app_data_dir);
      sinaps_leases::init(&app_data_dir);
      {
        use tauri::Emitter;
        let handle = app.handle().clone();
        sinaps_leases::set_notifier(Box::new(move || {
          let _ = handle.emit("sinaps-leases-changed", ());
        }));
      }
      sinaps_ssh::init(&app_data_dir);
      sinaps_exec::init(&app_data_dir);
      sinaps_mcp_machines::init(&app_data_dir);
      let app_data_dir_k = app_data_dir.clone();
      {
        use tauri::Emitter;
        let handle = app.handle().clone();
        sinaps_mcp_machines::set_emitter(Arc::new(move |event: &str, payload: &serde_json::Value| {
          let _ = handle.emit(event, payload.clone());
          if event == sinaps_mcp_machines::APPROVAL_EVENT {
            sinaps_machine_approval_notify(&handle, payload);
          }
        }));
        tauri::async_runtime::spawn(sinaps_mcp_machines::start_if_enabled());
      }
      let session_mgr = Arc::new(SessionManager::new(app_data_dir));
      app.manage(Arc::clone(&session_mgr));
      // Gelombang K: API Muse (mati bawaan) + Master.
      sinaps_muse_api::init(&app_data_dir_k);
      sinaps_muse_api::set_pin_verifier(Arc::new(|pin: &str| sinaps_mcp_machines::verify_pin(pin)));
      sinaps_muse_api_driver::master_init(&app_data_dir_k);
      sinaps_muse_api_driver::AppMuseDriver::install(app.handle().clone(), Arc::clone(&session_mgr));
      tauri::async_runtime::spawn(sinaps_muse_api::start_if_enabled());
      sinaps_session_check::init(&app_data_dir_k);
      tauri::async_runtime::spawn(sinaps_session_keepalive_loop(app.handle().clone(), Arc::clone(&session_mgr)));

      #[cfg(desktop)]
      {
        use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
        use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

        let toggle_item = MenuItem::with_id(app, "tray_toggle", "Tampilkan / Sembunyikan Jendela", true, None::<&str>)?;
        let sep_item = PredefinedMenuItem::separator(app)?;
        let quit_item = MenuItem::with_id(app, "tray_quit", "Keluar dari Sinaps Hub", true, None::<&str>)?;
        let tray_menu = Menu::with_items(app, &[&toggle_item, &sep_item, &quit_item])?;
        let tray_icon = match app.default_window_icon().cloned() {
          Some(icon) => icon,
          None => tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?,
        };
        let _tray = TrayIconBuilder::with_id("main-tray")
          .icon(tray_icon)
          .menu(&tray_menu)
          // Sinaps Hub: teks awal = Indonesia (bawaan instalasi baru); frontend
          // langsung mengirim set_app_language saat start untuk bahasa tersimpan.
          .tooltip("Sinaps Hub · Pengelola Akun AI")
          .show_menu_on_left_click(false)
          .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "tray_toggle" => SessionManager::toggle_main_window(app_handle),
            "tray_quit" => {
              QUIT_REQUESTED.store(true, Ordering::SeqCst);
              app_handle.exit(0);
            }
            _ => {}
          })
          .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
              button: MouseButton::Left,
              button_state: MouseButtonState::Up,
              ..
            } = event
            {
              SessionManager::toggle_main_window(tray.app_handle());
            }
          })
          .build(app)?;
        app.manage(TrayItems {
          toggle: toggle_item,
          quit: quit_item,
        });
        SessionManager::register_desktop_stop_shortcut(app.handle());

        let main_window_builder = tauri::window::WindowBuilder::new(app, "main")
          .title(APP_TITLE)
          .inner_size(1240.0, 800.0)
          .min_inner_size(760.0, 520.0);
        #[cfg(target_os = "macos")]
        let main_window_builder = main_window_builder
          .title_bar_style(tauri::TitleBarStyle::Overlay)
          .hidden_title(true);
        #[cfg(windows)]
        let main_window_builder = main_window_builder.decorations(false);
        let main_window = main_window_builder.build()?;

        let manager_builder =
          tauri::webview::WebviewBuilder::new("manager", tauri::WebviewUrl::App("index.html".into()))
            .disable_drag_drop_handler()
            .on_navigation(|url| {
              url.scheme() == "tauri"
                || url.domain() == Some("tauri.localhost")
                || (cfg!(dev) && url.host_str() == Some("localhost"))
            });

        let _manager_wv = main_window.add_child(
          manager_builder,
          tauri::LogicalPosition::new(0.0, 0.0),
          tauri::LogicalSize::new(1240.0, 800.0),
        )?;
        let initial_zoom = session_mgr.ui_zoom_factor();
        #[cfg(windows)]
        platform::lock_windows_manager_webview_zoom(&_manager_wv, initial_zoom);
        #[cfg(not(windows))]
        let _ = _manager_wv.set_zoom(initial_zoom);

        let app_for_resize = app.handle().clone();
        let mgr_for_resize = Arc::clone(&session_mgr);
        main_window.on_window_event(move |event| match event {
          tauri::WindowEvent::Resized(_)
          | tauri::WindowEvent::Moved(_)
          | tauri::WindowEvent::ScaleFactorChanged { .. } => {
            let app_inner = app_for_resize.clone();
            let mgr_inner = Arc::clone(&mgr_for_resize);
            tauri::async_runtime::spawn(async move {
              mgr_inner.recompute_desktop_bounds(&app_inner).await;
            });
          }
          tauri::WindowEvent::Focused(focused) => {
            mgr_for_resize.set_main_window_focused(*focused);
            if *focused {
              let app_inner = app_for_resize.clone();
              let mgr_inner = Arc::clone(&mgr_for_resize);
              tauri::async_runtime::spawn(async move {
                mgr_inner.trigger_silent_sync(&app_inner, false).await;
                mgr_inner.trigger_cloud_pull_on_resume(&app_inner, 60_000);
              });
            }
          }
          tauri::WindowEvent::CloseRequested { api, .. } => {
            if !QUIT_REQUESTED.load(Ordering::SeqCst) && mgr_for_resize.minimize_to_tray_enabled() {
              api.prevent_close();
              mgr_for_resize.set_main_window_focused(false);
              if let Some(win) = app_for_resize.get_window("main") {
                let _ = win.hide();
              }
            }
          }
          _ => {}
        });
      }

      #[cfg(mobile)]
      {
        let _ = APP_TITLE;
        let mobile_wv = tauri::WebviewWindowBuilder::new(
          app,
          "manager",
          tauri::WebviewUrl::App("index.html".into()),
        )
        .build()?;
        #[cfg(target_os = "ios")]
        let _ = mobile_wv.set_zoom(session_mgr.ui_zoom_factor());
        let app_for_mobile = app.handle().clone();
        let mgr_for_mobile = Arc::clone(&session_mgr);
        mobile_wv.on_window_event(move |event| {
          if let tauri::WindowEvent::Focused(true) = event {
            mgr_for_mobile.trigger_cloud_pull_on_resume(&app_for_mobile, 60_000);
          }
        });
      }

      {
        use tauri::Emitter;
        use tauri_plugin_notification::NotificationExt;
        let app_notif = app.handle().clone();
        let mgr_notif = Arc::clone(&session_mgr);
        let _ = app.notification().on_action(move |performed| {
          if performed.action_id() == "dismiss" {
            return;
          }
          #[cfg(desktop)]
          if let Some(win) = app_notif.get_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
          }
          if let Some(notif_id) = performed.notification().map(|n| n.id()) {
            if let Some(target) = mgr_notif.take_notification_target(notif_id) {
              let _ = app_notif.emit("notification-open-target", &target);
            }
          }
        });
      }

      let app_for_boot = app.handle().clone();
      let mgr_for_boot = Arc::clone(&session_mgr);
      #[cfg(desktop)]
      if matches!(
        std::env::var("MAAM_PROTOCOL_SMOKE_TEST").as_deref(),
        Ok("1") | Ok("cue")
      ) {
        let app_smoke = app.handle().clone();
        let mgr_smoke = Arc::clone(&session_mgr);
        tauri::async_runtime::spawn(async move {
          mgr_smoke.run_protocol_smoke_test(&app_smoke).await;
        });
      }
      tauri::async_runtime::spawn(async move {
        mgr_for_boot.run_startup_tasks(&app_for_boot).await;
      });
      // Sinaps Hub: health-check berkala pool proxy gratis (tiap 10 menit).
      {
        let app_heal = app.handle().clone();
        let mgr_heal = Arc::clone(&session_mgr);
        tauri::async_runtime::spawn(async move {
          loop {
            tokio::time::sleep(std::time::Duration::from_secs(10 * 60)).await;
            mgr_heal.heal_free_proxy_pools(&app_heal).await;
          }
        });
      }

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      get_manager_state,
      select_provider,
      add_account,
      rename_account,
      test_account_proxy,
      update_relay_proxy_settings,
      fetch_subscription_nodes,
      save_proxy_pool,
      fetch_free_proxies,
      set_account_proxy_lock,
      get_pool_dead_nodes,
      list_free_proxy_countries,
      fetch_webshare_proxies,
      sinaps_http_request,
      sinaps_resource_usage,
      sinaps_set_desktop_mode,
      sinaps_environment,
      sinaps_phone_control,
      sinaps_mcp_pairing,
      sinaps_extensions_status,
      sinaps_kantor_exchange,
      sinaps_update_signing_status,
      sinaps_adb_key_status,
      sinaps_adb_key_reset,
      sinaps_adb_unlock,
      sinaps_adb_lock,
      sinaps_adb_connect,
      sinaps_adb_screencap,
      sinaps_adb_input,
      sinaps_adb_scrcpy_start,
      sinaps_adb_scrcpy_control,
      sinaps_adb_scrcpy_stop,
      sinaps_adb_stats,
      sinaps_leases_list,
      sinaps_leases_acquire,
      sinaps_leases_heartbeat,
      sinaps_leases_release,
      sinaps_leases_force_release,
      sinaps_leases_leave_queue,
      sinaps_leases_set_ttl,
      sinaps_adb_disconnect,
      sinaps_session_status,
      sinaps_session_check,
      sinaps_session_set_keepalive,
      sinaps_session_set_guard,
      sinaps_adb_pair,
      sinaps_ssh_key_status,
      sinaps_ssh_key_create,
      sinaps_ssh_key_public,
      sinaps_ssh_hostkey_check,
      sinaps_ssh_hostkey_trust,
      sinaps_ssh_hostkey_forget,
      sinaps_local_shell_open,
      sinaps_local_shell_write,
      sinaps_local_shell_resize,
      sinaps_local_shell_close,
      sinaps_runtime_status,
      sinaps_runtime_install,
      sinaps_runtime_run,
      sinaps_ssh_open_shell,
      sinaps_ssh_write,
      sinaps_ssh_resize,
      sinaps_ssh_close,
      sinaps_ssh_exec_once,
      sinaps_exec_machines_set,
      sinaps_sandbox_key_set,
      sinaps_sandbox_key_clear,
      sinaps_sandbox_key_status,
      sinaps_exec_machines_list,
      sinaps_exec_log_read,
      sinaps_exec_stop,
      sinaps_mcpm_status,
      sinaps_mcpm_apply,
      sinaps_mcpm_pairing,
      sinaps_mcpm_token,
      sinaps_mcpm_rotate_token,
      sinaps_mcpm_pin_sync,
      sinaps_mcpm_pin_repair,
      sinaps_mcpm_approvals,
      sinaps_mcpm_answer,
      sinaps_museapi_status,
      sinaps_museapi_apply,
      sinaps_museapi_create_key,
      sinaps_museapi_rotate_key,
      sinaps_museapi_revoke_key,
      sinaps_master_state,
      sinaps_master_send,
      sinaps_voice_note,
      sinaps_master_set_members,
      sinaps_master_set_mode,
      sinaps_master_clear,
      sinaps_approval_pin_required,
      sinaps_approval_pin_confirm,
      sinaps_extensions_set_enabled,
      sinaps_extensions_remove,
      sinaps_extensions_install,
      sinaps_get_desktop_modes,
      rotate_account_proxy_session,
      delete_proxy_pool,
      test_proxy_pool,
      check_accounts_proxy_health,
      copy_account_cookie,
      import_account_cookies,
      cookie_vault_status,
      restore_account_session,
      backup_account_session,
      delete_account_session_backup,
      start_cue_browser_login,
      import_cue_token_or_cookies,
      refresh_cue_account_status,
      sync_cue_agents,
      select_cue_agent,
      save_cue_custom_role,
      delete_cue_custom_role,
      logout_cue_account,
      start_xiaodou_qr_login,
      poll_xiaodou_qr_login,
      logout_xiaodou_account,
      start_dot_browser_login,
      cancel_dot_browser_login,
      complete_dot_oauth_callback,
      logout_dot_account,
      send_xiaodou_sms_code,
      login_xiaodou_sms_code,
      open_xiaodou_sso_login,
      check_xiaodou_login_status,
      cancel_cue_browser_waiting,
      reopen_hark_browser_login,
      cancel_hark_browser_waiting,
      send_cue_direct_message,
      clear_cue_direct_chat,
      set_account_lightweight_chat,
      prewarm_account,
      batch_set_lightweight_chat,
      send_direct_message,
      resolve_direct_approval,
      clear_direct_chat,
      cancel_direct_message,
      retry_direct_message,
      export_chat_markdown,
      set_protocol_capture_enabled,
      export_protocol_capture,
      remove_account,
      reorder_accounts,
      reorder_providers,
      reorder_group_chats,
      reload_account,
      clear_account_data,
      reveal_downloaded_file,
      pick_download_directory,
      switch_account,
      set_modal_active,
      set_ui_zoom,
      set_desktop_drawer_open,
      set_desktop_left_pane_width,
      set_app_theme,
      set_app_language,
      open_official_site,
      resolve_uuid_conflict,
      dismiss_notice,
      trigger_quota_sync,
      update_app_settings,
      test_reply_notification,
      switch_direct_chat_topic,
      delete_direct_chat_topic,
      save_prompt_template,
      delete_prompt_template,
      upsert_note,
      delete_note,
      export_note_markdown,
      set_ai_note_access,
      resolve_ai_note_action,
      undo_ai_note_action,
      add_custom_provider,
      delete_custom_provider,
      update_webdav_auto_sync,
      update_cloud_sync_config,
      export_cloud_sync_config_qr,
      import_cloud_sync_config_uri,
      select_group_chat,
      create_group_chat,
      update_group_chat,
      delete_group_chat,
      send_group_message,
      retry_group_message,
      resolve_group_approval,
      load_cached_media,
      save_cached_media_to_downloads,
      sync_group_message_reply,
      clear_group_messages,
      start_group_new_topic,
      update_group_knowledge,
      append_group_shared_context,
      upsert_external_agent,
      delete_external_agent,
      fetch_openai_models,
      check_desktop_control_permissions,
      open_desktop_permission_settings,
      update_computer_use_settings,
      stop_desktop_control,
      resolve_desktop_approval,
      get_local_mcp_status,
      update_local_mcp_server,
      upsert_mcp_server,
      delete_mcp_server,
      test_mcp_server,
      pick_local_attachment_files,
      update_group_workflow,
      reset_group_thread_binding,
      get_site_adapters,
      save_site_adapter_overrides,
      reset_site_adapter_overrides,
      check_for_updates,
      download_and_install_update,
      get_community_qr,
      window_control,
      open_external_url,
      export_sync_bundle,
      import_sync_bundle,
      start_lan_sync_share,
      start_relay_sync_share,
      stop_lan_sync_share,
      pull_lan_sync_share,
      scan_sync_qr_code,
      test_webdav_sync,
      push_webdav_sync,
      pull_webdav_sync,
      test_cloud_sync,
      push_cloud_sync,
      pull_cloud_sync,
      self_hosted_sync_auth,
      self_hosted_sync_list_devices,
      self_hosted_sync_revoke_device,
      self_hosted_sync_logout,
      self_hosted_sync_pull_events_now,
      get_browser_bridge_status,
      update_browser_bridge_config,
      open_browser_extension_dir,
      get_im_channel_statuses,
      save_im_channel,
      delete_im_channel,
      start_wechat_ilink_qr_login,
      poll_wechat_ilink_qr_login,
    ])
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|app_handle, event| {
      if matches!(event, tauri::RunEvent::Exit) {
        singbox_sidecar::shutdown_all();
        sinaps_sandbox::clear_key(None);
      }
      #[cfg(target_os = "macos")]
      if let tauri::RunEvent::Reopen {
        has_visible_windows: false,
        ..
      } = event
      {
        if let Some(win) = app_handle.get_window("main") {
          let _ = win.unminimize();
          let _ = win.show();
          let _ = win.set_focus();
        }
      }
      #[cfg(mobile)]
      if let tauri::RunEvent::Resumed = event {
        if let Some(mgr) = app_handle.try_state::<Arc<SessionManager>>() {
          mgr.trigger_cloud_pull_on_resume(app_handle, 60_000);
        }
      }
      #[cfg(all(not(target_os = "macos"), not(mobile)))]
      let _ = app_handle;
    });
}
