const APP_COMMANDS: &[&str] = &[
  "get_manager_state",
  "select_provider",
  "add_account",
  "rename_account",
  "test_account_proxy",
  "update_relay_proxy_settings",
  "fetch_subscription_nodes",
  "check_accounts_proxy_health",
  "save_proxy_pool",
  "fetch_free_proxies",
  "list_free_proxy_countries",
  "fetch_webshare_proxies",
  "sinaps_http_request",
  "sinaps_resource_usage",
  "sinaps_set_desktop_mode",
  "sinaps_environment",
  "sinaps_phone_control",
  "sinaps_mcp_pairing",
  "sinaps_extensions_status",
  "sinaps_extensions_set_enabled",
  "sinaps_extensions_remove",
  "sinaps_extensions_install",
  "sinaps_get_desktop_modes",
  "set_account_proxy_lock",
  "get_pool_dead_nodes",
  "rotate_account_proxy_session",
  "delete_proxy_pool",
  "test_proxy_pool",
  "copy_account_cookie",
  "cookie_vault_status",
  "restore_account_session",
  "backup_account_session",
  "delete_account_session_backup",
  "import_account_cookies",
  "start_cue_browser_login",
  "import_cue_token_or_cookies",
  "refresh_cue_account_status",
  "sync_cue_agents",
  "select_cue_agent",
  "save_cue_custom_role",
  "delete_cue_custom_role",
  "logout_cue_account",
  "start_xiaodou_qr_login",
  "poll_xiaodou_qr_login",
  "logout_xiaodou_account",
  "start_dot_browser_login",
  "cancel_dot_browser_login",
  "complete_dot_oauth_callback",
  "logout_dot_account",
  "send_xiaodou_sms_code",
  "login_xiaodou_sms_code",
  "open_xiaodou_sso_login",
  "check_xiaodou_login_status",
  "cancel_cue_browser_waiting",
  "reopen_hark_browser_login",
  "cancel_hark_browser_waiting",
  "send_cue_direct_message",
  "clear_cue_direct_chat",
  "set_account_lightweight_chat",
  "prewarm_account",
  "batch_set_lightweight_chat",
  "send_direct_message",
  "resolve_direct_approval",
  "clear_direct_chat",
  "cancel_direct_message",
  "retry_direct_message",
  "export_chat_markdown",
  "set_protocol_capture_enabled",
  "export_protocol_capture",
  "remove_account",
  "reorder_accounts",
  "reorder_providers",
  "reorder_group_chats",
  "reload_account",
  "clear_account_data",
  "reveal_downloaded_file",
  "pick_download_directory",
  "switch_account",
  "set_modal_active",
  "set_ui_zoom",
  "set_desktop_drawer_open",
  "set_desktop_left_pane_width",
  "set_app_theme",
  "set_app_language",
  "open_official_site",
  "resolve_uuid_conflict",
  "dismiss_notice",
  "trigger_quota_sync",
  "update_app_settings",
  "test_reply_notification",
  "switch_direct_chat_topic",
  "delete_direct_chat_topic",
  "save_prompt_template",
  "delete_prompt_template",
  "upsert_note",
  "delete_note",
  "export_note_markdown",
  "set_ai_note_access",
  "resolve_ai_note_action",
  "undo_ai_note_action",
  "add_custom_provider",
  "delete_custom_provider",
  "update_webdav_auto_sync",
  "update_cloud_sync_config",
  "export_cloud_sync_config_qr",
  "import_cloud_sync_config_uri",
  "select_group_chat",
  "create_group_chat",
  "update_group_chat",
  "delete_group_chat",
  "send_group_message",
  "retry_group_message",
  "resolve_group_approval",
  "load_cached_media",
  "save_cached_media_to_downloads",
  "sync_group_message_reply",
  "clear_group_messages",
  "start_group_new_topic",
  "update_group_knowledge",
  "append_group_shared_context",
  "upsert_external_agent",
  "delete_external_agent",
  "update_group_workflow",
  "reset_group_thread_binding",
  "get_site_adapters",
  "save_site_adapter_overrides",
  "reset_site_adapter_overrides",
  "check_for_updates",
  "download_and_install_update",
  "get_community_qr",
  "window_control",
  "open_external_url",
  "export_sync_bundle",
  "import_sync_bundle",
  "start_lan_sync_share",
  "start_relay_sync_share",
  "stop_lan_sync_share",
  "pull_lan_sync_share",
  "scan_sync_qr_code",
  "test_webdav_sync",
  "push_webdav_sync",
  "pull_webdav_sync",
  "test_cloud_sync",
  "push_cloud_sync",
  "pull_cloud_sync",
  "self_hosted_sync_auth",
  "self_hosted_sync_list_devices",
  "self_hosted_sync_revoke_device",
  "self_hosted_sync_logout",
  "self_hosted_sync_pull_events_now",
  "get_browser_bridge_status",
  "update_browser_bridge_config",
  "open_browser_extension_dir",
  "get_im_channel_statuses",
  "save_im_channel",
  "delete_im_channel",
  "start_wechat_ilink_qr_login",
  "poll_wechat_ilink_qr_login",
  "fetch_openai_models",
  "check_desktop_control_permissions",
  "open_desktop_permission_settings",
  "update_computer_use_settings",
  "stop_desktop_control",
  "resolve_desktop_approval",
  "get_local_mcp_status",
  "update_local_mcp_server",
  "upsert_mcp_server",
  "delete_mcp_server",
  "test_mcp_server",
  "pick_local_attachment_files",
  // Sinaps Hub Gelombang E–H (adb, kunci sementara, SSH, terminal lokal, eksekusi mesin, sandbox, MCP mesin, Kantor, updater)
  "sinaps_kantor_exchange",
  "sinaps_update_signing_status",
  "sinaps_adb_key_status",
  "sinaps_adb_key_reset",
  "sinaps_adb_unlock",
  "sinaps_adb_lock",
  "sinaps_adb_connect",
  "sinaps_adb_screencap",
  "sinaps_adb_input",
  "sinaps_adb_scrcpy_start",
  "sinaps_adb_scrcpy_control",
  "sinaps_adb_scrcpy_stop",
  "sinaps_session_status",
  "sinaps_session_check",
  "sinaps_session_set_keepalive",
  "sinaps_session_set_guard",
  "sinaps_adb_stats",
  "sinaps_leases_list",
  "sinaps_leases_acquire",
  "sinaps_leases_heartbeat",
  "sinaps_leases_release",
  "sinaps_leases_force_release",
  "sinaps_leases_leave_queue",
  "sinaps_leases_set_ttl",
  "sinaps_adb_disconnect",
  "sinaps_adb_pair",
  "sinaps_ssh_key_status",
  "sinaps_ssh_key_create",
  "sinaps_ssh_key_public",
  "sinaps_ssh_hostkey_check",
  "sinaps_ssh_hostkey_trust",
  "sinaps_ssh_hostkey_forget",
  "sinaps_local_shell_open",
  "sinaps_local_shell_write",
  "sinaps_local_shell_resize",
  "sinaps_local_shell_close",
  "sinaps_runtime_status",
  "sinaps_runtime_install",
  "sinaps_runtime_run",
  "sinaps_ssh_open_shell",
  "sinaps_ssh_write",
  "sinaps_ssh_resize",
  "sinaps_ssh_close",
  "sinaps_ssh_exec_once",
  "sinaps_exec_machines_set",
  "sinaps_sandbox_key_set",
  "sinaps_sandbox_key_clear",
  "sinaps_sandbox_key_status",
  "sinaps_exec_machines_list",
  "sinaps_exec_log_read",
  "sinaps_exec_stop",
  "sinaps_mcpm_status",
  "sinaps_mcpm_apply",
  "sinaps_mcpm_pairing",
  "sinaps_mcpm_token",
  "sinaps_mcpm_rotate_token",
  "sinaps_mcpm_pin_sync",
  "sinaps_mcpm_pin_repair",
  "sinaps_mcpm_approvals",
  "sinaps_mcpm_answer",
  "sinaps_museapi_status",
  "sinaps_museapi_apply",
  "sinaps_museapi_create_key",
  "sinaps_museapi_rotate_key",
  "sinaps_museapi_revoke_key",
  "sinaps_master_state",
  "sinaps_master_send",
  "sinaps_voice_note",
  "sinaps_master_set_members",
  "sinaps_master_set_mode",
  "sinaps_master_clear",
  "sinaps_approval_pin_required",
  "sinaps_approval_pin_confirm",
];

