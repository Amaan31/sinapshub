//! Sinaps Hub Gelombang K: driver nyata API Muse (akun Muse yang login di app) + adapter Master.
//! Bergantung pada tauri/SessionManager; logika murni ada di `sinaps_muse_api` dan `sinaps_master`
//! (diuji di harness `tools/rs-harness-muse`).
use crate::session_manager::SessionManager;
use crate::sinaps_master::{self as master, BoxFuture as MBox, MasterDriver, MasterState, Member, MemberKind, Msg};
use crate::sinaps_muse_api::{self as api, AccountInfo, BoxFuture, DriverReply, InputImage, MediaOut, MuseDriver, SendJob};
use crate::sinaps_muse_policy::{JobKind, Route};
use base64::Engine;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

const MAX_MEDIA_BYTES: usize = 64 * 1024 * 1024;
const MAX_INPUT_IMAGE_BYTES: usize = 20 * 1024 * 1024;

fn b64() -> base64::engine::GeneralPurpose {
  base64::engine::general_purpose::STANDARD
}

pub struct AppMuseDriver {
  app: AppHandle,
  mgr: Arc<SessionManager>,
  /// `accounts()` sinkron: daftar disegarkan berkala oleh tugas latar.
  cache: Mutex<Vec<AccountInfo>>,
}

impl AppMuseDriver {
  pub fn install(app: AppHandle, mgr: Arc<SessionManager>) {
    let d = Arc::new(AppMuseDriver { app, mgr, cache: Mutex::new(Vec::new()) });
    api::set_driver(d.clone());
    tauri::async_runtime::spawn(async move {
      loop {
        d.refresh().await;
        tokio::time::sleep(std::time::Duration::from_secs(15)).await;
      }
    });
  }

  async fn refresh(&self) {
    let list: Vec<AccountInfo> = self.mgr.sinaps_muse_accounts().await.into_iter().map(|(id, label)| AccountInfo { id, label }).collect();
    if let Ok(mut c) = self.cache.lock() {
      *c = list;
    }
  }
}

async fn download(proxy: Option<&url::Url>, provider: &crate::providers::ProviderId, cookie: &str, url: &str, max: usize) -> Option<Vec<u8>> {
  let mut resp = crate::protocol_client::fetch_media_response(proxy, provider, cookie, url).await?;
  crate::protocol_client::read_media_bytes(&mut resp, max).await
}

impl MuseDriver for AppMuseDriver {
  fn accounts(&self) -> Vec<AccountInfo> {
    self.cache.lock().map(|c| c.clone()).unwrap_or_default()
  }

  fn send<'a>(&'a self, account_id: &'a str, job: &'a SendJob, progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> BoxFuture<'a, Result<DriverReply, String>> {
    Box::pin(async move {
      let attachments: Vec<crate::protocol_client::DirectUploadAttachment> = job
        .images
        .iter()
        .enumerate()
        .map(|(i, im)| {
          let ext = im.mime.rsplit('/').next().unwrap_or("png");
          crate::protocol_client::DirectUploadAttachment {
            name: format!("image-{}.{ext}", i + 1),
            mime_type: im.mime.clone(),
            size: im.data_base64.len() / 4 * 3,
            data_base64: im.data_base64.clone(),
            local_path: None,
          }
        })
        .collect();
      // Video: route DeviceDirect → tanpa proxy/relay akun (dipaksa juga di sinaps_muse_api).
      let direct = job.route == Route::DeviceDirect || job.kind == JobKind::Video;
      let (reply, proxy, cookie) = self.mgr.sinaps_muse_send(&self.app, account_id, direct, &job.prompt, &attachments, progress).await?;
      let muse = crate::providers::ProviderId::muse();
      let mut media = Vec::new();
      for m in reply.media {
        let mime = m.mime_type.clone().unwrap_or_else(|| if m.kind == "video" { "video/mp4".into() } else { "image/png".into() });
        let mut data = None;
        if let Some(p) = m.local_path.as_deref().filter(|p| !p.is_empty()) {
          if let Ok(bytes) = tokio::fs::read(p).await {
            data = Some(b64().encode(bytes));
          }
        }
        if data.is_none() && m.url.starts_with("http") {
          // Ukuran asli dari URL Muse; penjaga SSRF + cek redirect ada di fetch_media_response.
          if let Some(bytes) = download(proxy.as_ref(), &muse, &cookie, &m.url, MAX_MEDIA_BYTES).await {
            data = Some(b64().encode(bytes));
          }
        }
        media.push(MediaOut { kind: m.kind.clone(), mime, data_base64: data, url: (m.url.starts_with("http") || m.url.starts_with("data:")).then(|| m.url.clone()) });
      }
      Ok(DriverReply { text: reply.text, media })
    })
  }

  fn fetch_image<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<InputImage, String>> {
    Box::pin(async move {
      if !crate::protocol_client::is_safe_public_url(url, false) {
        return Err("image URL must be a public http(s) address".into());
      }
      // Tanpa cookie (provider "api" tidak punya domain pihak pertama), DNS dipaku ke IP publik.
      let bytes = download(None, &crate::providers::ProviderId::api(), "", url, MAX_INPUT_IMAGE_BYTES).await.ok_or_else(|| "could not download the image (private address, too large, or unreachable)".to_string())?;
      let mime = sniff_image_mime(&bytes).ok_or_else(|| "the URL is not an image".to_string())?;
      Ok(InputImage { mime: mime.into(), data_base64: b64().encode(bytes) })
    })
  }
}

