//! Sinaps Hub: ambil + verifikasi proxy publik gratis per negara.
//!
//! Sumber (hanya DATA yang diunduh saat dipakai, tidak ada kode pihak ketiga yang disalin):
//! 1. ProxyScrape free-proxy-list (MIT) — mirror jsDelivr, lalu raw GitHub, per negara + protokol.
//! 2. iplocate free-proxy-list (MIT) — per negara.
//! 3. Proxifly free-proxy-list (GPL-3.0 untuk kodenya; datanya diambil saat runtime) — per negara.
//! 4. monosans proxy-list (MIT) — satu file JSON berisi geolokasi `exit_ip`.
//!    Data geolokasi monosans berasal dari MaxMind GeoLite (CC BY-SA 4.0):
//!    "This product includes GeoLite data created by MaxMind, available from https://www.maxmind.com".
//! 5. maximilianfeix free-proxy-list (MIT) — per negara.
//! 6. Cadangan API: Geonode (User-Agent browser, buang `transparent`) dan ProxyScrape v4.
//!
//! Setiap kandidat diverifikasi: HTTPS ke Cloudflare `cdn-cgi/trace` lewat proxy (sertifikat
//! dicek ketat oleh reqwest, DNS diselesaikan di sisi proxy lewat CONNECT), timeout 8 detik,
//! negara IP KELUAR wajib sama dengan negara yang diminta, lalu permintaan kedua harus memberi
//! IP keluar yang sama. Proxy `transparent` dibuang. Proxy gratis = operator tidak dikenal.

use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_CANDIDATES: usize = 200;
const HARD_LIMIT: usize = 40;
const VERIFY_CONCURRENCY: usize = 24;
const VERIFY_TIMEOUT: Duration = Duration::from_secs(8);
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const TRACE_URL: &str = "https://www.cloudflare.com/cdn-cgi/trace";
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeProxyItem {
  pub proxy: String,
  pub exit_ip: String,
  pub latency_ms: u64,
  pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeProxyFetchResult {
  pub country: String,
  pub total_found: usize,
  pub tested: usize,
  pub sources: Vec<String>,
  pub proxies: Vec<FreeProxyItem>,
}

#[derive(Debug, Clone)]
struct Candidate {
  url: String,
  source: &'static str,
}

fn normalize_country(raw: &str) -> Result<String, String> {
  let cc = raw.trim().to_ascii_uppercase();
  if cc.len() == 2 && cc.bytes().all(|b| b.is_ascii_uppercase()) {
    Ok(cc)
  } else {
    Err("免费代理国家代码无效（请使用两位字母，如 US / ID / SG）".to_string())
  }
}

fn normalize_protocols(raw: &[String]) -> Vec<&'static str> {
  let mut out = Vec::new();
  for p in raw {
    let mapped = match p.trim().to_ascii_lowercase().as_str() {
      "http" | "https" => "http",
      "socks5" | "socks" | "socks5h" => "socks5",
      _ => continue,
    };
    if !out.contains(&mapped) {
      out.push(mapped);
    }
  }
  if out.is_empty() {
    out.push("http");
    out.push("socks5");
  }
  out
}

/// Ubah `skema://ip:port` (atau ip+port+skema) menjadi URL proxy yang didukung bridge.
pub(crate) fn normalize_proxy(scheme: &str, host: &str, port: u16, protocols: &[&str]) -> Option<String> {
  let scheme = match scheme.trim().to_ascii_lowercase().as_str() {
    "http" | "https" => "http",
    "socks5" | "socks5h" => "socks5",
    _ => return None,
  };
  if !protocols.contains(&scheme) || port == 0 {
    return None;
  }
  let ip: std::net::IpAddr = host.trim().trim_matches(|c| c == '[' || c == ']').parse().ok()?;
  if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
    return None;
  }
  match ip {
    std::net::IpAddr::V4(v4) => {
      if v4.is_private() || v4.is_link_local() || v4.is_broadcast() {
        return None;
      }
    }
    std::net::IpAddr::V6(v6) => {
      let first = v6.segments()[0];
      if (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 {
        return None;
      }
    }
  }
  let host_fmt = match ip {
    std::net::IpAddr::V4(v4) => v4.to_string(),
    std::net::IpAddr::V6(v6) => format!("[{v6}]"),
  };
  Some(format!("{scheme}://{host_fmt}:{port}"))
}

/// Satu baris `skema://ip:port`. Baris tanpa skema memakai `default_scheme`.
pub(crate) fn parse_line(line: &str, default_scheme: Option<&str>, protocols: &[&str]) -> Option<String> {
  let line = line.trim();
  if line.is_empty() || line.starts_with('#') {
    return None;
  }
  let (scheme, rest) = match line.split_once("://") {
    Some((s, r)) => (s, r),
    None => (default_scheme?, line),
  };
  let rest = rest.trim().trim_end_matches('/');
  if rest.contains('@') || rest.contains('/') {
    return None;
  }
  let (host, port) = rest.rsplit_once(':')?;
  normalize_proxy(scheme, host, port.parse().ok()?, protocols)
}

