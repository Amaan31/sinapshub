use super::{
  build_manual_proxy_outbound, build_singbox_config_full, collect_active_pool_nodes,
  ChainedAccountSpec, PoolLocalNode, RelayOutboundSpec,
};
use crate::storage::{ProxyPool, SubscriptionNode};
use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::ffi::{c_char, CStr, CString};
use std::net::TcpListener;
use std::sync::Mutex;
use tauri::AppHandle;
use url::Url;

type Start = unsafe extern "C" fn(*const c_char, *mut c_char, usize) -> usize;
type Stop = unsafe extern "C" fn(usize);
type NodeProbe = (String, String, Result<(u64, String), String>);

#[cfg(target_os = "ios")]
extern "C" {
  fn DiehaoSingBoxStart(config: *const c_char, error: *mut c_char, capacity: usize) -> usize;
  fn DiehaoSingBoxStop(handle: usize);
}

#[cfg(target_os = "ios")]
fn engine_api() -> Result<(Start, Stop), String> {
  Ok((DiehaoSingBoxStart, DiehaoSingBoxStop))
}

#[cfg(target_os = "android")]
fn engine_api() -> Result<(Start, Stop), String> {
  use libloading::Library;
  use std::sync::OnceLock;
  static API: OnceLock<Result<(Library, Start, Stop), String>> = OnceLock::new();
  let (_, start, stop) = API
    .get_or_init(|| unsafe {
      let load_error = |error| format!("加载移动端 sing-box 失败: {error}");
      let library = Library::new("libdiehao_sing_box.so").map_err(load_error)?;
      let start = *library
        .get::<Start>(b"DiehaoSingBoxStart\0")
        .map_err(load_error)?;
      let stop = *library.get::<Stop>(b"DiehaoSingBoxStop\0").map_err(load_error)?;
      Ok((library, start, stop))
    })
    .as_ref()
    .map_err(Clone::clone)?;
  Ok((*start, *stop))
}

struct Engine {
  handle: usize,
  stop: Stop,
}

impl Engine {
  fn start(ports: &[u16], nodes: &[&SubscriptionNode], enable_ipv6: bool) -> Result<Self, String> {
    let entries: Vec<_> = ports
      .iter()
      .zip(nodes)
      .map(|(&port, &node)| (port, node, false))
      .collect();
    Self::start_config(build_singbox_config_full(
      &entries,
      None,
      None,
      &[],
      None,
      enable_ipv6,
    ))
  }

  fn start_config(config: Value) -> Result<Self, String> {
    let config = CString::new(config.to_string()).map_err(|err| err.to_string())?;
    let (start, stop) = engine_api()?;
    let mut error = [0 as c_char; 1024];
    let handle = unsafe { start(config.as_ptr(), error.as_mut_ptr(), error.len()) };
    if handle == 0 {
      let error = unsafe { CStr::from_ptr(error.as_ptr()) }.to_string_lossy();
      return Err(format!("启动移动端 sing-box 失败: {error}"));
    }
    Ok(Self { handle, stop })
  }
}

impl Drop for Engine {
  fn drop(&mut self) {
    unsafe { (self.stop)(self.handle) };
  }
}

struct Runtime {
  _engine: Engine,
  signature: [u8; 32],
  pools: HashMap<String, Vec<PoolLocalNode>>,
}

struct RuntimeState {
  current: Option<Runtime>,
  generation: u64,
  closed: bool,
}

impl RuntimeState {
  const fn new() -> Self {
    Self {
      current: None,
      generation: 0,
      closed: false,
    }
  }
}

static RUNTIME: Mutex<RuntimeState> = Mutex::new(RuntimeState::new());

// Sinaps Hub: rantai pre-proxy (relay global → proxy landing akun) di Android.
// Engine sing-box terpisah dari runtime pool supaya perubahan relay tidak mengganggu pool.
struct ChainRuntime {
  _engine: Engine,
  signature: [u8; 32],
  relay_url: Option<Url>,
  accounts: HashMap<String, Url>,
}

struct ChainState {
  current: Option<ChainRuntime>,
  generation: u64,
  closed: bool,
}

static CHAIN: Mutex<ChainState> = Mutex::new(ChainState {
  current: None,
  generation: 0,
  closed: false,
});

fn allocate_ports(count: usize) -> Result<Vec<u16>, String> {
  let listeners = (0..count)
    .map(|_| TcpListener::bind("127.0.0.1:0"))
    .collect::<std::io::Result<Vec<_>>>();
  listeners
    .and_then(|listeners| {
      listeners
        .iter()
        .map(|listener| listener.local_addr().map(|address| address.port()))
        .collect()
    })
    .map_err(|error| format!("分配订阅节点本地端口失败: {error}"))
}