fn sniff_image_mime(b: &[u8]) -> Option<&'static str> {
  if b.starts_with(b"\x89PNG") {
    Some("image/png")
  } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
    Some("image/jpeg")
  } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
    Some("image/webp")
  } else if b.starts_with(b"GIF8") {
    Some("image/gif")
  } else {
    None
  }
}

// ---------------------------------------------------------------------------------------------
// Master: driver app + persistensi
// ---------------------------------------------------------------------------------------------

pub const MASTER_FILE: &str = "sinaps-master.json";
pub const MASTER_EVENT: &str = "sinaps-master-progress";

static MASTER_DIR: OnceLock<PathBuf> = OnceLock::new();

fn master_lock() -> &'static tokio::sync::Mutex<MasterState> {
  static S: OnceLock<tokio::sync::Mutex<MasterState>> = OnceLock::new();
  S.get_or_init(|| {
    let st = MASTER_DIR
      .get()
      .and_then(|d| std::fs::read(d.join(MASTER_FILE)).ok())
      .and_then(|b| serde_json::from_slice::<MasterState>(&b).ok())
      .unwrap_or_else(|| MasterState { timeout_ms: master::DEFAULT_TIMEOUT_MS, ..Default::default() });
    tokio::sync::Mutex::new(st)
  })
}

pub fn master_init(data_dir: &Path) {
  let _ = MASTER_DIR.set(data_dir.to_path_buf());
}

fn save_master(st: &MasterState) {
  let Some(d) = MASTER_DIR.get() else { return };
  let _ = std::fs::create_dir_all(d);
  let tmp = d.join(format!("{MASTER_FILE}.tmp"));
  if std::fs::write(&tmp, serde_json::to_vec(st).unwrap_or_default()).is_ok() {
    let _ = std::fs::rename(&tmp, d.join(MASTER_FILE));
  }
}

fn guess_platform(ext: &crate::storage::ExternalAgentRecord) -> String {
  let hay = format!("{} {} {} {}", ext.provider_preset, ext.base_url, ext.model, ext.name).to_lowercase();
  for p in ["deepseek", "claude", "anthropic", "gemini", "openai", "gpt", "groq", "grok", "qwen", "kimi", "moonshot", "mistral", "openrouter", "codex"] {
    if hay.contains(p) {
      return match p {
        "anthropic" => "claude",
        "gpt" => "openai",
        "moonshot" => "kimi",
        x => x,
      }
      .to_string();
    }
  }
  if ext.kind == crate::storage::ExternalAgentKind::LocalCli {
    "cli".into()
  } else {
    "api".into()
  }
}