#[derive(Deserialize)]
struct ProxyScrapeEntry {
  protocol: String,
  ip: String,
  port: u16,
  #[serde(default)]
  country_code: Option<String>,
  #[serde(default)]
  anonymity: Option<String>,
}

#[derive(Deserialize)]
struct ProxiflyEntry {
  protocol: String,
  ip: String,
  port: u16,
  #[serde(default)]
  anonymity: Option<String>,
  #[serde(default)]
  geolocation: Option<ProxiflyGeo>,
}

#[derive(Deserialize)]
struct ProxiflyGeo {
  #[serde(default)]
  country: Option<String>,
}

#[derive(Deserialize)]
struct MonosansEntry {
  protocol: String,
  host: String,
  port: u16,
  #[serde(default)]
  username: Option<String>,
  #[serde(default)]
  geolocation: Option<MonosansGeo>,
}

#[derive(Deserialize)]
struct MonosansGeo {
  #[serde(default)]
  country: Option<MonosansCountry>,
}

#[derive(Deserialize)]
struct MonosansCountry {
  #[serde(default)]
  iso_code: Option<String>,
}

#[derive(Deserialize)]
struct GeonodeResp {
  #[serde(default)]
  data: Vec<GeonodeEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeonodeEntry {
  ip: String,
  port: String,
  #[serde(default)]
  protocols: Vec<String>,
  #[serde(default)]
  anonymity_level: Option<String>,
  #[serde(default)]
  country: Option<String>,
}

fn is_transparent(anonymity: Option<&str>) -> bool {
  anonymity.is_some_and(|a| a.trim().eq_ignore_ascii_case("transparent"))
}

fn country_ok(declared: Option<&str>, country: &str) -> bool {
  declared.is_none_or(|c| c.trim().is_empty() || c.trim().eq_ignore_ascii_case(country))
}

pub(crate) fn parse_proxyscrape_json(body: &str, country: &str, protocols: &[&str]) -> Vec<String> {
  let Ok(list) = serde_json::from_str::<Vec<ProxyScrapeEntry>>(body) else {
    return Vec::new();
  };
  list
    .into_iter()
    .filter(|e| !is_transparent(e.anonymity.as_deref()) && country_ok(e.country_code.as_deref(), country))
    .filter_map(|e| normalize_proxy(&e.protocol, &e.ip, e.port, protocols))
    .collect()
}

pub(crate) fn parse_proxifly_json(body: &str, country: &str, protocols: &[&str]) -> Vec<String> {
  let Ok(list) = serde_json::from_str::<Vec<ProxiflyEntry>>(body) else {
    return Vec::new();
  };
  list
    .into_iter()
    .filter(|e| {
      !is_transparent(e.anonymity.as_deref())
        && country_ok(e.geolocation.as_ref().and_then(|g| g.country.as_deref()), country)
    })
    .filter_map(|e| normalize_proxy(&e.protocol, &e.ip, e.port, protocols))
    .collect()
}

/// monosans tidak punya file per negara: hanya entri yang geolokasinya JELAS sama yang dipakai.
pub(crate) fn parse_monosans_json(body: &str, country: &str, protocols: &[&str]) -> Vec<String> {
  let Ok(list) = serde_json::from_str::<Vec<MonosansEntry>>(body) else {
    return Vec::new();
  };
  list
    .into_iter()
    .filter(|e| e.username.as_deref().is_none_or(str::is_empty))
    .filter(|e| {
      e.geolocation
        .as_ref()
        .and_then(|g| g.country.as_ref())
        .and_then(|c| c.iso_code.as_deref())
        .is_some_and(|cc| cc.eq_ignore_ascii_case(country))
    })
    .filter_map(|e| normalize_proxy(&e.protocol, &e.host, e.port, protocols))
    .collect()
}

pub(crate) fn parse_geonode_json(body: &str, country: &str, protocols: &[&str]) -> Vec<String> {
  let Ok(resp) = serde_json::from_str::<GeonodeResp>(body) else {
    return Vec::new();
  };
  let mut out = Vec::new();
  for e in resp.data {
    if is_transparent(e.anonymity_level.as_deref()) || !country_ok(e.country.as_deref(), country) {
      continue;
    }
    let Ok(port) = e.port.trim().parse::<u16>() else {
      continue;
    };
    for p in &e.protocols {
      if let Some(url) = normalize_proxy(p, &e.ip, port, protocols) {
        out.push(url);
        break;
      }
    }
  }
  out
}

pub(crate) fn parse_text_list(body: &str, default_scheme: Option<&str>, protocols: &[&str]) -> Vec<String> {
  body
    .lines()
    .filter_map(|l| parse_line(l, default_scheme, protocols))
    .collect()
}

#[derive(Clone, Copy)]
enum Format {
  ProxyScrapeJson,
  ProxiflyJson,
  MonosansJson,
  GeonodeJson,
  Text(Option<&'static str>),
}

struct SourceUrl {
  name: &'static str,
  url: String,
  format: Format,
  browser_ua: bool,
}

/// Daftar URL sumber berurutan prioritas (mirror jsDelivr → raw GitHub → API).
fn source_urls(country: &str, protocols: &[&'static str]) -> Vec<SourceUrl> {
  let lc = country.to_ascii_lowercase();
  let uc = country;
  let mut v = Vec::new();
  for proto in protocols {
    for base in [
      "https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main",
      "https://raw.githubusercontent.com/proxyscrape/free-proxy-list/main",
    ] {
      v.push(SourceUrl {
        name: "ProxyScrape",
        url: format!("{base}/proxies/countries/{lc}/{proto}/data.json"),
        format: Format::ProxyScrapeJson,
        browser_ua: false,
      });
    }
  }
  for base in [
    "https://cdn.jsdelivr.net/gh/iplocate/free-proxy-list@main",
    "https://raw.githubusercontent.com/iplocate/free-proxy-list/main",
  ] {
    v.push(SourceUrl {
      name: "iplocate",
      url: format!("{base}/countries/{uc}/proxies.txt"),
      format: Format::Text(None),
      browser_ua: false,
    });
  }
  for base in [
    "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main",
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main",
  ] {
    v.push(SourceUrl {
      name: "Proxifly",
      url: format!("{base}/proxies/countries/{uc}/data.json"),
      format: Format::ProxiflyJson,
      browser_ua: false,
    });
  }
  for base in [
    "https://cdn.jsdelivr.net/gh/monosans/proxy-list@main",
    "https://raw.githubusercontent.com/monosans/proxy-list/main",
  ] {
    v.push(SourceUrl {
      name: "monosans",
      url: format!("{base}/proxies.json"),
      format: Format::MonosansJson,
      browser_ua: false,
    });
  }
  for base in [
    "https://cdn.jsdelivr.net/gh/maximilianfeix/free-proxy-list@main",
    "https://raw.githubusercontent.com/maximilianfeix/free-proxy-list/main",
  ] {
    v.push(SourceUrl {
      name: "maximilianfeix",
      url: format!("{base}/countries/{lc}.txt"),
      format: Format::Text(None),
      browser_ua: false,
    });
  }
  let geonode_protos = protocols.join(",");
  v.push(SourceUrl {
    name: "Geonode",
    url: format!(
      "https://proxylist.geonode.com/api/proxy-list?limit=100&page=1&sort_by=lastChecked&sort_type=desc&country={uc}&protocols={geonode_protos}"
    ),
    format: Format::GeonodeJson,
    browser_ua: true,
  });
  for proto in protocols {
    v.push(SourceUrl {
      name: "ProxyScrape API",
      url: format!(
        "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=text&country={lc}&protocol={proto}&anonymity=elite,anonymous&timeout=5000"
      ),
      format: Format::Text(Some(proto)),
      browser_ua: false,
    });
  }
  v
}

fn parse_with(format: Format, body: &str, country: &str, protocols: &[&str]) -> Vec<String> {
  match format {
    Format::ProxyScrapeJson => parse_proxyscrape_json(body, country, protocols),
    Format::ProxiflyJson => parse_proxifly_json(body, country, protocols),
    Format::MonosansJson => parse_monosans_json(body, country, protocols),
    Format::GeonodeJson => parse_geonode_json(body, country, protocols),
    Format::Text(default_scheme) => parse_text_list(body, default_scheme, protocols),
  }
}

async fn download(client: &reqwest::Client, src: &SourceUrl) -> Option<String> {
  let mut req = client.get(&src.url);
  if src.browser_ua {
    req = req.header(reqwest::header::USER_AGENT, BROWSER_UA);
  }
  let resp = req.send().await.ok()?;
  if !resp.status().is_success() {
    return None;
  }
  if resp.content_length().is_some_and(|len| len as usize > MAX_BODY_BYTES) {
    return None;
  }
  let bytes = resp.bytes().await.ok()?;
  if bytes.len() > MAX_BODY_BYTES {
    return None;
  }
  Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Bagian jalur setelah cabang (`@main/` di jsDelivr, `/main/` di raw GitHub), agar
/// dua mirror dari file yang sama punya kunci sama.
fn mirror_path(url: &str) -> &str {
  url
    .split_once("@main/")
    .or_else(|| url.split_once("/main/"))
    .map(|(_, p)| p)
    .unwrap_or(url)
}

/// DNS-over-HTTPS untuk mengunduh daftar sumber (menghindari blokir DNS ISP).
/// Urutan: Cloudflare 1.1.1.1 → Google 8.8.8.8 (keduanya via IP, sertifikat dicek) →
/// DNS sistem sebagai cadangan terakhir.
struct DohResolver {
  client: reqwest::Client,
}

/// Batas total waktu DoH sebelum jatuh ke DNS sistem.
const DOH_BUDGET: Duration = Duration::from_secs(4);

#[derive(Deserialize)]
struct DohAnswer {
  #[serde(rename = "type")]
  rtype: u16,
  data: String,
}

#[derive(Deserialize)]
struct DohResponse {
  #[serde(rename = "Answer", default)]
  answer: Vec<DohAnswer>,
}

pub(crate) fn parse_doh(body: &str) -> Vec<std::net::IpAddr> {
  serde_json::from_str::<DohResponse>(body)
    .map(|r| {
      r.answer
        .into_iter()
        .filter(|a| a.rtype == 1 || a.rtype == 28)
        .filter_map(|a| a.data.trim().parse().ok())
        .collect()
    })
    .unwrap_or_default()
}

impl reqwest::dns::Resolve for DohResolver {
  fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
    let client = self.client.clone();
    let host = name.as_str().to_string();
    Box::pin(async move {
      // DoH dibatasi total 4 detik: di jaringan yang memblokir 1.1.1.1/8.8.8.8 (koneksi
      // menggantung), resolusi harus cepat jatuh ke DNS sistem, bukan menghabiskan seluruh
      // timeout unduhan (ditemukan saat tes di emulator Android, 11 Des 2026).
      let doh = async {
        for endpoint in ["https://1.1.1.1/dns-query", "https://8.8.8.8/resolve"] {
          let mut ips = Vec::new();
          for rtype in ["A", "AAAA"] {
            let resp = match client
              .get(endpoint)
              .query(&[("name", host.as_str()), ("type", rtype)])
              .header(reqwest::header::ACCEPT, "application/dns-json")
              .send()
              .await
            {
              Ok(resp) => resp,
              // Endpoint tidak terjangkau: jangan coba tipe record berikutnya di endpoint ini.
              Err(_) => break,
            };
            if let Ok(body) = resp.text().await {
              ips.extend(parse_doh(&body));
            }
            if !ips.is_empty() {
              break;
            }
          }
          if !ips.is_empty() {
            return ips;
          }
        }
        Vec::new()
      };
      if let Ok(ips) = tokio::time::timeout(DOH_BUDGET, doh).await {
        if !ips.is_empty() {
          let addrs: reqwest::dns::Addrs =
            Box::new(ips.into_iter().map(|ip| std::net::SocketAddr::new(ip, 0)));
          return Ok(addrs);
        }
      }
      let sys: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
        .await
        .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
        .collect();
      let addrs: reqwest::dns::Addrs = Box::new(sys.into_iter());
      Ok(addrs)
    })
  }
}

fn list_client() -> Result<reqwest::Client, String> {
  let doh_client = crate::platform::new_reqwest_client_builder()
    .connect_timeout(Duration::from_secs(2))
    .timeout(Duration::from_secs(3))
    .build()
    .map_err(|_| "下载免费代理列表失败".to_string())?;
  crate::platform::new_reqwest_client_builder()
    .user_agent("SinapsHub/1.0 (+free-proxy-list)")
    .dns_resolver(std::sync::Arc::new(DohResolver { client: doh_client }))
    .connect_timeout(Duration::from_secs(8))
    .timeout(Duration::from_secs(20))
    .build()
    .map_err(|_| "下载免费代理列表失败".to_string())
}

type CacheKey = (String, Vec<&'static str>);
type CacheVal = (Instant, Vec<Candidate>, Vec<String>);

fn cache() -> &'static Mutex<HashMap<CacheKey, CacheVal>> {
  static CACHE: std::sync::OnceLock<Mutex<HashMap<CacheKey, CacheVal>>> = std::sync::OnceLock::new();
  CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Kumpulkan kandidat dari semua sumber (dedupe per skema+ip+port). Mirror kedua dari sumber
/// yang sama hanya dicoba kalau mirror pertama gagal. Hasil di-cache 5 menit.
async fn collect_candidates(
  country: &str,
  protocols: &[&'static str],
) -> Result<(Vec<Candidate>, Vec<String>), String> {
  let key = (country.to_string(), protocols.to_vec());
  if let Ok(guard) = cache().lock() {
    if let Some((at, cands, used)) = guard.get(&key) {
      if at.elapsed() < CACHE_TTL {
        return Ok((cands.clone(), used.clone()));
      }
    }
  }
  let client = list_client()?;

  let mut seen = HashSet::new();
  let mut out = Vec::new();
  let mut used: Vec<String> = Vec::new();
  let mut done_keys: HashSet<String> = HashSet::new();
  for src in source_urls(country, protocols) {
    // Kunci per "sumber + jalur" agar mirror cadangan dilewati bila mirror utama berhasil.
    let path_key = format!("{}|{}", src.name, mirror_path(&src.url));
    if done_keys.contains(&path_key) {
      continue;
    }
    let Some(body) = download(&client, &src).await else {
      continue;
    };
    done_keys.insert(path_key);
    let parsed = parse_with(src.format, &body, country, protocols);
    let before = out.len();
    for url in parsed {
      if seen.insert(url.clone()) {
        out.push(Candidate { url, source: src.name });
      }
    }
    if out.len() > before && !used.iter().any(|u| u == src.name) {
      used.push(src.name.to_string());
    }
  }
  if out.is_empty() {
    return Err(if used.is_empty() && done_keys.is_empty() {
      "免费代理来源暂时不可用，请稍后重试".to_string()
    } else {
      "公开来源暂无该国家的免费代理".to_string()
    });
  }
  if let Ok(mut guard) = cache().lock() {
    guard.insert(key, (Instant::now(), out.clone(), used.clone()));
  }
  Ok((out, used))
}

/// Ambil sampel merata agar tidak selalu baris teratas saja.
fn spread_sample<T: Clone>(list: Vec<T>, limit: usize) -> Vec<T> {
  if list.len() <= limit {
    return list;
  }
  let step = list.len() as f64 / limit as f64;
  (0..limit)
    .map(|i| list[((i as f64) * step) as usize].clone())
    .collect()
}

pub(crate) fn parse_trace(body: &str) -> Option<(String, String)> {
  let mut ip = None;
  let mut loc = None;
  for line in body.lines() {
    if let Some(v) = line.strip_prefix("ip=") {
      ip = Some(v.trim().to_string());
    } else if let Some(v) = line.strip_prefix("loc=") {
      loc = Some(v.trim().to_ascii_uppercase());
    }
  }
  Some((ip.filter(|s| !s.is_empty())?, loc.filter(|s| !s.is_empty())?))
}

async fn trace_through(client: &reqwest::Client) -> Option<(String, String)> {
  let resp = client.get(TRACE_URL).send().await.ok()?;
  if !resp.status().is_success() {
    return None;
  }
  let body = resp.text().await.ok()?;
  parse_trace(&body)
}

/// Verifikasi satu proxy: HTTPS ketat lewat proxy, negara keluar sama, IP keluar stabil 2x.
async fn verify(candidate: Candidate, country: String) -> Option<FreeProxyItem> {
  let upstream = url::Url::parse(&candidate.url).ok()?;
  let local = crate::proxy_bridge::resolve_local_http_proxy(&upstream).ok()?;
  let proxy = reqwest::Proxy::all(local.as_str()).ok()?;
  let client = crate::platform::new_reqwest_client_builder()
    .user_agent(BROWSER_UA)
    .proxy(proxy)
    .connect_timeout(VERIFY_TIMEOUT)
    .timeout(VERIFY_TIMEOUT)
    .pool_max_idle_per_host(0)
    .redirect(reqwest::redirect::Policy::none())
    .build()
    .ok()?;
  let started = Instant::now();
  let (ip1, loc1) = trace_through(&client).await?;
  let latency_ms = started.elapsed().as_millis() as u64;
  if loc1 != country {
    return None;
  }
  let (ip2, loc2) = trace_through(&client).await?;
  if ip2 != ip1 || loc2 != country {
    return None;
  }
  Some(FreeProxyItem {
    proxy: candidate.url,
    exit_ip: ip1,
    latency_ms,
    source: candidate.source.to_string(),
  })
}

pub async fn fetch_free_proxies(
  raw_country: &str,
  raw_protocols: &[String],
  limit: Option<usize>,
) -> Result<FreeProxyFetchResult, String> {
  crate::sinaps_env::ensure_public_proxy_allowed()?;
  let country = normalize_country(raw_country)?;
  let protocols = normalize_protocols(raw_protocols);
  let keep = limit.unwrap_or(20).clamp(1, HARD_LIMIT);
  let (candidates, sources) = collect_candidates(&country, &protocols).await?;
  let total_found = candidates.len();
  let sample = spread_sample(candidates, MAX_CANDIDATES);
  let tested = sample.len();
  let mut alive: Vec<FreeProxyItem> = stream::iter(sample)
    .map(|c| verify(c, country.clone()))
    .buffer_unordered(VERIFY_CONCURRENCY)
    .filter_map(|r| async move { r })
    .collect()
    .await;
  alive.sort_by_key(|p| p.latency_ms);
  alive.truncate(keep);
  Ok(FreeProxyFetchResult {
    country,
    total_found,
    tested,
    sources,
    proxies: alive,
  })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeProxyCountry {
  pub code: String,
  /// Jumlah terbanyak yang tercatat di satu sumber (sumber sudah mengecek hidupnya
  /// beberapa menit/jam sebelumnya; app tetap mengecek ulang saat mengambil).
  pub listed: u32,
}

/// Ambil peta `kode negara → jumlah` dari objek JSON pada jalur `path`.
pub(crate) fn country_counts_at(body: &str, path: &[&str]) -> Vec<(String, u32)> {
  let Ok(mut v) = serde_json::from_str::<serde_json::Value>(body) else {
    return Vec::new();
  };
  for key in path {
    v = match v.get(*key) {
      Some(next) => next.clone(),
      None => return Vec::new(),
    };
  }
  let Some(obj) = v.as_object() else {
    return Vec::new();
  };
  obj
    .iter()
    .filter_map(|(k, n)| {
      let code = k.trim().to_ascii_uppercase();
      let count = u32::try_from(n.as_u64()?).ok()?;
      (code.len() == 2 && code.bytes().all(|b| b.is_ascii_uppercase())).then_some((code, count))
    })
    .collect()
}

/// Semua negara yang punya stok di sumber publik (gabungan statistik ProxyScrape, Proxifly,
/// maximilianfeix). Dipakai untuk pemilih negara; hasil di-cache 10 menit.
pub async fn list_free_proxy_countries() -> Result<Vec<FreeProxyCountry>, String> {
  static CACHE: std::sync::OnceLock<Mutex<Option<(Instant, Vec<FreeProxyCountry>)>>> =
    std::sync::OnceLock::new();
  let cache = CACHE.get_or_init(|| Mutex::new(None));
  if let Ok(guard) = cache.lock() {
    if let Some((at, list)) = guard.as_ref() {
      if at.elapsed() < Duration::from_secs(10 * 60) {
        return Ok(list.clone());
      }
    }
  }
  let client = list_client().map_err(|_| "免费代理来源暂时不可用，请稍后重试".to_string())?;
  let stats: [(&str, &[&str], &[&str]); 3] = [
    (
      "ProxyScrape",
      &[
        "https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/stats.json",
        "https://raw.githubusercontent.com/proxyscrape/free-proxy-list/main/proxies/stats.json",
      ],
      &["by_country"],
    ),
    (
      "Proxifly",
      &[
        "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/meta/data.json",
        "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/meta/data.json",
      ],
      &["totals", "countries"],
    ),
    (
      "maximilianfeix",
      &[
        "https://cdn.jsdelivr.net/gh/maximilianfeix/free-proxy-list@main/stats.json",
        "https://raw.githubusercontent.com/maximilianfeix/free-proxy-list/main/stats.json",
      ],
      &["countries"],
    ),
  ];
  let mut merged: HashMap<String, u32> = HashMap::new();
  let mut any_ok = false;
  for (name, urls, path) in stats {
    for url in urls {
      let src = SourceUrl {
        name,
        url: (*url).to_string(),
        format: Format::Text(None),
        browser_ua: false,
      };
      let Some(body) = download(&client, &src).await else {
        continue;
      };
      let counts = country_counts_at(&body, path);
      if counts.is_empty() {
        continue;
      }
      any_ok = true;
      for (code, n) in counts {
        let e = merged.entry(code).or_insert(0);
        *e = (*e).max(n);
      }
      break;
    }
  }
  if !any_ok {
    return Err("免费代理来源暂时不可用，请稍后重试".to_string());
  }
  let mut list: Vec<FreeProxyCountry> = merged
    .into_iter()
    .map(|(code, listed)| FreeProxyCountry { code, listed })
    .collect();
  list.sort_by(|a, b| b.listed.cmp(&a.listed).then_with(|| a.code.cmp(&b.code)));
  if let Ok(mut guard) = cache.lock() {
    *guard = Some((Instant::now(), list.clone()));
  }
  Ok(list)
}

const HEAL_TARGET: usize = 20;
const HEAL_MIN_ALIVE: usize = 8;

/// Health-check berkala untuk pool proxy gratis: cek ulang tiap proxy (negara keluar, HTTPS
/// ketat, 2x), buang yang mati/pindah negara, isi ulang dari sumber publik bila tersisa < 8.
/// `None` = tidak ada perubahan yang aman dibuat (mis. jaringan sedang putus total).
pub async fn heal_pool(raw_country: &str, current: &[String]) -> Option<Vec<String>> {
  // Emulator / mesin cloud: jangan sentuh proxy publik sama sekali (lihat sinaps_env.rs).
  if crate::sinaps_env::ensure_public_proxy_allowed().is_err() {
    return None;
  }
  let country = normalize_country(raw_country).ok()?;
  let all_protocols = ["http", "socks5"];
  let candidates: Vec<Candidate> = current
    .iter()
    .filter_map(|line| parse_line(line, None, &all_protocols).map(|url| (line, url)))
    .filter(|(line, url)| line.trim() == url.as_str())
    .map(|(_, url)| Candidate { url, source: "pool" })
    .collect();
  // Baris yang bukan proxy gratis biasa (mis. ada user:pass) tidak disentuh.
  let untouched: Vec<String> = current
    .iter()
    .filter(|line| !line.trim().is_empty())
    .filter(|line| !candidates.iter().any(|c| c.url == line.trim()))
    .cloned()
    .collect();
  let alive: Vec<String> = stream::iter(candidates.clone())
    .map(|c| verify(c, country.clone()))
    .buffer_unordered(VERIFY_CONCURRENCY)
    .filter_map(|r| async move { r.map(|p| p.proxy) })
    .collect()
    .await;
  if alive.is_empty() && !candidates.is_empty() {
    // Semua gagal sekaligus: kemungkinan jaringan perangkat yang putus. Coba isi ulang;
    // kalau sumber juga tak terjangkau, jangan kosongkan pool.
    let refill = fetch_free_proxies(&country, &[], Some(HEAL_TARGET)).await.ok()?;
    if refill.proxies.is_empty() {
      return None;
    }
    let mut next = untouched;
    next.extend(refill.proxies.into_iter().map(|p| p.proxy));
    return Some(next);
  }
  let untouched_len = untouched.len();
  let mut next = untouched;
  // Pertahankan urutan asli untuk yang masih hidup.
  for c in &candidates {
    if alive.contains(&c.url) {
      next.push(c.url.clone());
    }
  }
  if alive.len() < HEAL_MIN_ALIVE {
    if let Ok(refill) = fetch_free_proxies(&country, &[], Some(HEAL_TARGET)).await {
      for p in refill.proxies {
        if next.len() >= HEAL_TARGET + untouched_len {
          break;
        }
        if !next.contains(&p.proxy) {
          next.push(p.proxy);
        }
      }
    }
  }
  Some(next)
}

#[derive(Deserialize)]
struct WebshareResp {
  #[serde(default)]
  results: Vec<WebshareEntry>,
}

#[derive(Deserialize)]
struct WebshareEntry {
  username: String,
  password: String,
  proxy_address: Option<String>,
  port: u16,
  #[serde(default)]
  valid: Option<bool>,
}

/// Opsi tambahan: daftar proxy dari akun Webshare MILIK PENGGUNA sendiri (API key-nya sendiri).
/// Kunci tidak disimpan oleh aplikasi; hanya dipakai untuk satu permintaan ini.
pub async fn fetch_webshare_proxies(api_key: &str) -> Result<Vec<String>, String> {
  let key = api_key.trim();
  if key.is_empty() || key.len() > 200 || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
    return Err("Webshare API Key 无效".to_string());
  }
  let client = crate::platform::new_reqwest_client_builder()
    .connect_timeout(Duration::from_secs(10))
    .timeout(Duration::from_secs(20))
    .build()
    .map_err(|_| "连接 Webshare 失败".to_string())?;
  let resp = client
    .get("https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=100")
    .header(reqwest::header::AUTHORIZATION, format!("Token {key}"))
    .send()
    .await
    .map_err(|_| "连接 Webshare 失败".to_string())?;
  let status = resp.status();
  if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
    return Err("Webshare API Key 无效或无权限".to_string());
  }
  if !status.is_success() {
    return Err("连接 Webshare 失败".to_string());
  }
  let bytes = resp.bytes().await.map_err(|_| "连接 Webshare 失败".to_string())?;
  if bytes.len() > MAX_BODY_BYTES {
    return Err("连接 Webshare 失败".to_string());
  }
  let parsed: WebshareResp =
    serde_json::from_slice(&bytes).map_err(|_| "连接 Webshare 失败".to_string())?;
  Ok(webshare_to_urls(parsed.results))
}

fn webshare_to_urls(entries: Vec<WebshareEntry>) -> Vec<String> {
  let mut out = Vec::new();
  for e in entries {
    if e.valid == Some(false) {
      continue;
    }
    let Some(addr) = e.proxy_address.as_deref().map(str::trim).filter(|a| !a.is_empty()) else {
      continue;
    };
    let Ok(mut url) = url::Url::parse(&format!("http://{addr}:{}", e.port)) else {
      continue;
    };
    if url.set_username(&e.username).is_err() || url.set_password(Some(&e.password)).is_err() {
      continue;
    }
    let s = url.to_string().trim_end_matches('/').to_string();
    if !out.contains(&s) {
      out.push(s);
    }
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parses_supported_lines_and_skips_rest() {
    let body = "socks5://8.8.4.4:1080\nhttp://1.1.1.1:80\nsocks4://9.9.9.9:4145\n\
                http://127.0.0.1:8080\nhttp://10.0.0.1:3128\njunk\nhttp://5.5.5.5:0\nhttp://u:p@6.6.6.6:80\n";
    let all = parse_text_list(body, None, &["http", "socks5"]);
    assert_eq!(all, vec!["socks5://8.8.4.4:1080", "http://1.1.1.1:80"]);
    let bare = parse_text_list("7.7.7.7:3128\n", Some("http"), &["http"]);
    assert_eq!(bare, vec!["http://7.7.7.7:3128"]);
  }

  #[test]
  fn json_sources_drop_transparent_and_other_countries() {
    let ps = r#"[{"protocol":"socks5","ip":"103.240.68.154","port":1080,"country_code":"ID","anonymity":"elite"},
      {"protocol":"http","ip":"103.220.45.207","port":8080,"country_code":"ID","anonymity":"transparent"},
      {"protocol":"http","ip":"8.8.8.8","port":80,"country_code":"US","anonymity":"elite"}]"#;
    assert_eq!(parse_proxyscrape_json(ps, "ID", &["http", "socks5"]), vec!["socks5://103.240.68.154:1080"]);
    let pf = r#"[{"protocol":"socks5","ip":"103.142.255.32","port":1080,"anonymity":"transparent","geolocation":{"country":"ID"}},
      {"protocol":"http","ip":"103.1.2.3","port":8080,"anonymity":"elite","geolocation":{"country":"ID"}}]"#;
    assert_eq!(parse_proxifly_json(pf, "ID", &["http", "socks5"]), vec!["http://103.1.2.3:8080"]);
    let gn = r#"{"data":[{"ip":"36.92.193.99","port":"1080","protocols":["socks5"],"anonymityLevel":"elite","country":"ID"},
      {"ip":"36.92.193.98","port":"80","protocols":["http"],"anonymityLevel":"transparent","country":"ID"}]}"#;
    assert_eq!(parse_geonode_json(gn, "ID", &["http", "socks5"]), vec!["socks5://36.92.193.99:1080"]);
  }

