//! Sinaps Hub (Gelombang G): kunci sementara mesin kerja.
//!
//! Aturan Amaan (11 Des 2026): mesin tertaut ke app dan boleh dipakai semua AI/akun, tapi dua
//! pemakai tidak boleh memakai mesin yang sama bersamaan. Saat satu pemakai mulai tugas, mesin
//! dikunci "Sedang dipakai oleh X"; pemakai lain antre atau memilih mesin lain. Kunci lepas saat
//! tugas selesai, saat heartbeat berhenti melewati batas waktu, atau lewat "Lepaskan paksa".
//!
//! Registry ini otoritatif untuk perangkat ini. Rekaman ikut bundel sinkron terenkripsi
//! (`machineLocks` di sinaps_kantor_sync) sebagai cermin; kunci dari perangkat lain dihormati
//! sampai `heartbeat_at + ttl_ms`, karena heartbeat-nya tidak ikut tersinkron secara langsung.
//! Antrean hanya lokal per perangkat.
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const DEFAULT_TTL_MS: u64 = 10 * 60_000;
/// Minimal 2 menit: heartbeat tiap ≤30 detik, jadi selalu ada beberapa kali kesempatan memperbarui.
pub const MIN_TTL_MS: u64 = 2 * 60_000;
pub const MAX_TTL_MS: u64 = 120 * 60_000;
/// Entri antrean yang tidak diperbarui selama ini dianggap pergi.
pub const QUEUE_STALE_MS: u64 = 3 * 60_000;
const MAX_RECORDS: usize = 1_000;
const MAX_QUEUE: usize = 20;
const MAX_TEXT: usize = 200;
const FILE_NAME: &str = "sinaps-machine-leases.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseHolder {
  /// "agent" | "terminal" | "account" | "control" (layar Kendalikan, Gelombang L)
  pub kind: String,
  pub id: String,
  pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "status")]