/// Anggota yang tersedia sekarang (akun Muse + preset API + agen CLI).
async fn available_members(mgr: &SessionManager) -> Vec<Member> {
  let mut out: Vec<Member> = mgr
    .sinaps_muse_accounts()
    .await
    .into_iter()
    .map(|(uuid, alias)| Member { id: format!("muse:{uuid}"), kind: MemberKind::MuseAccount, label: if alias.is_empty() { "Muse".into() } else { alias }, platform: "muse".into(), model: "muse".into(), enabled: true })
    .collect();
  for ext in mgr.sinaps_external_agents().await {
    let kind = if ext.kind == crate::storage::ExternalAgentKind::LocalCli { MemberKind::CliAgent } else { MemberKind::ApiAgent };
    let model = if kind == MemberKind::CliAgent { ext.command.rsplit(['/', '\\']).next().unwrap_or("").to_string() } else { ext.model.clone() };
    out.push(Member { id: format!("ext:{}", ext.id), kind, label: ext.name.clone(), platform: guess_platform(&ext), model, enabled: true });
  }
  out
}

#[allow(dead_code)]
pub struct AppMasterDriver {
  pub app: AppHandle,
  pub mgr: Arc<SessionManager>,
  pub lang_id: bool,
}

fn system_prompt(lang_id: bool) -> &'static str {
  if lang_id {
    "Kamu salah satu AI di layar Master Sinaps Hub. Riwayat bisa berisi jawaban AI lain (diberi label [nama]); lanjutkan percakapan dengan wajar. Jawab dalam bahasa yang dipakai pengguna."
  } else {
    "You are one of the AIs behind the Sinaps Hub Master screen. The history may contain answers from other AIs (labelled [name]); continue the conversation naturally. Reply in the user's language."
  }
}

impl MasterDriver for AppMasterDriver {
  fn send<'a>(&'a self, member: &'a Member, history: &'a [Msg], progress: Option<tokio::sync::mpsc::UnboundedSender<String>>) -> MBox<'a, Result<String, String>> {
    Box::pin(async move {
      let msgs = master::history_as_openai(history, 40);
      match member.kind {
        MemberKind::MuseAccount => {
          let uuid = member.id.strip_prefix("muse:").unwrap_or(&member.id);
          let mut all = vec![serde_json::json!({"role":"system","content": system_prompt(self.lang_id)})];
          all.extend(msgs);
          let flat = api::flatten_messages(&all, &[]);
          let job = SendJob { kind: JobKind::Chat, route: Route::AccountDefault, prompt: flat.text, images: vec![] };
          api::run_on_account(uuid, &job, progress).await.map(|r| r.text).map_err(|e| e.message())
        }
        MemberKind::ApiAgent | MemberKind::CliAgent => {
          let id = member.id.strip_prefix("ext:").unwrap_or(&member.id);
          let ext = self.mgr.sinaps_external_agents().await.into_iter().find(|e| e.id == id).ok_or_else(|| "member no longer exists".to_string())?;
          // Riwayat dibawa sebagai transkrip di pesan pengguna (preset API & CLI hanya menerima satu giliran).
          let transcript = transcript_prompt(&msgs, self.lang_id);
          let on = |partial: String| {
            if let Some(p) = &progress {
              let _ = p.send(partial);
            }
          };
          match ext.kind {
            crate::storage::ExternalAgentKind::OpenaiApi => crate::group_transport::execute_openai_api_turn(&ext, system_prompt(self.lang_id), &transcript, on).await,
            crate::storage::ExternalAgentKind::LocalCli => match crate::sinaps_agent::cli_route(&ext, cfg!(mobile)) {
              crate::sinaps_agent::CliRoute::Machine(machine_ref) => crate::sinaps_agent::execute_cli_on_machine(&ext, &machine_ref, &transcript, on).await,
              crate::sinaps_agent::CliRoute::NeedsMachine => Err(crate::sinaps_agent::needs_machine_text()),
              crate::sinaps_agent::CliRoute::Local => {
                #[cfg(desktop)]
                {
                  crate::group_transport::execute_local_cli_turn(&ext, &transcript, on).await
                }
                #[cfg(not(desktop))]
                {
                  let _ = on;
                  Err(crate::sinaps_agent::needs_machine_text())
                }
              }
            },
          }
        }
      }
    })
  }
}

