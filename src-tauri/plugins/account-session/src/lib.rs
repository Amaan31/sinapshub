#[cfg(mobile)]
use serde::{Deserialize, Serialize};
#[cfg(mobile)]
use tauri::{
  ipc::Channel,
  plugin::{Builder, PluginHandle, TauriPlugin},
  AppHandle, Manager, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_account_session);

#[cfg(mobile)]
pub struct MobileSessionBridge<R: Runtime>(pub PluginHandle<R>);

#[cfg(mobile)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMobileAccountPayload {
  pub provider_id: String,
  pub provider_name: String,
  pub uuid: String,
  pub alias: String,
  pub auto_alias: bool,
  pub entry_url: String,
  pub allowed_hosts: Vec<String>,
  pub proxy_url: Option<String>,
  pub timezone: Option<String>,
  pub timezone_init_script: Option<String>,
  pub switch_seq: u64,
  pub view_instance_id: u64,
  pub is_cold_start: bool,
}

#[cfg(mobile)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCapabilitiesResponse {
  pub multi_profile_supported: bool,
  pub profile_names: Vec<String>,
}

#[cfg(mobile)]
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MobileSessionEvent {
  #[serde(rename_all = "camelCase")]
  PageCommitVisible {
    provider_id: String,
    uuid: String,
    switch_seq: u64,
    view_instance_id: u64,
    url: String,
  },
  #[serde(rename_all = "camelCase")]
  IdentityDetected {
    provider_id: String,
    uuid: String,
    switch_seq: u64,
    view_instance_id: u64,
    identity: String,
    #[serde(default)]
    avatar_url: Option<String>,
    #[serde(default)]
    quota_text: Option<String>,
    #[serde(default)]
    quota_percent: Option<u8>,
    #[serde(default)]
    quota_detail_json: Option<String>,
  },
  #[serde(rename_all = "camelCase")]
  SessionFailed {
    switch_seq: u64,
    view_instance_id: u64,
    reason: String,
  },
  #[serde(rename_all = "camelCase")]
  ActivityClosed {
    switch_seq: u64,
    view_instance_id: u64,
  },
  #[serde(rename_all = "camelCase")]
  ExternalAuthUnavailable {
    switch_seq: u64,
    view_instance_id: u64,
    reason: String,
    #[serde(default)]
    url: Option<String>,
  },
  #[serde(rename_all = "camelCase")]
  OAuthCallback {
    url: String,
  },
  #[serde(rename_all = "camelCase")]
  RecreateRequested {
    previous_switch_seq: u64,
  },
  #[serde(rename_all = "camelCase")]
  UpdateProgress {
    stage: String,
    downloaded: u64,
    #[serde(default)]
    total: Option<u64>,
    #[serde(default)]
    percent: Option<u8>,
    message: String,
  },
  #[serde(rename_all = "camelCase")]
  SessionLoggedOut {
    provider_id: String,
    uuid: String,
    switch_seq: u64,
    view_instance_id: u64,
  },
}

#[cfg(mobile)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileFetchTextResponse {
  pub status: u16,
  pub body: String,
}

#[cfg(target_os = "android")]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidInstallApkResponse {
  pub status: String,
  pub message: String,
}

/// Sinaps Hub: hasil `downloadAndInstallApk` dengan `downloadOnly: true`.
#[cfg(target_os = "android")]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidDownloadedApk {
  pub status: String,
  #[serde(default)]
  pub message: String,
  pub path: String,
}

#[cfg(mobile)]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("account-session")
    .setup(|app, api| {
      #[cfg(target_os = "android")]
      let handle =
        api.register_android_plugin("id.amaan.sinapshub", "AccountSessionPlugin")?;
      #[cfg(target_os = "ios")]
      let handle = api.register_ios_plugin(init_plugin_account_session)?;
      app.manage(MobileSessionBridge(handle));
      Ok(())
    })
    .build()
}

