//! Sinaps Hub Gelombang K: aturan murni untuk akun Muse (tanpa tauri/jaringan), diport dari
//! muse2api (MIT, github.com/czg86389-hub/muse2api `engine.py`, dan github.com/www222fff/muse2api).
//!
//! Isi:
//! - `classify_failure`: membaca teks gagal/balasan Muse → sibuk / kuota / wilayah / kebijakan / lain.
//!   Dipakai API Muse (`sinaps_muse_api`) untuk memutuskan coba lagi, pindah akun, atau berhenti.
//! - `route_for`: jalur jaringan per jenis pekerjaan. Video SELALU koneksi langsung perangkat
//!   (tidak lewat proxy/relay akun), supaya fitur ini tidak menjadi jalan lolos blokir wilayah.
//! - `failure_action`: penolakan karena wilayah tidak pernah memicu pindah akun/proxy.
//! - `classify_session_response`, `merge_set_cookies`, `keepalive_needed`: port logika
//!   `renew_session_http` / `_persist_session_cookies` / `run_keepalive_all` muse2api untuk dipakai
//!   kartu akun Muse nanti (integrasi ke WebView belum dikerjakan; lihat RENCANA-GELK.md).
#![allow(dead_code)]

use std::sync::OnceLock;

// ---------------------------------------------------------------------------------------------
// Klasifikasi kegagalan
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
  /// Layanan Muse sedang sibuk/gangguan sementara (502/503/504, overload, temporarily unavailable).
  Busy,
  /// Kuota/kredit akun habis atau batas pemakaian tercapai.
  Quota,
  /// Ditolak karena negara/wilayah akun.
  Region,
  /// Ditolak karena kebijakan/keamanan konten.
  Policy,
  /// Login akun habis.
  Auth,
  /// Lainnya (diteruskan apa adanya).
  Other,
}

fn re(src: &str) -> regex::Regex {
  regex::RegexBuilder::new(src).case_insensitive(true).build().expect("regex valid")
}

fn busy_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  // Port `_SERVICE_BUSY_RE` muse2api.
  R.get_or_init(|| {
    re(concat!(
      r"(?:\b50[234]\b|过载|超载|繁忙|拥挤|",
      r"(?:服务|接口|后端|那边)[^。！？!?\n]{0,12}(?:暂时)?(?:不可用|无法使用|出错|返回(?:了)?(?:错误|不可用))|",
      r"暂时不可用|暂不可用|",
      r"\boverload(?:ed)?\b|\btemporarily unavailable\b|\bservice unavailable\b|\bat capacity\b|",
      r"\b(?:service|server|backend)\b[^.\n]{0,40}\b(?:unavailable|down|busy|error)\b)"
    ))
  })
}

fn region_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| {
    re(concat!(
      r"(?:国家|地区)[^\n]{0,80}(?:不支持|不可用|无法|暂未开放)|",
      r"(?:not (?:yet )?(?:available|supported|offered)|unavailable|isn't available|is not available)[^\n]{0,80}\b(?:country|region|location|area)\b|",
      r"\b(?:country|region|location)\b[^\n]{0,80}(?:not (?:yet )?(?:available|supported)|unavailable|unsupported|isn't supported)|",
      r"belum tersedia di (?:negara|wilayah)|tidak tersedia di (?:negara|wilayah)"
    ))
  })
}

fn quota_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| {
    re(concat!(
      r"额度|积分(?:不足|已用完)|次数(?:已用完|上限)|上限|",
      r"\bquota\b|\bcredits?\b[^\n]{0,30}(?:run out|ran out|exhausted|used up|left)|out of credits|",
      r"usage limit|limit reached|reached (?:your|the|its) (?:usage |daily |weekly )?limit|rate limit|too many requests|\b429\b|",
      r"kuota|batas pemakaian"
    ))
  })
}

fn policy_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| re(r"违规|政策|安全|不允许|\bpolicy\b|\bsafety\b|not allowed|can't help with|cannot help with|violat"))
}

fn auth_re() -> &'static regex::Regex {
  static R: OnceLock<regex::Regex> = OnceLock::new();
  R.get_or_init(|| re(r"登录|cookie|\b401\b|unauthori[sz]ed|not logged in|sign in again|session (?:has )?expired|needs_auth"))
}

