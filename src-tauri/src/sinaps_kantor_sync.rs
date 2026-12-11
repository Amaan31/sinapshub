//! Sinaps Hub: data Kantor (reaksi, Pustaka, keputusan, ringkasan ruang, tugas berkode) yang
//! ikut bundel sinkron terenkripsi (`SyncBundlePayload.sinapsKantor`).
//!
//! Alur:
//! - WebView menyimpan data Kantor di localStorage. Setiap kali berubah (dan saat app dibuka),
//!   WebView memanggil `sinaps_kantor_exchange` → Rust menggabung ke file
//!   `<app_data>/sinaps-kantor-sync.json` dan mengembalikan hasil gabungan.
//! - Ekspor bundel (file .maam, LAN QR, relay, WebDAV/cloud) membaca file itu.
//! - Impor bundel menggabung bagian ini ke file, lalu memancarkan event `sinaps-kantor-changed`
//!   supaya WebView mengambil hasil gabungan.
//!
//! Aturan gabung (lihat juga docs/SKEMA-KANTOR-SYNC.md):
//! - Dedup per id (reaksi per (pesan, pengguna, emoji); ringkasan per ruang).
//! - Konflik: `updatedAt` terbaru menang; seri = data lokal tetap.
//! - Impor TIDAK PERNAH menghapus data lokal yang masih hidup: tanda hapus (`deleted`) dari
//!   perangkat lain tidak menghapus item lokal. Tanda hapus lokal yang lebih baru mencegah item
//!   lama hidup lagi. Reaksi berupa status (aktif/tidak) sehingga ikut aturan "terbaru menang".
//! - Bundel lama tanpa bagian ini: tidak ada yang berubah.
//! - Versi skema lebih baru dari yang dikenal: bagian ini dilewati (tidak ditebak).
//! - Gelombang F: kunci mesin (`machineLocks`) — satu mesin hanya untuk satu akun. Lihat
//!   `merge_locks`: dua tautan aktif ke akun berbeda → yang LEBIH DULU menautkan menang (kecuali
//!   salah satunya dibuat setelah melihat pelepasan tautan lawannya); lepas vs tautan → kejadian
//!   terbaru menang. Rekaman kunci tidak pernah dihapus, hanya ditandai `released`.
//! - Gelombang G: tautan permanen diganti kunci sementara (`lease: true`, dari sinaps_leases).
//!   Lihat `lease_incoming_wins`: kunci yang masih berlaku (heartbeat + ttl) mengalahkan yang
//!   kedaluwarsa; dua kunci hidup → yang lebih dulu diambil menang; tanda lepas hanya mengalahkan
//!   kunci yang sama (Lepaskan paksa).
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const KANTOR_SYNC_SCHEMA_VERSION: u32 = 1;
const FILE_NAME: &str = "sinaps-kantor-sync.json";

const MAX_REACTIONS: usize = 20_000;
const MAX_LIBRARY: usize = 2_000;
const MAX_DECISIONS: usize = 5_000;
const MAX_SUMMARIES: usize = 1_000;
const MAX_TASKS: usize = 2_000;
const MAX_LOCKS: usize = 1_000;
const MAX_FAVORITES: usize = 5_000;
const MAX_ID: usize = 200;
/// Jam perangkat lain boleh maju paling banyak 1 hari; lebih dari itu dipotong supaya
/// satu perangkat dengan jam salah tidak "menang selamanya".
const MAX_CLOCK_SKEW_MS: u64 = 24 * 60 * 60 * 1000;