fn standalone_node(node: &SubscriptionNode) -> SubscriptionNode {
  let mut node = node.clone();
  if let Some(outbound) = node.outbound.as_object_mut() {
    outbound.remove("detour");
    outbound.remove("bind_interface");
    outbound.remove("routing_mark");
  }
  node
}

fn loopback_url(port: u16) -> Url {
  Url::parse(&format!("http://127.0.0.1:{port}")).expect("valid loopback proxy URL")
}

pub fn get_pool_local_nodes(pool_id: &str) -> Vec<PoolLocalNode> {
  RUNTIME
    .lock()
    .ok()
    .and_then(|state| state.current.as_ref()?.pools.get(pool_id).cloned())
    .unwrap_or_default()
}

pub fn get_pool_local_proxies(pool_id: &str) -> Vec<Url> {
  get_pool_local_nodes(pool_id)
    .into_iter()
    .map(|node| node.url)
    .collect()
}

pub fn shutdown_all() {
  let previous = RUNTIME.lock().ok().and_then(|mut state| {
    state.closed = true;
    state.generation = state.generation.wrapping_add(1);
    state.current.take()
  });
  drop(previous);
  let previous_chain = CHAIN.lock().ok().and_then(|mut state| {
    state.closed = true;
    state.generation = state.generation.wrapping_add(1);
    state.current.take()
  });
  drop(previous_chain);
}

pub fn get_chained_account_proxy(account_uuid: &str) -> Option<Url> {
  CHAIN
    .lock()
    .ok()
    .and_then(|state| state.current.as_ref()?.accounts.get(account_uuid).cloned())
}

#[allow(dead_code)]
pub fn get_relay_local_proxy() -> Option<Url> {
  CHAIN
    .lock()
    .ok()
    .and_then(|state| state.current.as_ref()?.relay_url.clone())
}

/// Jalankan / perbarui / hentikan engine rantai. `relay = None` atau tanpa akun = engine mati.
/// Pola port & drop engine sama dengan runtime pool (RUNTIME) di file ini.
pub async fn sync_chain_runtime(
  relay: Option<RelayOutboundSpec>,
  chained: Vec<ChainedAccountSpec>,
  enable_ipv6: bool,
) -> Result<(), String> {
  // Tanpa akun berantai, engine relay tidak dibutuhkan.
  let relay = if chained.is_empty() { None } else { relay };
  let mut hasher = Sha256::new();
  hasher.update(if enable_ipv6 { b"v6:1" } else { b"v6:0" });
  hasher.update(if super::has_ipv4_route() { b"v4:1" } else { b"v4:0" });
  if let Some(r) = relay.as_ref() {
    hasher.update(r.outbound.to_string().as_bytes());
  }
  for c in &chained {
    hasher.update(c.account_uuid.as_bytes());
    hasher.update(b"=");
    hasher.update(c.landing_url.as_bytes());
    hasher.update(b"\n");
  }
  let signature: [u8; 32] = hasher.finalize().into();
  let gen = {
    let mut state = CHAIN
      .lock()
      .map_err(|_| "移动端 sing-box 状态锁异常".to_string())?;
    if state.closed {
      return Ok(());
    }
    if relay.is_none() && state.current.is_none() {
      return Ok(());
    }
    if relay.is_some() && state.current.as_ref().map(|rt| rt.signature) == Some(signature) {
      // Batalkan tugas lama yang masih antre (mis. stop) agar engine yang cocok tetap hidup.
      state.generation = state.generation.wrapping_add(1);
      return Ok(());
    }
    state.generation = state.generation.wrapping_add(1);
    state.generation
  };
  tokio::task::spawn_blocking(move || {
    let Some(relay) = relay else {
      let mut state = CHAIN
        .lock()
        .map_err(|_| "移动端 sing-box 状态锁异常".to_string())?;
      if state.closed || state.generation != gen {
        return Ok(());
      }
      let previous = state.current.take();
      drop(state);
      drop(previous);
      return Ok(());
    };
    engine_api()?;
    let mut last_err = None;
    let mut started = None;
    for _ in 0..3 {
      let ports = allocate_ports(chained.len() + 1)?;
      let relay_port = ports[0];
      let chain_entries: Vec<(u16, &ChainedAccountSpec)> =
        ports[1..].iter().copied().zip(chained.iter()).collect();
      let config = build_singbox_config_full(
        &[],
        Some(&relay),
        Some(relay_port),
        &chain_entries,
        None,
        enable_ipv6,
      );
      match Engine::start_config(config) {
        Ok(engine) => {
          started = Some((ports, engine));
          break;
        }
        Err(err) => last_err = Some(err),
      }
    }
    let (ports, engine) = match started {
      Some(pair) => pair,
      None => {
        return Err(last_err.unwrap_or_else(|| "启动移动端 sing-box 失败".to_string()));
      }
    };
    let accounts: HashMap<String, Url> = chained
      .iter()
      .zip(ports[1..].iter())
      .map(|(spec, &port)| (spec.account_uuid.clone(), loopback_url(port)))
      .collect();
    let next = ChainRuntime {
      _engine: engine,
      signature,
      relay_url: Some(loopback_url(ports[0])),
      accounts,
    };
    let mut state = CHAIN
      .lock()
      .map_err(|_| "移动端 sing-box 状态锁异常".to_string())?;
    if state.closed || state.generation != gen {
      drop(state);
      drop(next);
      return Ok(());
    }
    let previous = state.current.replace(next);
    drop(state);
    drop(previous);
    Ok(())
  })
  .await
  .map_err(|error| format!("移动端 sing-box 任务失败: {error}"))?
}