/// Klasifikasi teks gagal/penolakan Muse. Urutan: wilayah dan kebijakan diperiksa sebelum sibuk,
/// sama seperti `_SERVICE_BUSY_EXCLUDE_RE` muse2api (teks yang menyebut negara/kebijakan/kuota
/// bukan gangguan sementara walau berisi "coba lagi").
pub fn classify_failure(text: &str) -> FailureKind {
  let s: String = text.chars().take(4000).collect();
  if s.trim().is_empty() {
    return FailureKind::Other;
  }
  if region_re().is_match(&s) {
    return FailureKind::Region;
  }
  if quota_re().is_match(&s) {
    return FailureKind::Quota;
  }
  if policy_re().is_match(&s) {
    return FailureKind::Policy;
  }
  if busy_re().is_match(&s) {
    return FailureKind::Busy;
  }
  if auth_re().is_match(&s) {
    return FailureKind::Auth;
  }
  FailureKind::Other
}

/// Baris penolakan media yang eksplisit (port `_media_refusal_text`). Kosong bila tidak ada.
pub fn media_refusal_line(text: &str, expect_video: bool) -> Option<String> {
  static IMG: OnceLock<regex::Regex> = OnceLock::new();
  static VID: OnceLock<regex::Regex> = OnceLock::new();
  let pat = if expect_video {
    VID.get_or_init(|| {
      re(concat!(
        r"^(?:没生成成|视频没生成成功|视频未生成成功|视频生成失败)[^\n]{0,240}(?:国家|地区|country|region)[^\n]{0,160}(?:不支持|不可用|无法|not available|unavailable|not supported)|",
        r"^(?:could not|couldn't|cannot|can't|unable to|i can't|i couldn't|i'm unable to)[^\n]{0,120}video"
      ))
    })
  } else {
    IMG.get_or_init(|| re(r"^(?:图片没生成成功|图片未生成成功|图片生成失败|无法生成图片)|^(?:could not|couldn't|cannot|can't|unable to|i can't|i couldn't|i'm unable to)[^\n]{0,120}image"))
  };
  text
    .lines()
    .rev()
    .map(|l| l.trim().trim_start_matches(['*', '-', '>', ' ']).trim())
    .find(|l| !l.is_empty() && pat.is_match(l))
    .map(|l| l.chars().take(400).collect())
}