// ---------------------------------------------------------------------------------------------
// Sinaps Hub Gelombang L: scrcpy-server v5.0.1 disimpan di repo sebagai teks base64 karena
// connector GitHub hanya bisa mengunggah teks UTF-8. Di sini didekode ke OUT_DIR dan dicek
// SHA-256-nya; build gagal bila hasilnya tidak sama persis dengan jar resmi.
// Tanpa crate tambahan (build-dependencies tetap hanya tauri-build).
const SCRCPY_B64: &str = "resources/scrcpy/scrcpy-server-v5.0.1.b64";
const SCRCPY_OUT: &str = "scrcpy-server-v5.0.1";
const SCRCPY_SHA256: &str = "764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536";

fn b64_decode(text: &[u8]) -> Result<Vec<u8>, String> {
  fn val(c: u8) -> Option<u32> {
    match c {
      b'A'..=b'Z' => Some((c - b'A') as u32),
      b'a'..=b'z' => Some((c - b'a') as u32 + 26),
      b'0'..=b'9' => Some((c - b'0') as u32 + 52),
      b'+' => Some(62),
      b'/' => Some(63),
      _ => None,
    }
  }
  let mut out = Vec::with_capacity(text.len() * 3 / 4);
  let mut acc: u32 = 0;
  let mut bits = 0u32;
  let mut pad = 0usize;
  for (i, &c) in text.iter().enumerate() {
    if c == b'\n' || c == b'\r' || c == b' ' || c == b'\t' {
      continue;
    }
    if c == b'=' {
      pad += 1;
      continue;
    }
    if pad > 0 {
      return Err(format!("data setelah padding di byte {i}"));
    }
    let v = val(c).ok_or_else(|| format!("karakter base64 tidak sah di byte {i}"))?;
    acc = (acc << 6) | v;
    bits += 6;
    if bits >= 8 {
      bits -= 8;
      out.push((acc >> bits) as u8);
      acc &= (1 << bits) - 1;
    }
  }
  if pad > 2 {
    return Err("padding base64 tidak sah".into());
  }
  Ok(out)
}