/// Tes sekali jalan: relay → landing lewat engine sementara, lalu cek IP keluar.
pub async fn probe_chained_proxy_temp(
  _app: &AppHandle,
  relay_spec: &RelayOutboundSpec,
  landing_url: &str,
  entry_url: &str,
  enable_ipv6: bool,
) -> Result<crate::platform::ProxyTestResult, String> {
  let _ = build_manual_proxy_outbound(landing_url, "out_chain_0", Some("out_relay"), None)?;
  let relay = relay_spec.clone();
  let landing = landing_url.to_string();
  let (engine, port) = tokio::task::spawn_blocking(move || {
    let port = *allocate_ports(1)?
      .first()
      .ok_or_else(|| "分配本地链式测速端口失败".to_string())?;
    let spec = ChainedAccountSpec {
      account_uuid: "probe".to_string(),
      landing_url: landing,
    };
    let config = build_singbox_config_full(&[], Some(&relay), None, &[(port, &spec)], None, enable_ipv6);
    Ok::<_, String>((Engine::start_config(config)?, port))
  })
  .await
  .map_err(|error| format!("链式测速任务失败: {error}"))??;
  let local_proxy = loopback_url(port).to_string();
  let (res, exit_info) = tokio::join!(
    crate::platform::test_account_proxy(entry_url, &local_proxy),
    crate::platform::probe_proxy_exit_ip(&local_proxy)
  );
  let _ = tokio::task::spawn_blocking(move || drop(engine)).await;
  let mut result = res?;
  let route_tag = match crate::session_manager::current_ui_lang() {
    crate::session_manager::UI_LANG_ZH => format!("中转({}) → 落地代理", relay_spec.label),
    crate::session_manager::UI_LANG_EN => format!("Relay ({}) → landing proxy", relay_spec.label),
    _ => format!("Relay ({}) → proxy tujuan", relay_spec.label),
  };
  result.route_label = Some(route_tag.clone());
  if let Some((ip, loc)) = exit_info {
    let loc_part = loc.as_ref().map(|l| format!(" ({l})")).unwrap_or_default();
    result.exit_ip = Some(ip.clone());
    result.exit_location = loc;
    result.message = format!("{route_tag} · {} · {} {ip}{loc_part}", result.message, crate::session_manager::ui_text("出口", "exit", "IP keluar"));
  } else {
    result.message = format!("{route_tag} · {}", result.message);
  }
  Ok(result)
}

pub async fn validate_subscription_nodes(
  nodes: &[SubscriptionNode],
  enable_ipv6: bool,
) -> Result<(), String> {
  let nodes: Vec<_> = nodes
    .iter()
    .filter(|node| node.enabled)
    .take(super::MAX_ACTIVE_NODES_PER_POOL)
    .map(standalone_node)
    .collect();
  if nodes.is_empty() {
    return Ok(());
  }
  tokio::task::spawn_blocking(move || {
    let entries: Vec<_> = nodes.iter().map(|node| (0, node, false)).collect();
    let mut config = build_singbox_config_full(&entries, None, None, &[], None, enable_ipv6);
    config["inbounds"] = json!([]);
    config["route"] = json!({ "final": "direct" });
    Engine::start_config(config).map(drop)
  })
  .await
  .map_err(|error| format!("校验订阅节点失败: {error}"))?
}