/// Riwayat → satu prompt teks. Pesan terakhir pengguna ditaruh paling bawah.
pub fn transcript_prompt(msgs: &[serde_json::Value], lang_id: bool) -> String {
  if msgs.len() <= 1 {
    return msgs.first().and_then(|m| m["content"].as_str()).unwrap_or("").to_string();
  }
  let (last, earlier) = msgs.split_last().unwrap();
  let lines: Vec<String> = earlier
    .iter()
    .map(|m| format!("{}: {}", if m["role"] == "user" { if lang_id { "Pengguna" } else { "User" } } else { "AI" }, m["content"].as_str().unwrap_or("")))
    .collect();
  format!(
    "{}\n{}\n\n{}\n{}",
    if lang_id { "[Riwayat percakapan sebelumnya]" } else { "[Earlier conversation]" },
    lines.join("\n"),
    if lang_id { "[Pesan baru pengguna]" } else { "[New user message]" },
    last["content"].as_str().unwrap_or("")
  )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterView {
  pub members: Vec<Member>,
  pub mode: master::Mode,
  pub history: Vec<Msg>,
  pub busy: bool,
}

static MASTER_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub async fn master_state(mgr: &SessionManager) -> MasterView {
  let mut st = master_lock().lock().await;
  let avail = available_members(mgr).await;
  st.members = master::merge_members(&st.members, avail);
  MasterView { members: st.members.clone(), mode: st.mode.clone(), history: st.history.clone(), busy: MASTER_BUSY.load(std::sync::atomic::Ordering::SeqCst) }
}

/// Atur urutan + aktif/nonaktif anggota (id dalam urutan baru; yang tidak disebut ditaruh di belakang).
pub async fn master_set_members(mgr: &SessionManager, order: Vec<String>, disabled: Vec<String>) -> MasterView {
  {
    let mut st = master_lock().lock().await;
    let avail = master::merge_members(&st.members, available_members(mgr).await);
    let mut out: Vec<Member> = Vec::new();
    for id in &order {
      if let Some(m) = avail.iter().find(|m| &m.id == id) {
        out.push(m.clone());
      }
    }
    for m in avail {
      if !out.iter().any(|o| o.id == m.id) {
        out.push(m);
      }
    }
    for m in out.iter_mut() {
      m.enabled = !disabled.contains(&m.id);
    }
    st.members = out;
    save_master(&st);
  }
  master_state(mgr).await
}

pub async fn master_set_mode(mgr: &SessionManager, query: Option<String>) -> MasterView {
  {
    let mut st = master_lock().lock().await;
    st.mode = match query.filter(|q| !q.trim().is_empty()) {
      Some(q) => master::Mode::Locked(q),
      None => master::Mode::Auto,
    };
    save_master(&st);
  }
  master_state(mgr).await
}

pub async fn master_clear(mgr: &SessionManager) -> MasterView {
  {
    let mut st = master_lock().lock().await;
    st.history.clear();
    st.cooldown_until.clear();
    save_master(&st);
  }
  master_state(mgr).await
}

/// Kirim satu pesan di Master. Progres teks dikirim lewat event `sinaps-master-progress`.
pub async fn master_send(app: AppHandle, mgr: Arc<SessionManager>, text: String, lang_id: bool) -> Result<MasterView, String> {
  if MASTER_BUSY.swap(true, std::sync::atomic::Ordering::SeqCst) {
    return Err("MASTER_BUSY".into());
  }
  struct Reset;
  impl Drop for Reset {
    fn drop(&mut self) {
      MASTER_BUSY.store(false, std::sync::atomic::Ordering::SeqCst);
    }
  }
  let _reset = Reset;
  let mut st = master_lock().lock().await;
  st.members = master::merge_members(&st.members, available_members(&mgr).await);
  let now = crate::storage::now_ms();
  let (rest, note) = master::resolve_command(&mut st, &text, lang_id);
  if let Some(n) = note {
    st.history.push(Msg { role: "system".into(), text: n, member_id: None, member_label: None, model: None, note: None, at_ms: now });
  }
  if !rest.trim().is_empty() {
    st.history.push(Msg { role: "user".into(), text: rest, member_id: None, member_label: None, model: None, note: None, at_ms: now });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let app2 = app.clone();
    let fwd = tauri::async_runtime::spawn(async move {
      while let Some(p) = rx.recv().await {
        let _ = app2.emit(MASTER_EVENT, serde_json::json!({ "text": p }));
      }
    });
    let driver = AppMasterDriver { app: app.clone(), mgr: mgr.clone(), lang_id };
    master::run_turn(&mut st, &driver, now, lang_id, Some(tx)).await;
    fwd.abort();
  }
  save_master(&st);
  drop(st);
  Ok(master_state(&mgr).await)
}