#[cfg(mobile)]
pub async fn subscribe_events(
  app: &AppHandle,
  channel: Channel<serde_json::Value>,
) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "subscribeEvents",
      serde_json::json!({ "channel": channel }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn set_ui_language(app: &AppHandle, english: bool, indonesian: bool) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "setUiLanguage",
      serde_json::json!({ "english": english, "indonesian": indonesian }),
    )
    .await
    .map(|_| ())
    .map_err(|err| err.to_string())
}

/// Sinaps Hub: mode desktop. `uuid` = None -> bawaan situs; `mode` = "on" | "off" | "default".
#[cfg(mobile)]
pub async fn set_desktop_mode(
  app: &AppHandle,
  provider_id: &str,
  uuid: Option<&str>,
  mode: &str,
) -> Result<serde_json::Value, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "setDesktopMode",
      serde_json::json!({ "providerId": provider_id, "uuid": uuid, "mode": mode }),
    )
    .await
    .map_err(|err| err.to_string())
}

/// Sinaps Hub: gelembung mengambang + ambil alih HP (lihat AccountSessionPlugin.phoneControl).
#[cfg(mobile)]
pub async fn phone_control(app: &AppHandle, args: serde_json::Value) -> Result<serde_json::Value, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>("phoneControl", args)
    .await
    .map_err(|err| err.to_string())
}

/// Sinaps Hub Gelombang L: jalankan JS di WebView akun yang sedang terbuka (AccountWebActivity) bila akunnya
/// cocok. `Ok(None)` = akun itu tidak sedang terbuka. Hasil `evaluateJavascript` dikembalikan sebagai JSON.
#[cfg(mobile)]
pub async fn eval_account_script(app: &AppHandle, provider_id: &str, uuid: &str, script: &str) -> Result<Option<serde_json::Value>, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  let res = bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "evalAccountScript",
      serde_json::json!({ "providerId": provider_id, "uuid": uuid, "script": script }),
    )
    .await
    .map_err(|err| err.to_string())?;
  if res.get("open").and_then(|v| v.as_bool()) != Some(true) {
    return Ok(None);
  }
  let raw = res.get("raw").and_then(|v| v.as_str()).unwrap_or("null");
  // evaluateJavascript mengembalikan nilai JS sebagai teks JSON (string ikut dikutip).
  let v = serde_json::from_str::<serde_json::Value>(raw).unwrap_or(serde_json::Value::Null);
  Ok(Some(v))
}

#[cfg(mobile)]
pub async fn get_desktop_modes(app: &AppHandle) -> Result<serde_json::Value, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>("getDesktopModes", serde_json::json!({}))
    .await
    .map_err(|err| err.to_string())
}