fn sha256_hex(data: &[u8]) -> String {
  const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let mut h: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  let mut msg = data.to_vec();
  let bit_len = (data.len() as u64).wrapping_mul(8);
  msg.push(0x80);
  while msg.len() % 64 != 56 {
    msg.push(0);
  }
  msg.extend_from_slice(&bit_len.to_be_bytes());
  for chunk in msg.chunks(64) {
    let mut w = [0u32; 64];
    for i in 0..16 {
      w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
    }
    for i in 16..64 {
      let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
      let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
    for i in 0..64 {
      let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
      let ch = (e & f) ^ (!e & g);
      let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
      let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
      let maj = (a & b) ^ (a & c) ^ (b & c);
      let t2 = s0.wrapping_add(maj);
      hh = g;
      g = f;
      f = e;
      e = d.wrapping_add(t1);
      d = c;
      c = b;
      b = a;
      a = t1.wrapping_add(t2);
    }
    for (x, y) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
      *x = x.wrapping_add(y);
    }
  }
  h.iter().map(|x| format!("{x:08x}")).collect()
}

fn decode_scrcpy_server() {
  println!("cargo:rerun-if-changed={SCRCPY_B64}");
  let out_dir = std::env::var("OUT_DIR").expect("missing OUT_DIR");
  let text = std::fs::read(SCRCPY_B64).unwrap_or_else(|e| panic!("gagal membaca {SCRCPY_B64}: {e}"));
  let jar = b64_decode(&text).unwrap_or_else(|e| panic!("{SCRCPY_B64} rusak: {e}"));
  let got = sha256_hex(&jar);
  assert_eq!(got, SCRCPY_SHA256, "SHA-256 scrcpy-server hasil dekode tidak cocok dengan jar resmi v5.0.1");
  let dest = std::path::Path::new(&out_dir).join(SCRCPY_OUT);
  std::fs::write(&dest, &jar).unwrap_or_else(|e| panic!("gagal menulis {}: {e}", dest.display()));
}

fn main() {
  decode_scrcpy_server();
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
    let out_dir = std::env::var("OUT_DIR").expect("missing OUT_DIR");
    let target = std::env::var("TARGET").expect("missing TARGET");
    println!("cargo:rerun-if-changed=mobile-sing-box");
    println!("cargo:rerun-if-changed=mobile-sing-box/build.sh");
    println!("cargo:rerun-if-changed=mobile-sing-box/go.mod");
    println!("cargo:rerun-if-changed=mobile-sing-box/go.sum");
    println!("cargo:rerun-if-changed=mobile-sing-box/main.go");
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    let status = std::process::Command::new("bash")
      .args(["mobile-sing-box/build.sh", "ios", &out_dir, &target])
      .status()
      .expect("failed to execute the mobile sing-box build");
    assert!(status.success(), "failed to build mobile sing-box");
    println!("cargo:rustc-link-search=native={out_dir}");
    println!("cargo:rustc-link-lib=static=diehao_sing_box");
    println!("cargo:rustc-link-lib=framework=CoreFoundation");
    println!("cargo:rustc-link-lib=framework=Security");
    println!("cargo:rustc-link-lib=framework=SystemConfiguration");
    println!("cargo:rustc-link-lib=resolv");
  }
  let attributes = tauri_build::Attributes::new()
    .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS));
  tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