// ---------------------------------------------------------------------------------------------
// Jalur jaringan & tindakan setelah gagal
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobKind {
  Chat,
  Image,
  Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Route {
  /// Jalur akun seperti biasa (proxy/relay akun bila diatur).
  AccountDefault,
  /// Koneksi langsung perangkat: proxy, pool, dan relay akun TIDAK dipakai.
  DeviceDirect,
}

/// Video selalu lewat koneksi langsung perangkat (batas tetap SAVIRA: kode tidak boleh menjadi
/// jalan lolos blokir wilayah dengan proxy negara lain). Chat/gambar mengikuti jalur akun.
pub fn route_for(kind: JobKind) -> Route {
  match kind {
    JobKind::Video => Route::DeviceDirect,
    _ => Route::AccountDefault,
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureAction {
  /// Coba lagi di akun yang sama (gangguan sementara).
  RetrySameAccount,
  /// Pindah ke akun Muse lain yang diizinkan.
  NextAccount,
  /// Berhenti dan kembalikan pesan Muse apa adanya.
  Stop,
}

/// Rotasi akun hanya untuk kuota/sibuk (fitur rotasi yang sudah disetujui Amaan). Wilayah,
/// kebijakan, login, dan lainnya berhenti di akun ini — penolakan wilayah tidak pernah memicu
/// pindah akun/proxy.
pub fn failure_action(kind: FailureKind, busy_retries_used: u32, busy_retries_max: u32) -> FailureAction {
  match kind {
    FailureKind::Busy if busy_retries_used < busy_retries_max => FailureAction::RetrySameAccount,
    FailureKind::Busy | FailureKind::Quota => FailureAction::NextAccount,
    FailureKind::Region | FailureKind::Policy | FailureKind::Auth | FailureKind::Other => FailureAction::Stop,
  }
}

// ---------------------------------------------------------------------------------------------
// Sesi Muse (/api/session) — port renew_session_http
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionCheck {
  /// 401: login habis.
  LoginExpired,
  /// 403: akses ditolak (egress/wilayah/aturan jaringan). TIDAK berarti cookie mati.
  AccessDenied,
  /// 407 lewat proxy: kredensial proxy salah.
  ProxyAuth,
  /// Status HTTP lain.
  Upstream(u16),
  /// 200 tetapi bukan JSON: belum bisa dipastikan.
  Unconfirmed,
  /// 200 JSON tetapi workspace belum siap (`status != "assigned"`).
  NoWorkspace(String),
  /// Sesi aktif.
  Assigned { vm_id: Option<String>, vm_state: Option<String> },
}

pub fn classify_session_response(status: u16, via_proxy: bool, body: &str) -> SessionCheck {
  match status {
    401 => return SessionCheck::LoginExpired,
    403 => return SessionCheck::AccessDenied,
    407 if via_proxy => return SessionCheck::ProxyAuth,
    200 => {}
    other => return SessionCheck::Upstream(other),
  }
  let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
    return SessionCheck::Unconfirmed;
  };
  if !v.is_object() {
    return SessionCheck::Unconfirmed;
  }
  let st = v.get("status").and_then(|s| s.as_str()).unwrap_or("").to_string();
  if st != "assigned" {
    return SessionCheck::NoWorkspace(st);
  }
  let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(|x| x.to_string()).filter(|x| !x.is_empty());
  SessionCheck::Assigned { vm_id: s("vm_id"), vm_state: s("vm_state") }
}

/// Bangunkan VM hanya bila ada vm_id dan VM tidak dinonaktifkan; setelah POST wake, sesi harus
/// dicek lagi sampai `vm_state == "RUNNING"` (HTTP 200 dari wake hanya berarti diterima).
pub fn should_wake(check: &SessionCheck) -> Option<String> {
  match check {
    SessionCheck::Assigned { vm_id: Some(id), vm_state } if vm_state.as_deref() != Some("DISABLED") && vm_state.as_deref() != Some("RUNNING") => Some(id.clone()),
    _ => None,
  }
}

pub fn wake_confirmed(check: &SessionCheck) -> bool {
  matches!(check, SessionCheck::Assigned { vm_state: Some(s), .. } if s == "RUNNING")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredCookie {
  pub name: String,
  pub value: String,
  /// Detik Unix; None = cookie sesi / belum diketahui.
  pub expires: Option<i64>,
}

/// Gabungkan baris `Set-Cookie` dari server ke cookie tersimpan (port `_persist_session_cookies`):
/// hanya nama yang benar-benar dikirim server yang berubah; nilai kosong diabaikan (bukan
/// penghapusan); expiry hanya diganti bila server mengirim `Expires`/`Max-Age`, selain itu expiry
/// lama dipertahankan. Mengembalikan true bila ada nilai yang berubah (rotasi).
pub fn merge_set_cookies(store: &mut Vec<StoredCookie>, set_cookie_lines: &[&str], now_s: i64) -> bool {
  let mut rotated = false;
  for line in set_cookie_lines {
    let mut parts = line.split(';');
    let Some((name, value)) = parts.next().and_then(|p| p.split_once('=')) else { continue };
    let (name, value) = (name.trim(), value.trim().trim_matches('"'));
    if name.is_empty() || value.is_empty() {
      continue;
    }
    let mut expires: Option<i64> = None;
    for attr in parts {
      let (k, v) = attr.split_once('=').map(|(k, v)| (k.trim(), v.trim())).unwrap_or((attr.trim(), ""));
      if k.eq_ignore_ascii_case("max-age") {
        if let Ok(n) = v.parse::<i64>() {
          expires = Some(now_s + n);
        }
      } else if k.eq_ignore_ascii_case("expires") && expires.is_none() {
        expires = parse_http_date(v);
      }
    }
    match store.iter_mut().find(|c| c.name == name) {
      Some(c) => {
        if c.value != value {
          c.value = value.to_string();
          rotated = true;
        }
        if expires.is_some() {
          c.expires = expires;
        }
      }
      None => {
        store.push(StoredCookie { name: name.to_string(), value: value.to_string(), expires });
        rotated = true;
      }
    }
  }
  rotated
}

/// Tanggal HTTP sederhana: "Wed, 21 Oct 2026 07:28:00 GMT" (juga varian dengan tanda '-').
pub fn parse_http_date(s: &str) -> Option<i64> {
  let s = s.trim();
  let rest = s.split_once(',').map(|(_, r)| r.trim()).unwrap_or(s);
  let rest = rest.replace('-', " ");
  let mut it = rest.split_whitespace();
  let day: i64 = it.next()?.parse().ok()?;
  let mon = match it.next()?.to_ascii_lowercase().get(..3)? {
    "jan" => 1, "feb" => 2, "mar" => 3, "apr" => 4, "may" => 5, "jun" => 6,
    "jul" => 7, "aug" => 8, "sep" => 9, "oct" => 10, "nov" => 11, "dec" => 12,
    _ => return None,
  };
  let mut year: i64 = it.next()?.parse().ok()?;
  if year < 100 {
    year += if year < 70 { 2000 } else { 1900 };
  }
  let mut hms = it.next()?.split(':').map(|x| x.parse::<i64>().ok());
  let (h, m, sec) = (hms.next()??, hms.next()??, hms.next()??);
  // Hari sejak epoch (algoritma civil-from-days Howard Hinnant).
  let y = if mon <= 2 { year - 1 } else { year };
  let era = if y >= 0 { y } else { y - 399 } / 400;
  let yoe = y - era * 400;
  let mp = (mon + 9) % 12;
  let doy = (153 * mp + 2) / 5 + day - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  let days = era * 146_097 + doe - 719_468;
  Some(days * 86_400 + h * 3600 + m * 60 + sec)
}

/// Port aturan `run_keepalive_all`: perlu diperpanjang bila dipaksa, belum pernah, atau sudah > 6
/// jam DAN (expiry tidak diketahui ATAU sisa < 36 jam ATAU hasil terakhir tidak ok).
pub fn keepalive_needed(force: bool, last_keepalive_s: Option<i64>, expires_at_s: Option<i64>, last_ok: Option<bool>, now_s: i64) -> bool {
  if force {
    return true;
  }
  let Some(last) = last_keepalive_s else { return true };
  if now_s - last <= 6 * 3600 {
    return false;
  }
  match expires_at_s {
    None => true,
    Some(exp) => exp - now_s < 36 * 3600 || last_ok != Some(true),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn failure_classes() {
    assert_eq!(classify_failure("502 Bad Gateway"), FailureKind::Busy);
    assert_eq!(classify_failure("The service is temporarily unavailable, please try again"), FailureKind::Busy);
    assert_eq!(classify_failure("服务器繁忙，请稍后再试"), FailureKind::Busy);
    assert_eq!(classify_failure("You've reached your weekly usage limit."), FailureKind::Quota);
    assert_eq!(classify_failure("今日额度已用完"), FailureKind::Quota);
    assert_eq!(classify_failure("Video generation isn't available in your country yet."), FailureKind::Region);
    assert_eq!(classify_failure("视频生成失败：当前国家/地区不支持"), FailureKind::Region);
    // Wilayah + "try again" tetap wilayah, bukan sibuk.
    assert_eq!(classify_failure("Service unavailable in your region, try again later"), FailureKind::Region);
    assert_eq!(classify_failure("I can't help with that because it violates our policy"), FailureKind::Policy);
    assert_eq!(classify_failure("Muse needs_auth: sign in again"), FailureKind::Auth);
    assert_eq!(classify_failure("something odd"), FailureKind::Other);
    assert_eq!(classify_failure(""), FailureKind::Other);
  }

  #[test]
  fn media_refusal_lines() {
    let t = "Sure!\nI couldn't create the video because it's not available in your region.";
    assert!(media_refusal_line(t, true).is_some());
    assert!(media_refusal_line("Here is your picture", false).is_none());
    assert!(media_refusal_line("图片生成失败，请重试", false).is_some());
  }

  #[test]
  fn video_rules() {
    // Syarat 1: video selalu koneksi langsung perangkat.
    assert_eq!(route_for(JobKind::Video), Route::DeviceDirect);
    assert_eq!(route_for(JobKind::Image), Route::AccountDefault);
    assert_eq!(route_for(JobKind::Chat), Route::AccountDefault);
    // Syarat 2/3: wilayah → berhenti, tidak pindah akun, tidak retry.
    assert_eq!(failure_action(FailureKind::Region, 0, 3), FailureAction::Stop);
    // Kuota/sibuk diperlakukan seperti gambar.
    assert_eq!(failure_action(FailureKind::Quota, 0, 3), FailureAction::NextAccount);
    assert_eq!(failure_action(FailureKind::Busy, 0, 1), FailureAction::RetrySameAccount);
    assert_eq!(failure_action(FailureKind::Busy, 1, 1), FailureAction::NextAccount);
    assert_eq!(failure_action(FailureKind::Policy, 0, 3), FailureAction::Stop);
    assert_eq!(failure_action(FailureKind::Auth, 0, 3), FailureAction::Stop);
  }

  #[test]
  fn session_responses() {
    assert_eq!(classify_session_response(401, false, ""), SessionCheck::LoginExpired);
    assert_eq!(classify_session_response(403, false, ""), SessionCheck::AccessDenied);
    assert_eq!(classify_session_response(407, true, ""), SessionCheck::ProxyAuth);
    assert_eq!(classify_session_response(407, false, ""), SessionCheck::Upstream(407));
    assert_eq!(classify_session_response(200, false, "<html>"), SessionCheck::Unconfirmed);
    assert_eq!(classify_session_response(200, false, r#"{"status":"pending"}"#), SessionCheck::NoWorkspace("pending".into()));
    let a = classify_session_response(200, false, r#"{"status":"assigned","vm_id":"vm1","vm_state":"STOPPED"}"#);
    assert_eq!(should_wake(&a), Some("vm1".into()));
    assert!(!wake_confirmed(&a));
    let r = classify_session_response(200, false, r#"{"status":"assigned","vm_id":"vm1","vm_state":"RUNNING"}"#);
    assert!(wake_confirmed(&r));
    assert_eq!(should_wake(&r), None);
    let d = classify_session_response(200, false, r#"{"status":"assigned","vm_id":"vm1","vm_state":"DISABLED"}"#);
    assert_eq!(should_wake(&d), None);
  }

  #[test]
  fn set_cookie_merge() {
    let mut store = vec![StoredCookie { name: "hatch_sess".into(), value: "old".into(), expires: Some(100) }];
    // Nilai kosong diabaikan; tanpa expiry → expiry lama tetap.
    assert!(!merge_set_cookies(&mut store, &["hatch_sess=; Path=/"], 0));
    assert_eq!(store[0].value, "old");
    assert!(merge_set_cookies(&mut store, &["hatch_sess=new; Path=/; HttpOnly"], 0));
    assert_eq!(store[0], StoredCookie { name: "hatch_sess".into(), value: "new".into(), expires: Some(100) });
    assert!(!merge_set_cookies(&mut store, &["hatch_sess=new; Max-Age=172800"], 1000));
    assert_eq!(store[0].expires, Some(1000 + 172_800));
    assert!(merge_set_cookies(&mut store, &["hatch_gw=g1; Expires=Thu, 01 Jan 2027 00:00:00 GMT"], 0));
    assert_eq!(store[1].expires, Some(1_798_761_600));
  }

  #[test]
  fn keepalive_rule() {
    let h = 3600;
    assert!(keepalive_needed(false, None, None, None, 0));
    assert!(!keepalive_needed(false, Some(0), Some(100 * h), Some(true), 5 * h));
    assert!(!keepalive_needed(false, Some(0), Some(100 * h), Some(true), 7 * h));
    assert!(keepalive_needed(false, Some(0), Some(40 * h), Some(true), 7 * h));
    assert!(keepalive_needed(false, Some(0), Some(100 * h), Some(false), 7 * h));
    assert!(keepalive_needed(false, Some(0), None, Some(true), 7 * h));
    assert!(keepalive_needed(true, Some(0), Some(100 * h), Some(true), h));
  }
}