#[cfg(mobile)]
pub async fn check_capabilities(app: &AppHandle) -> Result<MobileCapabilitiesResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async("checkCapabilities", serde_json::json!({}))
    .await
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn open_account_session(
  app: &AppHandle,
  payload: OpenMobileAccountPayload,
) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>("openAccountSession", payload)
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn update_account_title(
  app: &AppHandle,
  switch_seq: u64,
  title: &str,
) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "updateAccountTitle",
      serde_json::json!({ "switchSeq": switch_seq, "title": title }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn close_active_session(app: &AppHandle, switch_seq: u64) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "closeActiveSession",
      serde_json::json!({ "switchSeq": switch_seq }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn delete_profile(app: &AppHandle, uuid: &str) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "deleteProfile",
      serde_json::json!({ "uuid": uuid }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileImportedCookie {
  pub name: String,
  pub value: String,
  pub domain: String,
  pub path: String,
  pub secure: bool,
  pub http_only: bool,
  pub same_site: Option<String>,
  pub max_age_secs: Option<i64>,
}

#[cfg(mobile)]
pub async fn copy_profile_cookie(
  app: &AppHandle,
  uuid: &str,
  url: &str,
  text: Option<String>,
) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "copyProfileCookie",
      serde_json::json!({ "uuid": uuid, "url": url, "text": text }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn import_profile_cookies(
  app: &AppHandle,
  uuid: &str,
  url: &str,
  cookies: Vec<String>,
  cookie_specs: Vec<MobileImportedCookie>,
) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "importProfileCookies",
      serde_json::json!({
        "uuid": uuid,
        "url": url,
        "cookies": cookies,
        "cookieSpecs": cookie_specs,
      }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileExportedCookie {
  pub name: String,
  pub value: String,
  pub domain: String,
  pub path: String,
  pub secure: bool,
  pub http_only: bool,
  pub same_site: Option<String>,
  pub max_age_secs: Option<i64>,
}

#[cfg(mobile)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileExportCookiesResponse {
  cookies: Vec<MobileExportedCookie>,
}

#[cfg(mobile)]
pub async fn export_profile_cookies(
  app: &AppHandle,
  uuid: &str,
  allowed_hosts: Vec<String>,
  urls: Vec<String>,
) -> Result<Vec<MobileExportedCookie>, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  let resp: MobileExportCookiesResponse = bridge
    .0
    .run_mobile_plugin_async(
      "exportProfileCookies",
      serde_json::json!({ "uuid": uuid, "allowedHosts": allowed_hosts, "urls": urls }),
    )
    .await
    .map_err(|e| e.to_string())?;
  Ok(resp.cookies)
}

/// Sinaps Hub: brankas cookie per akun (Android Keystore AES-256-GCM, lihat SinapsCookieVault.kt).
/// `payload` hanya lewat IPC di memori; Kotlin yang mengenkripsi sebelum menulis ke disk.
#[cfg(target_os = "android")]
pub async fn cookie_vault_put(app: &AppHandle, uuid: &str, payload: String) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "cookieVaultPut",
      serde_json::json!({ "uuid": uuid, "payload": payload }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CookieVaultGetResponse {
  payload: Option<String>,
}

/// Ok(None) = tidak ada cadangan untuk akun ini.
#[cfg(target_os = "android")]
pub async fn cookie_vault_get(app: &AppHandle, uuid: &str) -> Result<Option<String>, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  let resp: CookieVaultGetResponse = bridge
    .0
    .run_mobile_plugin_async("cookieVaultGet", serde_json::json!({ "uuid": uuid }))
    .await
    .map_err(|e| e.to_string())?;
  Ok(resp.payload)
}

#[cfg(target_os = "android")]
pub async fn cookie_vault_delete(app: &AppHandle, uuid: &str) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>("cookieVaultDelete", serde_json::json!({ "uuid": uuid }))
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(target_os = "android")]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieVaultListItem {
  pub uuid: String,
  pub saved_at_ms: i64,
}

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CookieVaultListResponse {
  items: Vec<CookieVaultListItem>,
}

#[cfg(target_os = "android")]
pub async fn cookie_vault_list(app: &AppHandle) -> Result<Vec<CookieVaultListItem>, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  let resp: CookieVaultListResponse = bridge
    .0
    .run_mobile_plugin_async("cookieVaultList", serde_json::json!({}))
    .await
    .map_err(|e| e.to_string())?;
  Ok(resp.items)
}

#[cfg(mobile)]
pub async fn open_external_url(app: &AppHandle, url: &str) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "openExternalUrl",
      serde_json::json!({ "url": url }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(target_os = "android")]
pub async fn open_auth_tab(app: &AppHandle, url: &str) -> Result<(), String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async::<serde_json::Value>(
      "openAuthTab",
      serde_json::json!({ "url": url }),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[cfg(target_os = "ios")]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileWebAuthResponse {
  callback_url: String,
}

#[cfg(target_os = "ios")]
pub async fn authenticate_web_session(
  app: &AppHandle,
  url: &str,
  callback_scheme: &str,
  ephemeral: bool,
) -> Result<String, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  let resp: MobileWebAuthResponse = bridge
    .0
    .run_mobile_plugin_async(
      "authenticateWebSession",
      serde_json::json!({
        "url": url,
        "callbackScheme": callback_scheme,
        "ephemeral": ephemeral,
      }),
    )
    .await
    .map_err(|e| e.to_string())?;
  Ok(resp.callback_url)
}

#[cfg(mobile)]
pub async fn fetch_text(
  app: &AppHandle,
  url: &str,
  user_agent: &str,
  accept: Option<&str>,
) -> Result<MobileFetchTextResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async(
      "fetchText",
      serde_json::json!({
        "url": url,
        "userAgent": user_agent,
        "accept": accept,
      }),
    )
    .await
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
pub async fn http_request(
  app: &AppHandle,
  method: &str,
  url: &str,
  headers: std::collections::HashMap<String, String>,
  body: Option<String>,
) -> Result<MobileFetchTextResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async(
      "httpRequest",
      serde_json::json!({
        "method": method,
        "url": url,
        "headers": headers,
        "body": body,
      }),
    )
    .await
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileScanQrResponse {
  pub content: String,
  pub cancelled: bool,
}

#[cfg(mobile)]
pub async fn scan_qr_code(app: &AppHandle) -> Result<MobileScanQrResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async("scanQrCode", serde_json::json!({}))
    .await
    .map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileVoiceNoteResponse {
  pub text: String,
  pub cancelled: bool,
}

#[cfg(mobile)]
pub async fn voice_note(app: &AppHandle, lang: &str) -> Result<MobileVoiceNoteResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge.0.run_mobile_plugin_async("voiceNote", serde_json::json!({ "lang": lang })).await.map_err(|e| e.to_string())
}