fn schema_v1() -> u32 {
  KANTOR_SYNC_SCHEMA_VERSION
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorReaction {
  pub message_id: String,
  #[serde(default)]
  pub room_id: String,
  pub user_id: String,
  pub emoji: String,
  #[serde(default)]
  pub active: bool,
  #[serde(default)]
  pub updated_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorLibraryItem {
  pub id: String,
  #[serde(default)]
  pub title: String,
  #[serde(default)]
  pub body: String,
  #[serde(default)]
  pub tags: String,
  #[serde(default)]
  pub created_at: u64,
  #[serde(default)]
  pub updated_at: u64,
  #[serde(default)]
  pub deleted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorDecision {
  pub id: String,
  #[serde(default)]
  pub room_id: String,
  #[serde(default)]
  pub text: String,
  #[serde(default)]
  pub created_at: u64,
  #[serde(default)]
  pub updated_at: u64,
  #[serde(default)]
  pub deleted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorRoomSummary {
  pub room_id: String,
  #[serde(default)]
  pub text: String,
  #[serde(default)]
  pub updated_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorTask {
  pub id: String,
  #[serde(default)]
  pub code: String,
  #[serde(default)]
  pub title: String,
  #[serde(default)]
  pub detail: String,
  /// `{ providerId, uuid }` atau null (akun ikut bundel di bagian `accounts`).
  #[serde(default)]
  pub assignee: Option<serde_json::Value>,
  #[serde(default)]
  pub status: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub sent_at: Option<u64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub done_at: Option<u64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub reply: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
  #[serde(default)]
  pub created_at: u64,
  #[serde(default)]
  pub updated_at: u64,
  #[serde(default)]
  pub deleted: bool,
}

/// Kunci mesin (Gelombang F): mesin `machine_ref` sedang dipegang akun `owner`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorMachineLock {
  pub machine_ref: String,
  #[serde(default)]
  pub machine_label: String,
  /// `{ providerId, uuid }` akun pemegang (tetap disimpan saat dilepas, untuk riwayat).
  #[serde(default)]
  pub owner: Option<serde_json::Value>,
  #[serde(default)]
  pub owner_label: String,
  /// Waktu tautan dibuat (dipakai untuk aturan "yang lebih dulu menang").
  #[serde(default)]
  pub linked_at: u64,
  /// `updatedAt` rekaman pelepasan yang dilihat perangkat saat menautkan (0 = mesin belum pernah
  /// dilepas di perangkat itu). Tautan yang dibuat setelah melihat pelepasan menggantikan tautan lama.
  #[serde(default)]
  pub based_on: u64,
  #[serde(default)]
  pub updated_at: u64,
  #[serde(default)]
  pub released: bool,
  /// Gelombang G: rekaman kunci sementara (lease) dari sinaps_leases. `false` = tautan permanen
  /// lama Gelombang F, yang sekarang hanya dibaca sebagai "mesin favorit" di WebView.
  #[serde(default, skip_serializing_if = "is_false")]
  pub lease: bool,
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub device: String,
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub task: String,
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub holder_kind: String,
  #[serde(default, skip_serializing_if = "is_zero")]
  pub heartbeat_at: u64,
  #[serde(default, skip_serializing_if = "is_zero")]
  pub ttl_ms: u64,
}

fn is_false(b: &bool) -> bool {
  !*b
}
fn is_zero(n: &u64) -> bool {
  *n == 0
}

/// Rekaman lease disimpan dengan `machine_ref` berawalan ini supaya tidak pernah menimpa tautan
/// lama (favorit) untuk mesin yang sama. App versi lama melihatnya sebagai mesin tak dikenal.
pub const LEASE_REF_PREFIX: &str = "lease|";

/// Kunci sementara masih berlaku pada `now_ms`? Tautan lama (bukan lease) tidak pernah dianggap hidup.
pub fn lease_live(l: &KantorMachineLock, now_ms: u64) -> bool {
  l.lease && !l.released && l.owner.is_some() && l.ttl_ms > 0 && l.heartbeat_at.saturating_add(l.ttl_ms) >= now_ms
}

/// Aturan gabung bila salah satu rekaman adalah lease (Gelombang G).
pub fn lease_incoming_wins(cur: &KantorMachineLock, inc: &KantorMachineLock, now_ms: u64) -> bool {
  if cur == inc {
    return false;
  }
  let (cl, il) = (lease_live(cur, now_ms), lease_live(inc, now_ms));
  let same_lease = cur.linked_at == inc.linked_at && owner_key(&cur.owner) == owner_key(&inc.owner);
  match (cl, il) {
    // Dua kunci hidup: yang lebih dulu diambil menang; kunci yang sama → heartbeat terbaru.
    (true, true) if same_lease => inc.heartbeat_at > cur.heartbeat_at || inc.updated_at > cur.updated_at,
    (true, true) => {
      if inc.linked_at != cur.linked_at {
        inc.linked_at < cur.linked_at
      } else {
        owner_key(&inc.owner) < owner_key(&cur.owner)
      }
    }
    // Kunci hidup hanya kalah oleh tanda lepas yang lebih baru untuk kunci yang sama (Lepaskan paksa).
    (true, false) => same_lease && inc.released && inc.updated_at > cur.updated_at,
    (false, true) => !(same_lease && cur.released && cur.updated_at > inc.updated_at),
    (false, false) => inc.updated_at > cur.updated_at,
  }
}

fn owner_key(v: &Option<serde_json::Value>) -> String {
  match v {
    Some(serde_json::Value::Object(o)) => format!(
      "{}:{}",
      o.get("providerId").and_then(|x| x.as_str()).unwrap_or(""),
      o.get("uuid").and_then(|x| x.as_str()).unwrap_or("")
    ),
    _ => String::new(),
  }
}

/// Siapa yang menang antara dua rekaman kunci untuk mesin yang sama. `true` = `inc` menggantikan `cur`.
pub fn lock_incoming_wins(cur: &KantorMachineLock, inc: &KantorMachineLock) -> bool {
  if cur == inc {
    return false;
  }
  let both_active = !cur.released && !inc.released;
  if both_active && owner_key(&cur.owner) != owner_key(&inc.owner) {
    // Bentrok: dua akun berbeda memegang mesin yang sama.
    let inc_saw_release = inc.based_on > 0 && inc.based_on >= cur.linked_at;
    let cur_saw_release = cur.based_on > 0 && cur.based_on >= inc.linked_at;
    if inc_saw_release != cur_saw_release {
      return inc_saw_release;
    }
    if inc.linked_at != cur.linked_at {
      return inc.linked_at < cur.linked_at;
    }
    return owner_key(&inc.owner) < owner_key(&cur.owner);
  }
  // Pemilik sama, atau salah satu dilepas: kejadian terbaru menang; seri = data yang ada tetap.
  inc.updated_at > cur.updated_at
}

fn merge_locks(base: &mut Vec<KantorMachineLock>, incoming: Vec<KantorMachineLock>, now_ms: u64, stats: &mut MergeStats) {
  for item in incoming {
    match base.iter().position(|x| x.machine_ref == item.machine_ref) {
      None => {
        base.push(item);
        stats.added += 1;
      }
      Some(i) => {
        let wins = if base[i].lease || item.lease {
          lease_incoming_wins(&base[i], &item, now_ms)
        } else {
          lock_incoming_wins(&base[i], &item)
        };
        if wins {
          base[i] = item;
          stats.updated += 1;
        }
      }
    }
  }
}

/// Gelombang I: mesin favorit per akun. Status aktif/tidak (seperti reaksi): hapus favorit =
/// `active: false` yang ikut tersinkron; bentrok → `updated_at` terbaru menang di semua mode.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorMachineFavorite {
  pub account_key: String,
  pub machine_ref: String,
  #[serde(default)]
  pub active: bool,
  #[serde(default)]
  pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KantorSyncPart {
  #[serde(default = "schema_v1")]
  pub schema_version: u32,
  #[serde(default)]
  pub reactions: Vec<KantorReaction>,
  #[serde(default)]
  pub library: Vec<KantorLibraryItem>,
  #[serde(default)]
  pub decisions: Vec<KantorDecision>,
  #[serde(default)]
  pub room_summaries: Vec<KantorRoomSummary>,
  #[serde(default)]
  pub tasks: Vec<KantorTask>,
  #[serde(default)]
  pub machine_locks: Vec<KantorMachineLock>,
  /// Gelombang I; bundel lama tanpa field ini tetap terbaca.
  #[serde(default)]
  pub machine_favorites: Vec<KantorMachineFavorite>,
}

impl Default for KantorSyncPart {
  fn default() -> Self {
    Self {
      schema_version: KANTOR_SYNC_SCHEMA_VERSION,
      reactions: Vec::new(),
      library: Vec::new(),
      decisions: Vec::new(),
      room_summaries: Vec::new(),
      tasks: Vec::new(),
      machine_locks: Vec::new(),
      machine_favorites: Vec::new(),
    }
  }
}

impl KantorSyncPart {
  pub fn is_empty(&self) -> bool {
    self.reactions.is_empty()
      && self.library.is_empty()
      && self.decisions.is_empty()
      && self.room_summaries.is_empty()
      && self.tasks.is_empty()
      && self.machine_locks.is_empty()
      && self.machine_favorites.is_empty()
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeMode {
  /// `incoming` = keadaan terbaru dari WebView perangkat ini: tanda hapus berlaku.
  Local,
  /// `incoming` = bundel dari perangkat lain: tidak menghapus item lokal yang masih hidup.
  Import,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStats {
  pub added: usize,
  pub updated: usize,
  pub skipped_newer_schema: bool,
}

impl MergeStats {
  pub fn changed(&self) -> usize {
    self.added + self.updated
  }
}

fn clip(s: &str, max_chars: usize) -> String {
  if s.chars().count() <= max_chars {
    s.to_string()
  } else {
    s.chars().take(max_chars).collect()
  }
}

fn valid_id(s: &str) -> bool {
  let t = s.trim();
  !t.is_empty() && t.len() <= MAX_ID
}

fn clamp_ts(ts: u64, now_ms: u64) -> u64 {
  ts.min(now_ms.saturating_add(MAX_CLOCK_SKEW_MS))
}

/// Rapikan data masuk: buang id kosong/terlalu panjang, potong teks, batasi jumlah, jepit waktu.
pub fn sanitize(mut part: KantorSyncPart, now_ms: u64) -> KantorSyncPart {
  part.reactions.retain(|r| {
    valid_id(&r.message_id) && valid_id(&r.user_id) && !r.emoji.trim().is_empty() && r.emoji.len() <= 32
  });
  part.reactions.truncate(MAX_REACTIONS);
  for r in &mut part.reactions {
    r.room_id = clip(&r.room_id, MAX_ID);
    r.updated_at = clamp_ts(r.updated_at, now_ms);
  }
  part.library.retain(|x| valid_id(&x.id));
  part.library.truncate(MAX_LIBRARY);
  for x in &mut part.library {
    x.title = clip(&x.title, 200);
    x.body = clip(&x.body, 20_000);
    x.tags = clip(&x.tags, 200);
    x.updated_at = clamp_ts(x.updated_at.max(x.created_at), now_ms);
    x.created_at = clamp_ts(x.created_at, now_ms);
  }
  part.decisions.retain(|x| valid_id(&x.id));
  part.decisions.truncate(MAX_DECISIONS);
  for x in &mut part.decisions {
    x.room_id = clip(&x.room_id, MAX_ID);
    x.text = clip(&x.text, 4_000);
    x.updated_at = clamp_ts(x.updated_at.max(x.created_at), now_ms);
    x.created_at = clamp_ts(x.created_at, now_ms);
  }
  part.room_summaries.retain(|x| valid_id(&x.room_id));
  part.room_summaries.truncate(MAX_SUMMARIES);
  for x in &mut part.room_summaries {
    x.text = clip(&x.text, 20_000);
    x.updated_at = clamp_ts(x.updated_at, now_ms);
  }
  part.tasks.retain(|x| valid_id(&x.id));
  part.tasks.truncate(MAX_TASKS);
  for x in &mut part.tasks {
    x.code = clip(&x.code, 40);
    x.title = clip(&x.title, 200);
    x.detail = clip(&x.detail, 8_000);
    x.reply = x.reply.as_deref().map(|s| clip(s, 20_000));
    x.error = x.error.as_deref().map(|s| clip(s, 2_000));
    if !matches!(x.status.as_str(), "queued" | "doing" | "done") {
      x.status = "queued".to_string();
    }
    if !matches!(x.assignee, None | Some(serde_json::Value::Object(_))) {
      x.assignee = None;
    }
    x.updated_at = clamp_ts(x.updated_at.max(x.created_at), now_ms);
    x.created_at = clamp_ts(x.created_at, now_ms);
  }
  part.machine_favorites.retain(|x| valid_id(&x.machine_ref) && !x.account_key.trim().is_empty() && x.account_key.len() <= 420);
  part.machine_favorites.truncate(MAX_FAVORITES);
  for x in &mut part.machine_favorites {
    x.updated_at = clamp_ts(x.updated_at, now_ms);
  }
  part.machine_locks.retain(|x| valid_id(&x.machine_ref));
  part.machine_locks.truncate(MAX_LOCKS);
  for x in &mut part.machine_locks {
    x.machine_label = clip(&x.machine_label, 120);
    x.owner_label = clip(&x.owner_label, 200);
    if !matches!(x.owner, None | Some(serde_json::Value::Object(_))) {
      x.owner = None;
    }
    if x.owner.is_none() {
      x.released = true;
    }
    x.linked_at = clamp_ts(x.linked_at, now_ms);
    x.based_on = clamp_ts(x.based_on, now_ms);
    x.updated_at = clamp_ts(x.updated_at.max(x.linked_at), now_ms);
    x.device = clip(&x.device, 64);
    x.task = clip(&x.task, 200);
    x.holder_kind = clip(&x.holder_kind, 20);
    x.heartbeat_at = clamp_ts(x.heartbeat_at, now_ms);
    if x.lease {
      x.ttl_ms = x.ttl_ms.min(120 * 60_000);
    }
  }
  part
}

/// Gabung satu jenis rekaman ber-id dengan aturan LWW + aturan hapus sesuai mode.
fn merge_keyed<T: Clone + PartialEq>(
  base: &mut Vec<T>,
  incoming: Vec<T>,
  mode: MergeMode,
  key: impl Fn(&T) -> String,
  updated_at: impl Fn(&T) -> u64,
  deleted: impl Fn(&T) -> bool,
  stats: &mut MergeStats,
) {
  let mut index: BTreeMap<String, usize> = BTreeMap::new();
  for (i, item) in base.iter().enumerate() {
    index.insert(key(item), i);
  }
  for item in incoming {
    let k = key(&item);
    match index.get(&k).copied() {
      None => {
        index.insert(k, base.len());
        base.push(item);
        stats.added += 1;
      }
      Some(i) => {
        let cur = &base[i];
        if updated_at(&item) <= updated_at(cur) || *cur == item {
          continue;
        }
        if mode == MergeMode::Import && deleted(&item) && !deleted(cur) {
          // Impor tidak menghapus data lokal yang masih hidup.
          continue;
        }
        base[i] = item;
        stats.updated += 1;
      }
    }
  }
}

/// Gabung `incoming` ke `base`. Tidak pernah membuang rekaman dari `base`.
pub fn merge_into(base: &mut KantorSyncPart, incoming: KantorSyncPart, mode: MergeMode, now_ms: u64) -> MergeStats {
  let mut stats = MergeStats::default();
  if incoming.schema_version == 0 || incoming.schema_version > KANTOR_SYNC_SCHEMA_VERSION {
    stats.skipped_newer_schema = incoming.schema_version > KANTOR_SYNC_SCHEMA_VERSION;
    return stats;
  }
  let incoming = sanitize(incoming, now_ms);
  base.schema_version = KANTOR_SYNC_SCHEMA_VERSION;
  merge_keyed(
    &mut base.reactions,
    incoming.reactions,
    MergeMode::Local, // reaksi = status aktif/tidak, "terbaru menang" di semua mode
    |r| format!("{}\u{1f}{}\u{1f}{}", r.message_id, r.user_id, r.emoji),
    |r| r.updated_at,
    |_| false,
    &mut stats,
  );
  merge_keyed(&mut base.library, incoming.library, mode, |x| x.id.clone(), |x| x.updated_at, |x| x.deleted, &mut stats);
  merge_keyed(&mut base.decisions, incoming.decisions, mode, |x| x.id.clone(), |x| x.updated_at, |x| x.deleted, &mut stats);
  merge_keyed(
    &mut base.room_summaries,
    incoming.room_summaries,
    MergeMode::Local,
    |x| x.room_id.clone(),
    |x| x.updated_at,
    |_| false,
    &mut stats,
  );
  merge_keyed(&mut base.tasks, incoming.tasks, mode, |x| x.id.clone(), |x| x.updated_at, |x| x.deleted, &mut stats);
  merge_keyed(
    &mut base.machine_favorites,
    incoming.machine_favorites,
    MergeMode::Local, // status aktif/tidak: hapus favorit ikut tersinkron, terbaru menang
    |x| format!("{}\u{1f}{}", x.account_key, x.machine_ref),
    |x| x.updated_at,
    |_| false,
    &mut stats,
  );
  // Kunci mesin: aturan sama di kedua mode (lihat lock_incoming_wins).
  merge_locks(&mut base.machine_locks, incoming.machine_locks, now_ms, &mut stats);
  stats
}

// ---------------- File keadaan di folder data app ----------------

static STATE_PATH: OnceLock<PathBuf> = OnceLock::new();
static STATE_LOCK: Mutex<()> = Mutex::new(());

/// Dipanggil sekali di setup() dengan app_data_dir.
pub fn init(app_data_dir: &Path) {
  let _ = STATE_PATH.set(app_data_dir.join(FILE_NAME));
}

pub fn load_from(path: &Path) -> Result<KantorSyncPart, String> {
  match std::fs::read_to_string(path) {
    Ok(raw) if raw.trim().is_empty() => Ok(KantorSyncPart::default()),
    Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("kantor sync file is invalid; not overwriting it: {e}")),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(KantorSyncPart::default()),
    Err(e) => Err(format!("kantor sync file read failed: {e}")),
  }
}

pub fn save_to(path: &Path, part: &KantorSyncPart) -> Result<(), String> {
  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir).map_err(|e| format!("kantor sync dir: {e}"))?;
  }
  let tmp = path.with_extension("json.tmp");
  let raw = serde_json::to_vec(part).map_err(|e| format!("kantor sync serialize: {e}"))?;
  std::fs::write(&tmp, raw).map_err(|e| format!("kantor sync write: {e}"))?;
  std::fs::rename(&tmp, path).map_err(|e| format!("kantor sync rename: {e}"))
}

/// Gabung + simpan di bawah kunci (dipakai oleh exchange dan impor).
pub fn merge_file(path: &Path, incoming: KantorSyncPart, mode: MergeMode, now_ms: u64) -> Result<(KantorSyncPart, MergeStats), String> {
  let _guard = STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
  let mut base = load_from(path)?;
  let stats = merge_into(&mut base, incoming, mode, now_ms);
  if stats.changed() > 0 || !path.exists() {
    save_to(path, &base)?;
  }
  Ok((base, stats))
}

fn state_path() -> Result<&'static PathBuf, String> {
  STATE_PATH.get().ok_or_else(|| "kantor sync is not initialised".to_string())
}

/// WebView → Rust: gabung keadaan lokal, kembalikan hasil gabungan.
pub fn exchange(local: KantorSyncPart, now_ms: u64) -> Result<KantorSyncPart, String> {
  let (merged, _) = merge_file(state_path()?, local, MergeMode::Local, now_ms)?;
  Ok(merged)
}

/// Untuk ekspor bundel: None bila belum ada data (bundel tetap sama seperti versi lama).
pub fn export_part() -> Option<KantorSyncPart> {
  let path = STATE_PATH.get()?;
  let _guard = STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
  load_from(path).ok().filter(|p| !p.is_empty())
}

/// Untuk impor bundel dari perangkat lain.
pub fn import_part(remote: KantorSyncPart, now_ms: u64) -> Result<MergeStats, String> {
  let (_, stats) = merge_file(state_path()?, remote, MergeMode::Import, now_ms)?;
  Ok(stats)
}

#[cfg(test)]
mod tests {
  use super::*;

  const NOW: u64 = 1_800_000_000_000;

  fn lib(id: &str, title: &str, at: u64, deleted: bool) -> KantorLibraryItem {
    KantorLibraryItem { id: id.into(), title: title.into(), created_at: 1, updated_at: at, deleted, ..Default::default() }
  }

  fn react(msg: &str, user: &str, emoji: &str, active: bool, at: u64) -> KantorReaction {
    KantorReaction { message_id: msg.into(), user_id: user.into(), emoji: emoji.into(), active, updated_at: at, ..Default::default() }
  }

  fn fav(acc: &str, r: &str, active: bool, at: u64) -> KantorMachineFavorite {
    KantorMachineFavorite { account_key: acc.into(), machine_ref: r.into(), active, updated_at: at }
  }

  #[test]
  fn machine_favorites_latest_wins_and_delete_syncs() {
    // Bundel lama tanpa machineFavorites tetap terbaca.
    let old: KantorSyncPart = serde_json::from_str(r#"{"schemaVersion":1,"reactions":[]}"#).unwrap();
    assert!(old.machine_favorites.is_empty());
    let mut base = KantorSyncPart { machine_favorites: vec![fav("a", "dev:1", true, 10), fav("a", "dev:2", true, 10)], ..Default::default() };
    // Perangkat lain menghapus dev:1 (lebih baru) dan menambah dev:3; salinan lama dev:2 nonaktif kalah.
    let inc = KantorSyncPart {
      machine_favorites: vec![fav("a", "dev:1", false, 20), fav("a", "dev:3", true, 15), fav("a", "dev:2", false, 5)],
      ..Default::default()
    };
    let st = merge_into(&mut base, inc, MergeMode::Import, 1_000);
    assert_eq!(st.added, 1);
    let get = |r: &str| base.machine_favorites.iter().find(|x| x.machine_ref == r).unwrap().active;
    assert!(!get("dev:1"), "hapus favorit ikut tersinkron walau mode impor");
    assert!(get("dev:2"), "tanda hapus lebih lama tidak menang");
    assert!(get("dev:3"));
    // Ditambah lagi setelah dihapus (lebih baru) → aktif lagi.
    merge_into(&mut base, KantorSyncPart { machine_favorites: vec![fav("a", "dev:1", true, 30)], ..Default::default() }, MergeMode::Import, 1_000);
    assert!(base.machine_favorites.iter().find(|x| x.machine_ref == "dev:1").unwrap().active);
    // Rekaman rusak dibuang.
    let s2 = sanitize(KantorSyncPart { machine_favorites: vec![fav("", "dev:9", true, 1), fav("a", "", true, 1)], ..Default::default() }, 1_000);
    assert!(s2.machine_favorites.is_empty());
  }

  #[test]
  fn old_bundle_without_part_still_parses() {
    // Bundel lama: bagian sinapsKantor tidak ada → serde default = None di SyncBundlePayload,
    // dan bagian kosong `{}` tetap terbaca sebagai skema 1.
    let p: KantorSyncPart = serde_json::from_str("{}").unwrap();
    assert_eq!(p.schema_version, 1);
    assert!(p.is_empty());
  }

  #[test]
  fn import_never_removes_local_and_dedups_by_id() {
    let mut base = KantorSyncPart { library: vec![lib("a", "A", 10, false), lib("b", "B", 10, false)], ..Default::default() };
    let remote = KantorSyncPart { library: vec![lib("a", "A", 10, false), lib("c", "C", 5, false)], ..Default::default() };
    let st = merge_into(&mut base, remote, MergeMode::Import, NOW);
    assert_eq!(st.added, 1);
    assert_eq!(st.updated, 0);
    let ids: Vec<_> = base.library.iter().map(|x| x.id.as_str()).collect();
    assert_eq!(ids, vec!["a", "b", "c"]);
  }

  #[test]
  fn newest_timestamp_wins_ties_keep_local() {
    let mut base = KantorSyncPart { library: vec![lib("a", "old", 10, false), lib("b", "local", 20, false)], ..Default::default() };
    let remote = KantorSyncPart { library: vec![lib("a", "new", 11, false), lib("b", "remote", 20, false)], ..Default::default() };
    merge_into(&mut base, remote, MergeMode::Import, NOW);
    assert_eq!(base.library[0].title, "new");
    assert_eq!(base.library[1].title, "local");
  }

  #[test]
  fn remote_tombstone_does_not_delete_local_but_local_tombstone_blocks_old_copy() {
    let mut base = KantorSyncPart { library: vec![lib("a", "keep", 10, false), lib("z", "gone", 30, true)], ..Default::default() };
    let remote = KantorSyncPart { library: vec![lib("a", "keep", 50, true), lib("z", "gone", 20, false)], ..Default::default() };
    merge_into(&mut base, remote, MergeMode::Import, NOW);
    assert!(!base.library[0].deleted, "import must not delete a live local item");
    assert!(base.library[1].deleted, "older remote copy must not revive a local delete");
    // Edit di perangkat lain SETELAH dihapus di sini → hidup lagi (data tidak hilang).
    let remote2 = KantorSyncPart { library: vec![lib("z", "edited later", 40, false)], ..Default::default() };
    merge_into(&mut base, remote2, MergeMode::Import, NOW);
    assert!(!base.library[1].deleted);
    assert_eq!(base.library[1].title, "edited later");
  }

  #[test]
  fn local_mode_applies_user_deletes() {
    let mut base = KantorSyncPart { library: vec![lib("a", "x", 10, false)], ..Default::default() };
    let local = KantorSyncPart { library: vec![lib("a", "x", 11, true)], ..Default::default() };
    merge_into(&mut base, local, MergeMode::Local, NOW);
    assert!(base.library[0].deleted);
  }

  #[test]
  fn reactions_merge_per_message_user_emoji_latest_wins() {
    let mut base = KantorSyncPart {
      reactions: vec![react("m1", "owner", "👍", true, 10), react("m1", "owner", "❓", true, 10)],
      ..Default::default()
    };
    let remote = KantorSyncPart {
      reactions: vec![
        react("m1", "owner", "👍", false, 20), // dicabut belakangan di perangkat lain
        react("m1", "owner", "❓", false, 5),  // pencabutan lama: kalah
        react("m1", "other", "👍", true, 7),   // pengguna lain: rekaman terpisah
        react("m2", "owner", "✅", true, 3),
      ],
      ..Default::default()
    };
    let st = merge_into(&mut base, remote, MergeMode::Import, NOW);
    assert_eq!(st.added, 2);
    assert_eq!(st.updated, 1);
    let find = |m: &str, u: &str, e: &str| base.reactions.iter().find(|r| r.message_id == m && r.user_id == u && r.emoji == e).unwrap().active;
    assert!(!find("m1", "owner", "👍"));
    assert!(find("m1", "owner", "❓"));
    assert!(find("m1", "other", "👍"));
    assert!(find("m2", "owner", "✅"));
    assert_eq!(base.reactions.len(), 4);
  }

  #[test]
  fn newer_schema_is_skipped_and_future_timestamps_clamped() {
    let mut base = KantorSyncPart::default();
    let future = KantorSyncPart { schema_version: 99, library: vec![lib("a", "x", 1, false)], ..Default::default() };
    let st = merge_into(&mut base, future, MergeMode::Import, NOW);
    assert!(st.skipped_newer_schema);
    assert!(base.library.is_empty());

    let skewed = KantorSyncPart { library: vec![lib("a", "x", u64::MAX, false)], ..Default::default() };
    merge_into(&mut base, skewed, MergeMode::Import, NOW);
    assert_eq!(base.library[0].updated_at, NOW + MAX_CLOCK_SKEW_MS);
  }

  #[test]
  fn sanitize_drops_bad_records_and_fixes_status() {
    let part = KantorSyncPart {
      library: vec![lib("", "no id", 1, false), lib(&"x".repeat(500), "long id", 1, false)],
      reactions: vec![react("m", "u", "", true, 1)],
      tasks: vec![KantorTask { id: "t".into(), status: "hacked".into(), assignee: Some(serde_json::json!("str")), ..Default::default() }],
      ..Default::default()
    };
    let s = sanitize(part, NOW);
    assert!(s.library.is_empty());
    assert!(s.reactions.is_empty());
    assert_eq!(s.tasks[0].status, "queued");
    assert!(s.tasks[0].assignee.is_none());
  }

  #[test]
  fn file_roundtrip_and_corrupt_file_not_overwritten() {
    let dir = std::env::temp_dir().join(format!("sinaps-kantor-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join(FILE_NAME);
    let (m, st) = merge_file(&path, KantorSyncPart { library: vec![lib("a", "A", 1, false)], ..Default::default() }, MergeMode::Local, NOW).unwrap();
    assert_eq!(st.added, 1);
    assert_eq!(load_from(&path).unwrap(), m);
    std::fs::write(&path, "{broken").unwrap();
    assert!(merge_file(&path, KantorSyncPart::default(), MergeMode::Import, NOW).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{broken");
  }

  fn lock(machine: &str, owner: &str, linked: u64, based: u64, upd: u64, released: bool) -> KantorMachineLock {
    let (p, u) = owner.split_once(':').unwrap_or(("", ""));
    KantorMachineLock {
      machine_ref: machine.into(),
      owner: if owner.is_empty() { None } else { Some(serde_json::json!({ "providerId": p, "uuid": u })) },
      owner_label: owner.into(),
      linked_at: linked,
      based_on: based,
      updated_at: upd,
      released,
      ..Default::default()
    }
  }

  #[test]
  fn lock_conflict_first_linker_wins_both_directions() {
    let a = lock("dev:mi9", "muse:A", 100, 0, 100, false);
    let b = lock("dev:mi9", "chatgpt:B", 200, 0, 200, false);
    for (first, second, winner) in [(a.clone(), b.clone(), "muse:A"), (b.clone(), a.clone(), "muse:A")] {
      let mut base = KantorSyncPart { machine_locks: vec![first], ..Default::default() };
      merge_into(&mut base, KantorSyncPart { machine_locks: vec![second], ..Default::default() }, MergeMode::Import, NOW);
      assert_eq!(owner_key(&base.machine_locks[0].owner), winner);
      assert_eq!(base.machine_locks.len(), 1);
    }
  }

  #[test]
  fn lock_release_then_relink_supersedes_old_holder() {
    // A menaut (100), lalu dilepas (150). B menaut setelah melihat pelepasan itu (based_on 150).
    let released = lock("dev:mi9", "muse:A", 100, 0, 150, true);
    let relinked = lock("dev:mi9", "chatgpt:B", 300, 150, 300, false);
    let stale_a = lock("dev:mi9", "muse:A", 100, 0, 100, false);
    // Perangkat yang belum tahu pelepasan (masih A aktif) menerima tautan B → B menang.
    let mut base = KantorSyncPart { machine_locks: vec![stale_a.clone()], ..Default::default() };
    merge_into(&mut base, KantorSyncPart { machine_locks: vec![relinked.clone()], ..Default::default() }, MergeMode::Import, NOW);
    assert_eq!(owner_key(&base.machine_locks[0].owner), "chatgpt:B");
    // Pelepasan lebih baru mengalahkan salinan aktif lama dari pemilik yang sama.
    let mut base2 = KantorSyncPart { machine_locks: vec![stale_a], ..Default::default() };
    merge_into(&mut base2, KantorSyncPart { machine_locks: vec![released.clone()], ..Default::default() }, MergeMode::Import, NOW);
    assert!(base2.machine_locks[0].released);
    // Tautan baru setelah pelepasan mengalahkan rekaman pelepasan.
    merge_into(&mut base2, KantorSyncPart { machine_locks: vec![relinked], ..Default::default() }, MergeMode::Local, NOW);
    assert!(!base2.machine_locks[0].released);
    assert_eq!(owner_key(&base2.machine_locks[0].owner), "chatgpt:B");
    // Salinan pelepasan lama datang lagi: tidak membatalkan tautan B.
    merge_into(&mut base2, KantorSyncPart { machine_locks: vec![released], ..Default::default() }, MergeMode::Import, NOW);
    assert!(!base2.machine_locks[0].released);
  }

  #[test]
  fn lock_two_relinks_after_same_release_first_wins_and_sanitize() {
    let b = lock("cloud:e2b", "chatgpt:B", 300, 150, 300, false);
    let c = lock("cloud:e2b", "claude:C", 310, 150, 310, false);
    assert!(!lock_incoming_wins(&b, &c));
    assert!(lock_incoming_wins(&c, &b));
    let bad = KantorSyncPart {
      machine_locks: vec![lock("", "muse:A", 1, 0, 1, false), lock("x", "", 1, 0, 1, false)],
      ..Default::default()
    };
    let s = sanitize(bad, NOW);
    assert_eq!(s.machine_locks.len(), 1);
    assert!(s.machine_locks[0].released, "lock without owner is treated as released");
    let old: KantorSyncPart = serde_json::from_str("{\"library\":[]}").unwrap();
    assert!(old.machine_locks.is_empty());
  }

  fn lease(machine: &str, holder: &str, acquired: u64, hb: u64, upd: u64, released: bool) -> KantorMachineLock {
    KantorMachineLock {
      machine_ref: machine.into(),
      owner: Some(serde_json::json!({ "providerId": "lease:agent", "uuid": holder })),
      owner_label: holder.into(),
      linked_at: acquired,
      updated_at: upd,
      released,
      lease: true,
      device: "dev-b".into(),
      heartbeat_at: hb,
      ttl_ms: 600_000,
      ..Default::default()
    }
  }

  #[test]
  fn lease_expired_loses_to_live() {
    let old = lease("m", "a", NOW - 2_000_000, NOW - 2_000_000, NOW - 2_000_000, false);
    let live = lease("m", "b", NOW - 1_000, NOW - 1_000, NOW - 1_000, false);
    let mut base = KantorSyncPart { machine_locks: vec![old.clone()], ..Default::default() };
    merge_into(&mut base, KantorSyncPart { machine_locks: vec![live.clone()], ..Default::default() }, MergeMode::Import, NOW);
    assert_eq!(base.machine_locks[0].owner_label, "b");
    // Arah sebaliknya: kunci hidup tidak diganti rekaman kedaluwarsa.
    merge_into(&mut base, KantorSyncPart { machine_locks: vec![old], ..Default::default() }, MergeMode::Import, NOW);
    assert_eq!(base.machine_locks[0].owner_label, "b");
  }

  #[test]
  fn lease_two_live_earlier_wins_and_force_release_same_lease() {
    let a = lease("m", "a", NOW - 5_000, NOW - 100, NOW - 100, false);
    let b = lease("m", "b", NOW - 4_000, NOW - 50, NOW - 50, false);
    assert!(!lease_incoming_wins(&a, &b, NOW));
    assert!(lease_incoming_wins(&b, &a, NOW));
    let mut forced = a.clone();
    forced.released = true;
    forced.updated_at = NOW - 10;
    assert!(lease_incoming_wins(&a, &forced, NOW), "Lepaskan paksa dari perangkat lain berlaku");
    assert!(!lease_incoming_wins(&b, &forced, NOW), "tanda lepas kunci lain tidak membatalkan kunci b");
    // Heartbeat lebih baru untuk kunci yang sama menggantikan salinan lama.
    let mut a2 = a.clone();
    a2.heartbeat_at = NOW - 1;
    a2.updated_at = NOW - 1;
    assert!(lease_incoming_wins(&a, &a2, NOW));
  }

  #[test]
  fn legacy_permanent_link_never_live_against_lease() {
    let legacy = lock("m", "muse:A", 100, 0, 100, false);
    let mut l = lease("m", "b", NOW - 1_000, NOW - 1_000, NOW - 1_000, false);
    l.machine_ref = format!("{LEASE_REF_PREFIX}m");
    assert!(!lease_live(&legacy, NOW));
    let mut base = KantorSyncPart { machine_locks: vec![legacy.clone()], ..Default::default() };
    merge_into(&mut base, KantorSyncPart { machine_locks: vec![l], ..Default::default() }, MergeMode::Import, NOW);
    assert_eq!(base.machine_locks.len(), 2, "favorit lama dan kunci sementara hidup berdampingan");
    assert!(!base.machine_locks[0].lease && base.machine_locks[1].lease);
    let raw = serde_json::to_string(&legacy).unwrap();
    assert!(!raw.contains("\"lease\""), "rekaman lama tetap berbentuk lama saat diserialisasi");
  }
}