  #[test]
  fn monosans_requires_matching_geo_and_no_auth() {
    let body = r#"[{"protocol":"http","username":null,"password":null,"host":"36.1.2.3","port":8080,"geolocation":{"country":{"iso_code":"ID"}}},
      {"protocol":"socks5","username":null,"host":"36.1.2.4","port":1080,"geolocation":{"country":{"iso_code":"MY"}}},
      {"protocol":"socks5","username":"u","host":"36.1.2.5","port":1080,"geolocation":{"country":{"iso_code":"ID"}}},
      {"protocol":"socks5","username":null,"host":"36.1.2.6","port":1080}]"#;
    assert_eq!(parse_monosans_json(body, "ID", &["http", "socks5"]), vec!["http://36.1.2.3:8080"]);
  }

  #[test]
  fn mirror_paths_match_across_cdns() {
    assert_eq!(
      mirror_path("https://cdn.jsdelivr.net/gh/iplocate/free-proxy-list@main/countries/ID/proxies.txt"),
      mirror_path("https://raw.githubusercontent.com/iplocate/free-proxy-list/main/countries/ID/proxies.txt")
    );
  }

  #[test]
  fn webshare_entries_become_auth_urls() {
    let entries = vec![
      WebshareEntry { username: "us er".into(), password: "p@ss".into(), proxy_address: Some("1.2.3.4".into()), port: 8000, valid: Some(true) },
      WebshareEntry { username: "x".into(), password: "y".into(), proxy_address: None, port: 1, valid: Some(true) },
      WebshareEntry { username: "x".into(), password: "y".into(), proxy_address: Some("5.6.7.8".into()), port: 2, valid: Some(false) },
    ];
    assert_eq!(webshare_to_urls(entries), vec!["http://us%20er:p%40ss@1.2.3.4:8000"]);
  }