#[cfg(target_os = "android")]
pub async fn save_download(
  app: &AppHandle,
  source: &std::path::Path,
  filename: &str,
  mime_type: &str,
) -> Result<String, String> {
  #[derive(Deserialize)]
  struct SavedDownload {
    location: String,
  }

  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  let saved: SavedDownload = bridge
    .0
    .run_mobile_plugin_async(
      "saveDownload",
      serde_json::json!({ "source": source, "filename": filename, "mimeType": mime_type }),
    )
    .await
    .map_err(|err| err.to_string())?;
  Ok(saved.location)
}

#[cfg(target_os = "android")]
pub async fn download_and_install_apk(
  app: &AppHandle,
  url: &str,
  sha256: Option<&str>,
  filename: &str,
  user_agent: &str,
) -> Result<AndroidInstallApkResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async(
      "downloadAndInstallApk",
      serde_json::json!({
        "url": url,
        "sha256": sha256,
        "filename": filename,
        "userAgent": user_agent,
      }),
    )
    .await
    .map_err(|e| e.to_string())
}

/// Sinaps Hub: unduh APK saja (tanpa membuka pemasang) supaya Rust bisa memeriksa tanda tangan.
#[cfg(target_os = "android")]
pub async fn download_apk_only(
  app: &AppHandle,
  url: &str,
  sha256: Option<&str>,
  filename: &str,
  user_agent: &str,
) -> Result<AndroidDownloadedApk, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async(
      "downloadAndInstallApk",
      serde_json::json!({
        "url": url,
        "sha256": sha256,
        "filename": filename,
        "userAgent": user_agent,
        "downloadOnly": true,
      }),
    )
    .await
    .map_err(|e| e.to_string())
}

/// Sinaps Hub: buka pemasang sistem untuk APK yang sudah lolos cek tanda tangan.
#[cfg(target_os = "android")]
pub async fn install_downloaded_apk(app: &AppHandle, path: &str) -> Result<AndroidInstallApkResponse, String> {
  let bridge = app.state::<MobileSessionBridge<tauri::Wry>>();
  bridge
    .0
    .run_mobile_plugin_async("installDownloadedApk", serde_json::json!({ "path": path }))
    .await
    .map_err(|e| e.to_string())
}