pub async fn sync_runtime(pools: &[ProxyPool], enable_ipv6: bool) -> Result<(), String> {
  let entries: Vec<_> = pools
    .iter()
    .flat_map(|pool| {
      collect_active_pool_nodes(pool)
        .into_iter()
        .map(|node| (&pool.id, node))
    })
    .collect();
  let mut hasher = Sha256::new();
  hasher.update(if enable_ipv6 { b"v6:1" } else { b"v6:0" });
  hasher.update(if super::has_ipv4_route() { b"v4:1" } else { b"v4:0" });
  for (pool_id, node) in &entries {
    hasher.update(serde_json::to_vec(&(pool_id, node)).map_err(|error| error.to_string())?);
  }
  let signature: [u8; 32] = hasher.finalize().into();
  let gen = {
    let mut state = RUNTIME
      .lock()
      .map_err(|_| "移动端 sing-box 状态锁异常".to_string())?;
    if state.closed {
      return Ok(());
    }
    if entries.is_empty() && state.current.is_none() {
      return Ok(());
    }
    if state.current.as_ref().map(|runtime| runtime.signature) == Some(signature) {
      return Ok(());
    }
    state.generation = state.generation.wrapping_add(1);
    state.generation
  };
  let entries: Vec<_> = entries
    .into_iter()
    .map(|(pool_id, node)| (pool_id.clone(), standalone_node(node)))
    .collect();
  tokio::task::spawn_blocking(move || {
    if entries.is_empty() {
      let mut state = RUNTIME
        .lock()
        .map_err(|_| "移动端 sing-box 状态锁异常".to_string())?;
      if state.closed || state.generation != gen {
        return Ok(());
      }
      let previous = state.current.take();
      drop(state);
      drop(previous);
      return Ok(());
    }
    let next = (|| {
      engine_api()?;
      let mut last_err = None;
      let mut started = None;
      for _ in 0..3 {
        let ports = allocate_ports(entries.len())?;
        let nodes: Vec<_> = entries.iter().map(|(_, node)| node).collect();
        match Engine::start(&ports, &nodes, enable_ipv6) {
          Ok(engine) => {
            started = Some((ports, engine));
            break;
          }
          Err(err) => {
            last_err = Some(err);
          }
        }
      }
      let (ports, engine) = match started {
        Some(pair) => pair,
        None => return Err(last_err.unwrap_or_else(|| "启动移动端 sing-box 失败".to_string())),
      };
      let mut pools = HashMap::<String, Vec<PoolLocalNode>>::new();
      for ((pool_id, node), port) in entries.into_iter().zip(ports) {
        pools.entry(pool_id).or_default().push(PoolLocalNode {
          node_id: node.id,
          name: node.name,
          url: loopback_url(port),
        });
      }
      Ok(Runtime {
        _engine: engine,
        signature,
        pools,
      })
    })();
    match next {
      Ok(next) => {
        let mut state = RUNTIME
          .lock()
          .map_err(|_| "移动端 sing-box 状态锁异常".to_string())?;
        if state.closed || state.generation != gen {
          drop(state);
          drop(next);
          return Ok(());
        }
        let previous = state.current.replace(next);
        drop(state);
        drop(previous);
        Ok(())
      }
      Err(error) => Err(error),
    }
  })
  .await
  .map_err(|error| format!("移动端 sing-box 任务失败: {error}"))?
}

pub async fn test_subscription_nodes_temp(
  _app: &AppHandle,
  nodes: &[SubscriptionNode],
  _bypass_tun: bool,
  enable_ipv6: bool,
) -> Result<Vec<NodeProbe>, String> {
  static PROBE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
  let _guard = PROBE_LOCK.lock().await;
  let nodes: Vec<_> = nodes
    .iter()
    .filter(|node| node.enabled)
    .map(standalone_node)
    .collect();
  let mut results = Vec::new();
  for batch in nodes.chunks(super::MAX_ACTIVE_NODES_PER_POOL) {
    let batch = batch.to_vec();
    let (engine, endpoints) = tokio::task::spawn_blocking(move || {
      let ports = allocate_ports(batch.len())?;
      let engine = Engine::start(&ports, &batch.iter().collect::<Vec<_>>(), enable_ipv6)?;
      let endpoints: Vec<_> = batch.into_iter().zip(ports).collect();
      Ok::<_, String>((engine, endpoints))
    })
    .await
    .map_err(|error| format!("订阅节点测速任务失败: {error}"))??;
    results.extend(
      stream::iter(endpoints)
        .map(|(node, port)| async move {
          let outcome = crate::platform::test_proxy_node_latency(loopback_url(port).as_str())
            .await
            .and_then(|result| {
              if result.ok {
                Ok((result.latency_ms, result.message))
              } else {
                Err(result.message)
              }
            });
          (node.id, node.name, outcome)
        })
        .buffer_unordered(8)
        .collect::<Vec<_>>()
        .await,
    );
    let _ = tokio::task::spawn_blocking(move || drop(engine)).await;
  }
  Ok(results)
}