  #[test]
  fn country_counts_follow_path() {
    let body = r#"{"totals":{"countries":{"ID":12,"us":5,"XXX":3,"ZZ":"x"}}}"#;
    let mut got = country_counts_at(body, &["totals", "countries"]);
    got.sort();
    assert_eq!(got, vec![("ID".to_string(), 12), ("US".to_string(), 5)]);
    assert!(country_counts_at(body, &["nope"]).is_empty());
  }

  #[test]
  fn doh_answers_parse() {
    let body = r#"{"Status":0,"Answer":[{"name":"x.","type":5,"data":"y."},{"name":"y.","type":1,"data":"104.16.1.2"},{"name":"y.","type":28,"data":"2606:4700::1"}]}"#;
    let ips = parse_doh(body);
    assert_eq!(ips.len(), 2);
    assert!(parse_doh("{}").is_empty());
  }

  #[test]
  fn trace_parsing() {
    let body = "fl=1\nh=www.cloudflare.com\nip=36.92.193.99\nts=1\nloc=ID\ntls=TLSv1.3\n";
    assert_eq!(parse_trace(body), Some(("36.92.193.99".to_string(), "ID".to_string())));
    assert_eq!(parse_trace("ip=1.1.1.1\n"), None);
  }

  #[test]
  fn country_must_be_two_letters() {
    assert_eq!(normalize_country(" id ").unwrap(), "ID");
    assert!(normalize_country("IDN").is_err());
  }

  #[test]
  fn sample_is_bounded() {
    let list: Vec<u32> = (0..500).collect();
    assert_eq!(spread_sample(list, 60).len(), 60);
  }

  #[test]
  fn sources_prefer_jsdelivr_then_raw_then_api() {
    let s = source_urls("ID", &["socks5"]);
    assert!(s[0].url.starts_with("https://cdn.jsdelivr.net/gh/proxyscrape/"));
    assert!(s[0].url.ends_with("/countries/id/socks5/data.json"));
    assert!(s[1].url.starts_with("https://raw.githubusercontent.com/proxyscrape/"));
    assert!(s.last().unwrap().url.starts_with("https://api.proxyscrape.com/"));
  }
}