pub enum AcquireResult {
  Granted { lease_id: String },
  Busy { holder_label: String, task: String, since: u64, queued_position: Option<usize> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LeaseRecord {
  pub machine_ref: String,
  #[serde(default)]
  pub machine_label: String,
  #[serde(default)]
  pub holder: Option<LeaseHolder>,
  #[serde(default)]
  pub task: String,
  /// Rahasia kecil milik pemegang lokal; tidak ikut diekspor ke sinkron.
  #[serde(default)]
  pub lease_id: String,
  /// Perangkat asal kunci (acak per instalasi).
  #[serde(default)]
  pub device: String,
  #[serde(default)]
  pub acquired_at: u64,
  #[serde(default)]
  pub heartbeat_at: u64,
  #[serde(default)]
  pub ttl_ms: u64,
  #[serde(default)]
  pub updated_at: u64,
  /// `updated_at` pelepasan terakhir yang dilihat saat mengambil kunci (aturan gabung sinkron).
  #[serde(default)]
  pub based_on: u64,
  #[serde(default)]
  pub released: bool,
}

impl LeaseRecord {
  pub fn is_live(&self, now_ms: u64) -> bool {
    !self.released && self.holder.is_some() && self.ttl_ms > 0 && self.heartbeat_at.saturating_add(self.ttl_ms) >= now_ms
  }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueEntry {
  pub holder: LeaseHolder,
  pub task: String,
  pub since: u64,
  pub seen_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseView {
  pub machine_ref: String,
  pub machine_label: String,
  pub holder: Option<LeaseHolder>,
  pub task: String,
  pub acquired_at: u64,
  pub heartbeat_at: u64,
  pub expires_at: u64,
  pub remote: bool,
  pub queue: Vec<QueueEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseBook {
  #[serde(default)]
  pub device: String,
  #[serde(default = "default_ttl")]
  pub ttl_ms: u64,
  #[serde(default)]
  pub records: Vec<LeaseRecord>,
  #[serde(default)]
  pub queues: HashMap<String, Vec<QueueEntry>>,
}

fn default_ttl() -> u64 {
  DEFAULT_TTL_MS
}

fn clip(s: &str, max: usize) -> String {
  s.chars().take(max).collect()
}

fn random_hex(bytes: usize) -> String {
  let mut raw = vec![0u8; bytes];
  rand::rngs::OsRng.fill_bytes(&mut raw);
  raw.iter().map(|b| format!("{b:02x}")).collect()
}

fn clean_holder(h: LeaseHolder) -> LeaseHolder {
  LeaseHolder { kind: clip(&h.kind, 20), id: clip(&h.id, MAX_TEXT), label: clip(&h.label, MAX_TEXT) }
}

impl Default for LeaseBook {
  fn default() -> Self {
    Self { device: random_hex(8), ttl_ms: DEFAULT_TTL_MS, records: Vec::new(), queues: HashMap::new() }
  }
}

impl LeaseBook {
  fn idx(&self, machine_ref: &str) -> Option<usize> {
    self.records.iter().position(|r| r.machine_ref == machine_ref)
  }

  fn prune_queue(&mut self, machine_ref: &str, now_ms: u64) {
    if let Some(q) = self.queues.get_mut(machine_ref) {
      q.retain(|e| e.seen_at.saturating_add(QUEUE_STALE_MS) >= now_ms);
      if q.is_empty() {
        self.queues.remove(machine_ref);
      }
    }
  }

  fn enqueue(&mut self, machine_ref: &str, holder: &LeaseHolder, task: &str, now_ms: u64) -> usize {
    let q = self.queues.entry(machine_ref.to_string()).or_default();
    if let Some(e) = q.iter_mut().find(|e| e.holder.id == holder.id) {
      e.seen_at = now_ms;
      e.task = clip(task, MAX_TEXT);
    } else if q.len() < MAX_QUEUE {
      q.push(QueueEntry { holder: holder.clone(), task: clip(task, MAX_TEXT), since: now_ms, seen_at: now_ms });
    }
    q.iter().position(|e| e.holder.id == holder.id).map(|p| p + 1).unwrap_or(q.len() + 1)
  }

  fn dequeue(&mut self, machine_ref: &str, holder_id: &str) {
    if let Some(q) = self.queues.get_mut(machine_ref) {
      q.retain(|e| e.holder.id != holder_id);
      if q.is_empty() {
        self.queues.remove(machine_ref);
      }
    }
  }

  pub fn acquire(&mut self, machine_ref: &str, machine_label: &str, holder: LeaseHolder, task: &str, wait: bool, now_ms: u64) -> AcquireResult {
    let holder = clean_holder(holder);
    let machine_ref = clip(machine_ref.trim(), MAX_TEXT);
    self.prune_queue(&machine_ref, now_ms);
    if let Some(i) = self.idx(&machine_ref) {
      let r = &mut self.records[i];
      if r.is_live(now_ms) {
        let same = r.holder.as_ref().map(|h| h.id == holder.id).unwrap_or(false) && r.device == self.device;
        if same {
          r.heartbeat_at = now_ms;
          if !task.trim().is_empty() {
            r.task = clip(task, MAX_TEXT);
          }
          r.updated_at = now_ms.max(r.updated_at + 1);
          return AcquireResult::Granted { lease_id: r.lease_id.clone() };
        }
        let (label, cur_task, since) = (r.holder.as_ref().map(|h| h.label.clone()).unwrap_or_default(), r.task.clone(), r.acquired_at);
        let pos = if wait { Some(self.enqueue(&machine_ref, &holder, task, now_ms)) } else { None };
        return AcquireResult::Busy { holder_label: label, task: cur_task, since, queued_position: pos };
      }
    }
    // Mesin bebas. Kalau ada antrean, giliran pertama milik kepala antrean.
    if let Some(head) = self.queues.get(&machine_ref).and_then(|q| q.first()).cloned() {
      if head.holder.id != holder.id {
        let pos = if wait { Some(self.enqueue(&machine_ref, &holder, task, now_ms)) } else { None };
        return AcquireResult::Busy { holder_label: head.holder.label, task: head.task, since: head.since, queued_position: pos };
      }
    }
    self.dequeue(&machine_ref, &holder.id);
    let lease_id = random_hex(16);
    let prev_updated = self.idx(&machine_ref).map(|i| self.records[i].updated_at).unwrap_or(0);
    let rec = LeaseRecord {
      machine_ref: machine_ref.clone(),
      machine_label: clip(machine_label, MAX_TEXT),
      holder: Some(holder),
      task: clip(task, MAX_TEXT),
      lease_id: lease_id.clone(),
      device: self.device.clone(),
      acquired_at: now_ms,
      heartbeat_at: now_ms,
      ttl_ms: self.ttl_ms,
      updated_at: now_ms.max(prev_updated + 1),
      based_on: prev_updated,
      released: false,
    };
    match self.idx(&machine_ref) {
      Some(i) => self.records[i] = rec,
      None => {
        if self.records.len() >= MAX_RECORDS {
          // Buang tanda lepas tertua dulu.
          if let Some(old) = self.records.iter().enumerate().filter(|(_, r)| r.released).min_by_key(|(_, r)| r.updated_at).map(|(i, _)| i) {
            self.records.remove(old);
          }
        }
        self.records.push(rec);
      }
    }
    AcquireResult::Granted { lease_id }
  }

  fn find_mine(&mut self, machine_ref: &str, lease_id: &str, now_ms: u64) -> Option<&mut LeaseRecord> {
    if lease_id.is_empty() {
      return None;
    }
    let device = self.device.clone();
    self.records.iter_mut().find(|r| r.machine_ref == machine_ref && r.lease_id == lease_id && r.device == device && r.is_live(now_ms))
  }

  pub fn heartbeat(&mut self, machine_ref: &str, lease_id: &str, now_ms: u64) -> bool {
    match self.find_mine(machine_ref, lease_id, now_ms) {
      Some(r) => {
        r.heartbeat_at = now_ms;
        r.updated_at = now_ms.max(r.updated_at + 1);
        true
      }
      None => false,
    }
  }

  pub fn is_valid(&mut self, machine_ref: &str, lease_id: &str, now_ms: u64) -> bool {
    self.find_mine(machine_ref, lease_id, now_ms).is_some()
  }

  pub fn release(&mut self, machine_ref: &str, lease_id: &str, now_ms: u64) -> bool {
    match self.find_mine(machine_ref, lease_id, now_ms) {
      Some(r) => {
        r.released = true;
        r.lease_id.clear();
        r.updated_at = now_ms.max(r.updated_at + 1);
        true
      }
      None => false,
    }
  }

  /// Lepas paksa, termasuk kunci dari perangkat lain (tanda lepas ikut sinkron).
  pub fn force_release(&mut self, machine_ref: &str, now_ms: u64) -> Option<String> {
    let i = self.idx(machine_ref)?;
    let r = &mut self.records[i];
    if !r.is_live(now_ms) {
      return None;
    }
    let label = r.holder.as_ref().map(|h| h.label.clone()).unwrap_or_default();
    r.released = true;
    r.lease_id.clear();
    r.updated_at = now_ms.max(r.updated_at + 1);
    Some(label)
  }

  pub fn set_ttl(&mut self, ttl_ms: u64) {
    self.ttl_ms = ttl_ms.clamp(MIN_TTL_MS, MAX_TTL_MS);
  }

  pub fn leave_queue(&mut self, machine_ref: &str, holder_id: &str) {
    self.dequeue(machine_ref, holder_id);
  }

  pub fn views(&mut self, now_ms: u64) -> Vec<LeaseView> {
    let refs: Vec<String> = self.queues.keys().cloned().collect();
    for r in refs {
      self.prune_queue(&r, now_ms);
    }
    let mut out: Vec<LeaseView> = Vec::new();
    for r in &self.records {
      let live = r.is_live(now_ms);
      let queue = self.queues.get(&r.machine_ref).cloned().unwrap_or_default();
      if !live && queue.is_empty() {
        continue;
      }
      out.push(LeaseView {
        machine_ref: r.machine_ref.clone(),
        machine_label: r.machine_label.clone(),
        holder: if live { r.holder.clone() } else { None },
        task: if live { r.task.clone() } else { String::new() },
        acquired_at: if live { r.acquired_at } else { 0 },
        heartbeat_at: if live { r.heartbeat_at } else { 0 },
        expires_at: if live { r.heartbeat_at.saturating_add(r.ttl_ms) } else { 0 },
        remote: live && r.device != self.device,
        queue,
      });
    }
    for (mref, q) in &self.queues {
      if !out.iter().any(|v| &v.machine_ref == mref) {
        out.push(LeaseView {
          machine_ref: mref.clone(),
          machine_label: String::new(),
          holder: None,
          task: String::new(),
          acquired_at: 0,
          heartbeat_at: 0,
          expires_at: 0,
          remote: false,
          queue: q.clone(),
        });
      }
    }
    out
  }

  /// Rekaman untuk bundel sinkron. `lease_id` dikosongkan.
  pub fn export(&self) -> Vec<LeaseRecord> {
    self
      .records
      .iter()
      .map(|r| LeaseRecord { lease_id: String::new(), ..r.clone() })
      .collect()
  }

  /// Terapkan rekaman hasil gabung sinkron. Kunci lokal yang masih hidup tidak pernah diganti oleh
  /// rekaman dari perangkat lain kecuali rekaman itu tanda lepas yang lebih baru (Lepaskan paksa
  /// dari perangkat lain). Mengembalikan label kunci lokal yang dilepas oleh perangkat lain.
  pub fn apply_remote(&mut self, incoming: Vec<LeaseRecord>, now_ms: u64) -> Vec<String> {
    let mut lost = Vec::new();
    for mut inc in incoming.into_iter().take(MAX_RECORDS) {
      inc.machine_ref = clip(inc.machine_ref.trim(), MAX_TEXT);
      if inc.machine_ref.is_empty() {
        continue;
      }
      inc.lease_id.clear();
      inc.machine_label = clip(&inc.machine_label, MAX_TEXT);
      inc.task = clip(&inc.task, MAX_TEXT);
      inc.holder = inc.holder.map(clean_holder);
      inc.ttl_ms = if inc.ttl_ms == 0 { 0 } else { inc.ttl_ms.clamp(MIN_TTL_MS, MAX_TTL_MS) };
      let skew = now_ms.saturating_add(5 * 60_000);
      inc.heartbeat_at = inc.heartbeat_at.min(skew);
      inc.updated_at = inc.updated_at.min(skew);
      if inc.device == self.device {
        // Gema dari rekaman kita sendiri lewat perangkat lain: hanya tanda lepas yang lebih baru berlaku.
        if let Some(i) = self.idx(&inc.machine_ref) {
          let cur = &mut self.records[i];
          if inc.released && !cur.released && inc.updated_at > cur.updated_at && inc.acquired_at == cur.acquired_at {
            if let Some(h) = &cur.holder {
              lost.push(h.label.clone());
            }
            cur.released = true;
            cur.lease_id.clear();
            cur.updated_at = inc.updated_at;
          }
        }
        continue;
      }
      match self.idx(&inc.machine_ref) {
        None => {
          if self.records.len() < MAX_RECORDS {
            self.records.push(inc);
          }
        }
        Some(i) => {
          let cur = &self.records[i];
          let cur_live = cur.is_live(now_ms);
          let inc_live = inc.is_live(now_ms);
          let replace = if cur_live && cur.device == self.device {
            // Bentrok antar perangkat: yang lebih dulu mengambil kunci menang. Pemegang lokal yang
            // kalah diberi tahu dan lease_id-nya hangus (heartbeat agen/terminal berikutnya gagal).
            let earlier = inc_live
              && (inc.acquired_at < cur.acquired_at || (inc.acquired_at == cur.acquired_at && inc.device < cur.device));
            if earlier {
              if let Some(h) = &cur.holder {
                lost.push(h.label.clone());
              }
            }
            earlier
          } else if cur_live && inc_live {
            // Dua kunci hidup dari perangkat lain: yang lebih dulu diambil menang.
            inc.acquired_at < cur.acquired_at
          } else if inc_live {
            true
          } else {
            inc.updated_at > cur.updated_at && !cur_live
          };
          if replace {
            self.records[i] = inc;
          }
        }
      }
    }
    lost
  }
}

// ---------------- Registry global ----------------

static BOOK: Mutex<Option<LeaseBook>> = Mutex::new(None);
static PATH: OnceLock<PathBuf> = OnceLock::new();
static NOTIFY: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

pub fn init(data_dir: &Path) {
  let path = data_dir.join(FILE_NAME);
  let book = std::fs::read_to_string(&path)
    .ok()
    .and_then(|s| serde_json::from_str::<LeaseBook>(&s).ok())
    .map(|mut b| {
      if b.device.len() < 8 {
        b.device = random_hex(8);
      }
      b.ttl_ms = b.ttl_ms.clamp(MIN_TTL_MS, MAX_TTL_MS);
      b
    })
    .unwrap_or_default();
  let _ = PATH.set(path);
  if let Ok(mut g) = BOOK.lock() {
    *g = Some(book);
  }
}

/// lib.rs memasang pemancar event `sinaps-leases-changed`.
pub fn set_notifier(f: Box<dyn Fn() + Send + Sync>) {
  let _ = NOTIFY.set(f);
}

pub fn now_ms() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

fn save(book: &LeaseBook) {
  let Some(path) = PATH.get() else { return };
  if let Ok(raw) = serde_json::to_vec(book) {
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, raw).is_ok() {
      let _ = std::fs::rename(&tmp, path);
    }
  }
}

fn with_book<T>(mutating: bool, f: impl FnOnce(&mut LeaseBook) -> T) -> T {
  let (out, changed) = {
    let mut g = BOOK.lock().unwrap_or_else(|p| p.into_inner());
    let book = g.get_or_insert_with(LeaseBook::default);
    let before = if mutating { serde_json::to_string(&book.records).ok().zip(serde_json::to_string(&book.queues).ok()) } else { None };
    let out = f(book);
    let changed = mutating
      && before != serde_json::to_string(&book.records).ok().zip(serde_json::to_string(&book.queues).ok());
    if changed {
      save(book);
    }
    (out, changed)
  };
  if changed {
    if let Some(n) = NOTIFY.get() {
      n();
    }
  }
  out
}

pub fn acquire(machine_ref: &str, machine_label: &str, holder: LeaseHolder, task: &str, wait: bool, now_ms: u64) -> AcquireResult {
  with_book(true, |b| b.acquire(machine_ref, machine_label, holder, task, wait, now_ms))
}

pub fn heartbeat(machine_ref: &str, lease_id: &str, now_ms: u64) -> bool {
  // Heartbeat tidak memancarkan event (terlalu sering); tetap disimpan agar selamat dari restart.
  let mut g = BOOK.lock().unwrap_or_else(|p| p.into_inner());
  let book = g.get_or_insert_with(LeaseBook::default);
  let ok = book.heartbeat(machine_ref, lease_id, now_ms);
  if ok {
    save(book);
  }
  ok
}

pub fn release(machine_ref: &str, lease_id: &str, now_ms: u64) -> bool {
  with_book(true, |b| b.release(machine_ref, lease_id, now_ms))
}

pub fn force_release(machine_ref: &str, now_ms: u64) -> Option<String> {
  with_book(true, |b| b.force_release(machine_ref, now_ms))
}

pub fn is_valid(machine_ref: &str, lease_id: &str, now_ms: u64) -> bool {
  with_book(false, |b| b.is_valid(machine_ref, lease_id, now_ms))
}

pub fn leave_queue(machine_ref: &str, holder_id: &str) {
  with_book(true, |b| b.leave_queue(machine_ref, holder_id))
}

pub fn set_ttl(ttl_ms: u64) -> u64 {
  with_book(true, |b| {
    b.set_ttl(ttl_ms);
    b.ttl_ms
  })
}

pub fn ttl() -> u64 {
  with_book(false, |b| b.ttl_ms)
}

pub fn views(now_ms: u64) -> Vec<LeaseView> {
  with_book(false, |b| b.views(now_ms))
}

pub fn export() -> Vec<LeaseRecord> {
  with_book(false, |b| b.export())
}

pub fn apply_remote(incoming: Vec<LeaseRecord>, now_ms: u64) -> Vec<String> {
  with_book(true, |b| b.apply_remote(incoming, now_ms))
}

#[cfg(test)]
mod tests {
  use super::*;

  fn h(id: &str) -> LeaseHolder {
    LeaseHolder { kind: "agent".into(), id: id.into(), label: format!("L-{id}") }
  }
  fn book() -> LeaseBook {
    LeaseBook { device: "dev-a".into(), ..LeaseBook::default() }
  }
  fn lease(r: &AcquireResult) -> String {
    match r {
      AcquireResult::Granted { lease_id } => lease_id.clone(),
      other => panic!("expected granted, got {other:?}"),
    }
  }

  #[test]
  fn exclusive_and_reentrant() {
    let mut b = book();
    let a = lease(&b.acquire("dev:mi9", "Mi 9 SE", h("x"), "build", false, 1_000));
    let again = lease(&b.acquire("dev:mi9", "Mi 9 SE", h("x"), "build 2", false, 2_000));
    assert_eq!(a, again);
    match b.acquire("dev:mi9", "Mi 9 SE", h("y"), "lain", false, 3_000) {
      AcquireResult::Busy { holder_label, task, queued_position, .. } => {
        assert_eq!(holder_label, "L-x");
        assert_eq!(task, "build 2");
        assert_eq!(queued_position, None);
      }
      r => panic!("{r:?}"),
    }
  }

  #[test]
  fn release_then_other_gets_it() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 1_000));
    assert!(b.release("m", &a, 2_000));
    assert!(!b.release("m", &a, 2_001), "double release is a no-op");
    lease(&b.acquire("m", "M", h("y"), "t", false, 3_000));
  }

  #[test]
  fn expires_without_heartbeat() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 0));
    assert!(b.heartbeat("m", &a, DEFAULT_TTL_MS - 1));
    // Masih hidup karena heartbeat barusan.
    assert!(matches!(b.acquire("m", "M", h("y"), "t", false, DEFAULT_TTL_MS + 10), AcquireResult::Busy { .. }));
    let late = 2 * DEFAULT_TTL_MS + 10;
    assert!(!b.heartbeat("m", &a, late), "expired lease cannot be revived");
    lease(&b.acquire("m", "M", h("y"), "t", false, late));
  }

  #[test]
  fn queue_order_and_head_gets_turn() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 1_000));
    match b.acquire("m", "M", h("y"), "ty", true, 1_100) {
      AcquireResult::Busy { queued_position, .. } => assert_eq!(queued_position, Some(1)),
      r => panic!("{r:?}"),
    }
    match b.acquire("m", "M", h("z"), "tz", true, 1_200) {
      AcquireResult::Busy { queued_position, .. } => assert_eq!(queued_position, Some(2)),
      r => panic!("{r:?}"),
    }
    assert!(b.release("m", &a, 1_300));
    // z bukan kepala antrean: belum boleh.
    match b.acquire("m", "M", h("z"), "tz", true, 1_400) {
      AcquireResult::Busy { holder_label, queued_position, .. } => {
        assert_eq!(holder_label, "L-y");
        assert_eq!(queued_position, Some(2));
      }
      r => panic!("{r:?}"),
    }
    // Pemakai tanpa antre juga tidak menyalip.
    assert!(matches!(b.acquire("m", "M", h("w"), "", false, 1_450), AcquireResult::Busy { .. }));
    lease(&b.acquire("m", "M", h("y"), "ty", true, 1_500));
    let v = b.views(1_600);
    assert_eq!(v[0].queue.len(), 1);
    assert_eq!(v[0].queue[0].holder.id, "z");
  }

  #[test]
  fn stale_queue_entry_drops_out() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 0));
    let _ = b.acquire("m", "M", h("y"), "t", true, 10);
    b.release("m", &a, 20);
    let later = 10 + QUEUE_STALE_MS + 1;
    lease(&b.acquire("m", "M", h("z"), "t", false, later));
  }

  #[test]
  fn force_release_invalidates_holder() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("agent"), "t", false, 0));
    assert_eq!(b.force_release("m", 5).as_deref(), Some("L-agent"));
    assert!(!b.heartbeat("m", &a, 6));
    assert!(!b.is_valid("m", &a, 6));
    assert_eq!(b.force_release("m", 7), None);
    lease(&b.acquire("m", "M", h("terminal"), "t", false, 8));
  }

  #[test]
  fn wrong_lease_id_rejected() {
    let mut b = book();
    let _ = lease(&b.acquire("m", "M", h("x"), "t", false, 0));
    assert!(!b.heartbeat("m", "bogus", 1));
    assert!(!b.release("m", "", 1));
  }

  #[test]
  fn export_hides_lease_id() {
    let mut b = book();
    let _ = lease(&b.acquire("m", "M", h("x"), "t", false, 0));
    assert!(b.export().iter().all(|r| r.lease_id.is_empty()));
  }

  fn remote(machine: &str, id: &str, acquired: u64, hb: u64, released: bool, upd: u64) -> LeaseRecord {
    LeaseRecord {
      machine_ref: machine.into(),
      machine_label: "M".into(),
      holder: Some(h(id)),
      task: "remote".into(),
      lease_id: "should-be-cleared".into(),
      device: "dev-b".into(),
      acquired_at: acquired,
      heartbeat_at: hb,
      ttl_ms: DEFAULT_TTL_MS,
      updated_at: upd,
      based_on: 0,
      released,
    }
  }

  #[test]
  fn remote_live_lease_blocks_until_expiry() {
    let mut b = book();
    b.apply_remote(vec![remote("m", "r", 100, 100, false, 100)], 200);
    assert!(b.records[0].lease_id.is_empty());
    match b.acquire("m", "M", h("x"), "t", false, 300) {
      AcquireResult::Busy { holder_label, .. } => assert_eq!(holder_label, "L-r"),
      r => panic!("{r:?}"),
    }
    assert!(b.views(300)[0].remote);
    lease(&b.acquire("m", "M", h("x"), "t", false, 100 + DEFAULT_TTL_MS + 1));
  }

  #[test]
  fn local_live_lease_wins_over_remote() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 500));
    b.apply_remote(vec![remote("m", "r", 600, 600, false, 600)], 700);
    assert!(b.heartbeat("m", &a, 800));
    assert_eq!(b.records[0].holder.as_ref().unwrap().id, "x");
  }

  #[test]
  fn earlier_remote_lease_beats_local_and_local_is_told() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 500));
    let lost = b.apply_remote(vec![remote("m", "r", 100, 600, false, 600)], 700);
    assert_eq!(lost.len(), 1);
    assert!(!b.heartbeat("m", &a, 800), "lease_id lokal hangus setelah kalah bentrok");
    assert!(!b.is_valid("m", &a, 800));
    assert_eq!(b.records[0].holder.as_ref().unwrap().id, "r");
  }

  #[test]
  fn two_remote_leases_earlier_wins() {
    let mut b = book();
    b.apply_remote(vec![remote("m", "late", 300, 300, false, 300)], 400);
    b.apply_remote(vec![remote("m", "early", 200, 350, false, 350)], 400);
    assert_eq!(b.records[0].holder.as_ref().unwrap().id, "early");
    b.apply_remote(vec![remote("m", "late", 300, 380, false, 380)], 400);
    assert_eq!(b.records[0].holder.as_ref().unwrap().id, "early");
  }

  #[test]
  fn force_release_from_other_device_reaches_local_holder() {
    let mut b = book();
    let a = lease(&b.acquire("m", "M", h("x"), "t", false, 500));
    let mut echo = b.export()[0].clone();
    echo.released = true;
    echo.updated_at = 900;
    let lost = b.apply_remote(vec![echo], 950);
    assert_eq!(lost, vec!["L-x".to_string()]);
    assert!(!b.is_valid("m", &a, 960));
  }

  #[test]
  fn legacy_permanent_link_is_not_a_lease() {
    let mut b = book();
    let mut legacy = remote("m", "old", 100, 100, false, 100);
    legacy.ttl_ms = 0;
    b.apply_remote(vec![legacy], 200);
    lease(&b.acquire("m", "M", h("x"), "t", false, 300));
  }

  #[test]
  fn ttl_is_clamped() {
    let mut b = book();
    b.set_ttl(1);
    assert_eq!(b.ttl_ms, MIN_TTL_MS);
    b.set_ttl(u64::MAX);
    assert_eq!(b.ttl_ms, MAX_TTL_MS);
  }

  #[test]
  fn acquire_result_json_is_camel_case() {
    let g = serde_json::to_value(AcquireResult::Granted { lease_id: "x".into() }).unwrap();
    assert_eq!(g["status"], "granted");
    assert_eq!(g["leaseId"], "x");
    let b = serde_json::to_value(AcquireResult::Busy { holder_label: "a".into(), task: String::new(), since: 1, queued_position: Some(2) }).unwrap();
    assert_eq!(b["holderLabel"], "a");
    assert_eq!(b["queuedPosition"], 2);
  }
}
