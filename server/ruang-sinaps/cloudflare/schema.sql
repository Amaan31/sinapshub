-- Cermin baca Kantor di Cloudflare D1 (akun Cloudflare TERPISAH). Sumber kebenaran tetap Supabase.
-- Jalankan di Dashboard Cloudflare › Storage & Databases › D1 › (database) › Console, tempel semua, Execute.
-- Aman dijalankan ulang. Semua query Worker memakai indeks di bawah (cek: tests/schema.test.mjs, EXPLAIN QUERY PLAN).
-- Tidak ada OFFSET di mana pun; semua halaman pakai keyset.

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  -- Gelombang I: topik (ruang = topik). Database D1 yang sudah terpasang sebelum Gelombang I perlu
  -- sekali: ALTER TABLE rooms ADD COLUMN icon TEXT; ... (lihat README). Instalasi baru cukup file ini.
  icon TEXT,
  topic_order INTEGER,
  closed_at TEXT,
  pinned_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS rooms_updated_idx ON rooms (updated_at, id);

CREATE TABLE IF NOT EXISTS room_members (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  member_key TEXT NOT NULL,
  owner_user TEXT NOT NULL,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  platform TEXT,
  role TEXT NOT NULL,
  joined_at TEXT,
  last_seen_at TEXT,
  last_read_id INTEGER,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS room_members_room_key_uq ON room_members (room_id, member_key);
CREATE INDEX IF NOT EXISTS room_members_owner_idx ON room_members (owner_user, room_id);
CREATE INDEX IF NOT EXISTS room_members_room_upd_idx ON room_members (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS room_members_updated_idx ON room_members (updated_at, id);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  author_key TEXT NOT NULL,
  author_user TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to INTEGER,
  mentions TEXT,
  client_id TEXT,
  created_at TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_room_id_idx ON messages (room_id, id);
CREATE INDEX IF NOT EXISTS messages_updated_idx ON messages (updated_at, id);

CREATE TABLE IF NOT EXISTS reactions (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL,
  member_key TEXT NOT NULL,
  emoji TEXT NOT NULL,
  room_id TEXT NOT NULL,
  owner_user TEXT NOT NULL,
  created_at TEXT NOT NULL,
  removed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS reactions_uq ON reactions (message_id, member_key, emoji);
CREATE INDEX IF NOT EXISTS reactions_room_upd_idx ON reactions (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS reactions_updated_idx ON reactions (updated_at, id);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL,
  assignee_key TEXT,
  created_by_key TEXT,
  owner_user TEXT NOT NULL,
  reply TEXT,
  error TEXT,
  client_id TEXT,
  due_at TEXT,
  sent_at TEXT,
  done_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_room_upd_idx ON tasks (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS tasks_updated_idx ON tasks (updated_at, id);

CREATE TABLE IF NOT EXISTS content_items (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  task_id INTEGER,
  title TEXT NOT NULL,
  body TEXT,
  tags TEXT,
  stage TEXT NOT NULL,
  note TEXT,
  owner_user TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS content_room_upd_idx ON content_items (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS content_updated_idx ON content_items (updated_at, id);

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  task_id INTEGER,
  kind TEXT,
  title TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL,
  requested_by_key TEXT,
  owner_user TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_room_upd_idx ON approvals (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS approvals_updated_idx ON approvals (updated_at, id);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  task_id INTEGER,
  content_id INTEGER,
  title TEXT NOT NULL,
  media_url TEXT,
  status TEXT NOT NULL,
  note TEXT,
  owner_user TEXT NOT NULL,
  reviewer TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_room_upd_idx ON reviews (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS reviews_updated_idx ON reviews (updated_at, id);

CREATE TABLE IF NOT EXISTS library_items (
  id INTEGER PRIMARY KEY,
  room_id TEXT,  -- NULL = Pustaka pribadi pemilik
  title TEXT NOT NULL,
  kind TEXT,
  body TEXT,
  url TEXT,
  tags TEXT,
  version INTEGER,
  client_id TEXT,
  owner_user TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS library_room_upd_idx ON library_items (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS library_updated_idx ON library_items (updated_at, id);
CREATE INDEX IF NOT EXISTS library_personal_idx ON library_items (owner_user, updated_at, id) WHERE room_id IS NULL;

CREATE TABLE IF NOT EXISTS summaries (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  up_to_message INTEGER,
  text TEXT,
  written_by_key TEXT,
  version INTEGER,
  owner_user TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS summaries_room_uq ON summaries (room_id);
CREATE INDEX IF NOT EXISTS summaries_room_upd_idx ON summaries (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS summaries_updated_idx ON summaries (updated_at, id);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL,
  message_id INTEGER,
  text TEXT NOT NULL,
  created_by_key TEXT,
  owner_user TEXT NOT NULL,
  sent_to_ingatan_at TEXT,
  client_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS decisions_room_upd_idx ON decisions (room_id, updated_at, id);
CREATE INDEX IF NOT EXISTS decisions_updated_idx ON decisions (updated_at, id);

-- Token perangkat (yang disimpan hanya SHA-256-nya). Dicabut = revoked_at diisi.
CREATE TABLE IF NOT EXISTS devices (
  token_hash TEXT PRIMARY KEY,
  owner_user TEXT NOT NULL,
  label TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'app',  -- app | backup
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS devices_owner_idx ON devices (owner_user);

-- Penghitung pemakaian harian (UTC). Satu baris per hari; ditulis paling sering sekali per menit per isolate.
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Watermark rekonsiliasi per tabel ("<updated_at>|<id>") + catatan cron terakhir.
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Pelapor kapasitas mesin (Gelombang F): skrip kecil di VM Muse mengirim angka CPU/RAM/disk.
-- Token pelapor dibuat APP; server hanya menerima & menyimpan SHA-256-nya. Token ini hanya bisa
-- menulis laporan mesinnya sendiri (tidak bisa baca apa pun). Dicabut = revoked_at diisi.
CREATE TABLE IF NOT EXISTS machine_reporters (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  owner_user TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS machine_reporters_owner_idx ON machine_reporters (owner_user, id);

-- Hanya laporan TERAKHIR per pelapor (satu baris, ditimpa) supaya tulisan D1 tetap kecil:
-- tiap 5 menit = 288 tulis/hari per mesin. Hanya angka kapasitas; tidak ada isi file/chat/proses.
CREATE TABLE IF NOT EXISTS machine_reports (
  reporter_id TEXT PRIMARY KEY,
  owner_user TEXT NOT NULL,
  reported_at TEXT NOT NULL,   -- jam menurut VM
  received_at TEXT NOT NULL,   -- jam server (dipakai app untuk "terakhir update")
  cpu_count INTEGER,           -- inti yang terlihat proses (affinity)
  cpu_quota REAL,              -- kuota cgroup dalam inti (NULL = tanpa batas / tidak terbaca)
  load1 REAL,
  load5 REAL,
  load15 REAL,
  mem_total_kb INTEGER,
  mem_used_kb INTEGER,
  mem_avail_kb INTEGER,
  disk_total_kb INTEGER,
  disk_used_kb INTEGER,
  disk_avail_kb INTEGER
);

-- Agen relay ADB (Gelombang O): proses kecil di mesin tujuan (mis. Mi 9 SE) yang menyambung
-- WebSocket ke Durable Object RelayRoom dan menjembatani frame ke ADB lokal. Token agen dibuat
-- app/admin lewat POST /v1/relay/agents, dikembalikan SEKALI, yang disimpan hanya SHA-256-nya.
-- Satu token aktif per (owner_user, machine_id): membuat token baru mencabut yang lama.
-- Dicabut = revoked_at diisi (POST /v1/relay/agents/revoke).
CREATE TABLE IF NOT EXISTS relay_agents (
  token_hash TEXT PRIMARY KEY,
  owner_user TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS relay_agents_owner_machine_idx ON relay_agents (owner_user, machine_id, revoked_at);
