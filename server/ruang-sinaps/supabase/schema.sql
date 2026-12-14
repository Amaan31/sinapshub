-- Sinaps Hub · Kantor (Ruang Sinaps + Kantor Agent) — skema Supabase (server UTAMA, realtime).
--
-- Cara pakai: Supabase Dashboard › SQL Editor › New query › tempel seluruh file › Run.
-- Aman dijalankan ulang (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS).
--
-- Prinsip:
--  * Semua tabel RLS aktif. Role `anon` (publishable/anon key) TIDAK punya akses tabel apa pun;
--    satu-satunya yang boleh dipanggil anon adalah rpc kantor_ping() (untuk ping harian anti-pause).
--  * Pengguna masuk lewat Supabase Auth (email OTP atau anonymous sign-in) → role `authenticated`.
--    Satu pengguna (auth.uid()) bisa mengendalikan banyak "anggota" (akun AI di HP/laptop-nya),
--    dicatat di room_members.owner_user. Anggota hanya bisa membaca/menulis ruang tempat ia terdaftar.
--  * Tidak ada penghapusan otomatis. Tidak ada policy DELETE untuk siapa pun; "hapus pesan" = isi deleted_at.
--  * Kunci urut pesan = id bigint identity (naik terus) → keyset pagination: WHERE room_id=? AND id>? ORDER BY id LIMIT n.
--    JANGAN pakai OFFSET (pelajaran 9 Des 2026: OFFSET + query tanpa indeks = jutaan baris terbaca).
--  * Nama tabel/kolom dipakai juga oleh cermin D1 (server/ruang-sinaps/cloudflare/schema.sql) dan
--    pemetaan bundel sinkron (SKEMA-KANTOR-SYNC.md).

-- Tanpa ekstensi: gen_random_uuid() dan sha256() sudah bawaan Postgres 13+/11+.

-- ---------------------------------------------------------------- rooms
create table if not exists public.rooms (
  id               uuid primary key default gen_random_uuid(),
  slug             text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
  name             text not null check (char_length(name) between 1 and 80),
  kind             text not null default 'division' check (kind in ('division', 'group', 'dm')),
  created_by       uuid not null default auth.uid() references auth.users (id),
  join_code_hash   text,                       -- sha256 hex kode undangan; null = tidak bisa gabung lewat kode
  task_counter     integer not null default 0, -- dipakai trigger kode T-001 per ruang
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  archived_at      timestamptz
);
create unique index if not exists rooms_creator_slug_uq on public.rooms (created_by, slug);
create index if not exists rooms_updated_idx on public.rooms (updated_at, id);

-- ---------------------------------------------------------------- members (+ presence)
create table if not exists public.room_members (
  room_id       uuid not null references public.rooms (id),
  member_key    text not null check (char_length(member_key) between 1 and 160), -- AccountKey app, mis. "muse:<uuid>"
  owner_user    uuid not null default auth.uid() references auth.users (id),
  display_name  text not null check (char_length(display_name) between 1 and 80),
  kind          text not null default 'agent' check (kind in ('human', 'agent')),
  platform      text not null default '' check (char_length(platform) <= 32),
  role          text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at     timestamptz not null default now(),
  last_seen_at  timestamptz,                   -- "terakhir dilihat"; online realtime pakai Presence (tanpa tabel)
  last_read_id  bigint not null default 0,     -- pesan terakhir yang dibaca (untuk badge belum dibaca)
  id            bigint generated always as identity unique, -- kunci keyset untuk cermin/rekonsiliasi
  updated_at    timestamptz not null default now(),
  primary key (room_id, member_key)
);
create index if not exists room_members_owner_idx on public.room_members (owner_user, room_id);
create index if not exists room_members_updated_idx on public.room_members (updated_at, id);

-- ---------------------------------------------------------------- messages
create table if not exists public.messages (
  id           bigint generated always as identity primary key,
  room_id      uuid not null references public.rooms (id),
  author_key   text not null,
  author_user  uuid not null default auth.uid() references auth.users (id),
  body         text not null check (char_length(body) between 1 and 8000),
  reply_to     bigint references public.messages (id),
  mentions     text[] not null default '{}' check (cardinality(mentions) <= 50),
  client_id    text check (client_id is null or char_length(client_id) <= 64), -- idempoten: kirim ulang tidak dobel
  created_at   timestamptz not null default now(),
  edited_at    timestamptz,
  deleted_at   timestamptz,
  updated_at   timestamptz not null default now(),
  search       tsvector generated always as (to_tsvector('simple', coalesce(body, ''))) stored
);
create index if not exists messages_room_id_idx on public.messages (room_id, id);          -- keyset utama
create index if not exists messages_room_created_idx on public.messages (room_id, created_at);
create index if not exists messages_updated_idx on public.messages (updated_at, id);
create unique index if not exists messages_client_uq on public.messages (room_id, client_id) where client_id is not null;
create index if not exists messages_reply_idx on public.messages (reply_to) where reply_to is not null;
create index if not exists messages_mentions_gin on public.messages using gin (mentions);
create index if not exists messages_search_gin on public.messages using gin (search);

-- ---------------------------------------------------------------- topik (Gelombang I, aditif)
-- Tampilan grup bertopik: ruang = topik. Kolom baru aman ditambahkan ke database lama (IF NOT EXISTS).
alter table public.rooms add column if not exists icon text not null default '' check (char_length(icon) <= 8);
alter table public.rooms add column if not exists topic_order integer not null default 0 check (topic_order between 0 and 1000); -- >0 = disematkan, urut naik
alter table public.rooms add column if not exists closed_at timestamptz;          -- diisi = topik ditutup (hanya baca, kecuali owner/admin)
alter table public.rooms add column if not exists pinned_message_id bigint references public.messages (id);

-- ---------------------------------------------------------------- reactions
create table if not exists public.reactions (
  message_id  bigint not null references public.messages (id),
  member_key  text not null,
  emoji       text not null check (char_length(emoji) between 1 and 16),
  room_id     uuid not null references public.rooms (id),
  owner_user  uuid not null default auth.uid() references auth.users (id),
  created_at  timestamptz not null default now(),
  removed_at  timestamptz,                    -- reaksi dicabut = diisi, bukan dihapus (cermin tetap sinkron)
  id          bigint generated always as identity unique,
  updated_at  timestamptz not null default now(),
  primary key (message_id, member_key, emoji)
);
create index if not exists reactions_room_idx on public.reactions (room_id, created_at);
create index if not exists reactions_updated_idx on public.reactions (updated_at, id);

-- ---------------------------------------------------------------- tasks (kode T-001 per ruang)
create table if not exists public.tasks (
  id              bigint generated always as identity primary key,
  room_id         uuid not null references public.rooms (id),
  code            text not null default '',
  title           text not null check (char_length(title) between 1 and 200),
  detail          text not null default '' check (char_length(detail) <= 8000),
  status          text not null default 'queued' check (status in ('todo', 'queued', 'doing', 'review', 'done', 'blocked')), -- gabungan status app + server
  assignee_key    text,
  created_by_key  text,
  owner_user      uuid not null default auth.uid() references auth.users (id),
  reply           text check (reply is null or char_length(reply) <= 16000),
  error           text check (error is null or char_length(error) <= 2000),
  client_id       text check (client_id is null or char_length(client_id) <= 64), -- id lokal app (t-…), upsert idempoten
  due_at          timestamptz,
  sent_at         timestamptz,
  done_at         timestamptz,
  deleted_at      timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists tasks_room_code_uq on public.tasks (room_id, code);
create unique index if not exists tasks_client_uq on public.tasks (owner_user, client_id) where client_id is not null;
create index if not exists tasks_room_updated_idx on public.tasks (room_id, updated_at, id);
create index if not exists tasks_updated_idx on public.tasks (updated_at, id);

-- ---------------------------------------------------------------- content (alur ide → posting)
create table if not exists public.content_items (
  id          bigint generated always as identity primary key,
  room_id     uuid not null references public.rooms (id),
  task_id     bigint references public.tasks (id),
  title       text not null check (char_length(title) between 1 and 200),
  body        text not null default '' check (char_length(body) <= 20000),
  tags        text not null default '' check (char_length(tags) <= 400),
  stage       text not null default 'idea' check (stage in ('idea', 'script', 'review', 'ready', 'posted')),
  note        text,
  owner_user  uuid not null default auth.uid() references auth.users (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists content_room_updated_idx on public.content_items (room_id, updated_at, id);
create index if not exists content_updated_idx on public.content_items (updated_at, id);

-- ---------------------------------------------------------------- approvals (Kotak Persetujuan)
create table if not exists public.approvals (
  id                bigint generated always as identity primary key,
  room_id           uuid not null references public.rooms (id),
  task_id           bigint references public.tasks (id),
  kind              text not null default 'general' check (char_length(kind) <= 32),
  title             text not null check (char_length(title) between 1 and 200),
  payload           jsonb not null default '{}'::jsonb check (pg_column_size(payload) <= 65536),
  status            text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  requested_by_key  text,
  owner_user        uuid not null default auth.uid() references auth.users (id),
  decided_by        uuid references auth.users (id),
  decided_at        timestamptz,
  note              text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists approvals_room_status_idx on public.approvals (room_id, status, id);
create index if not exists approvals_room_updated_idx on public.approvals (room_id, updated_at, id);
create index if not exists approvals_updated_idx on public.approvals (updated_at, id);

-- ---------------------------------------------------------------- reviews (Ruang Review)
create table if not exists public.reviews (
  id          bigint generated always as identity primary key,
  room_id     uuid not null references public.rooms (id),
  task_id     bigint references public.tasks (id),
  content_id  bigint references public.content_items (id),
  title       text not null check (char_length(title) between 1 and 200),
  media_url   text check (media_url is null or media_url ~ '^https://'),
  status      text not null default 'waiting' check (status in ('waiting', 'approved', 'revise')),
  note        text,
  owner_user  uuid not null default auth.uid() references auth.users (id),
  reviewer    uuid references auth.users (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists reviews_room_updated_idx on public.reviews (room_id, updated_at, id);
create index if not exists reviews_updated_idx on public.reviews (updated_at, id);

-- ---------------------------------------------------------------- library (Pustaka)
create table if not exists public.library_items (
  id          bigint generated always as identity primary key,
  room_id     uuid references public.rooms (id), -- NULL = Pustaka pribadi pemilik (tidak per ruang)
  title       text not null check (char_length(title) between 1 and 200),
  kind        text not null default 'note' check (kind in ('note', 'skill', 'link', 'file')),
  body        text not null default '' check (char_length(body) <= 50000),
  url         text check (url is null or url ~ '^https://'),
  tags        text[] not null default '{}',
  version     integer not null default 1,
  client_id   text check (client_id is null or char_length(client_id) <= 64), -- id lokal app (lib-…)
  owner_user  uuid not null default auth.uid() references auth.users (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz
);
create unique index if not exists library_client_uq on public.library_items (owner_user, client_id) where client_id is not null;
create index if not exists library_room_updated_idx on public.library_items (room_id, updated_at, id);
create index if not exists library_personal_idx on public.library_items (owner_user, updated_at, id) where room_id is null;
create index if not exists library_updated_idx on public.library_items (updated_at, id);
create index if not exists library_tags_gin on public.library_items using gin (tags);

-- ---------------------------------------------------------------- summaries (ringkasan berjalan, 1 baris per ruang)
create table if not exists public.summaries (
  room_id         uuid primary key references public.rooms (id),
  up_to_message   bigint not null default 0,
  text            text not null default '' check (char_length(text) <= 20000),
  written_by_key  text,
  version         integer not null default 1,
  owner_user      uuid not null default auth.uid() references auth.users (id),
  id              bigint generated always as identity unique,
  updated_at      timestamptz not null default now()
);
create index if not exists summaries_updated_idx on public.summaries (updated_at, id);

-- ---------------------------------------------------------------- decisions (keputusan penting → Ingatan)
create table if not exists public.decisions (
  id                 bigint generated always as identity primary key,
  room_id            uuid not null references public.rooms (id),
  message_id         bigint references public.messages (id),
  text               text not null check (char_length(text) between 1 and 4000),
  created_by_key     text,
  owner_user         uuid not null default auth.uid() references auth.users (id),
  sent_to_ingatan_at timestamptz,
  client_id          text check (client_id is null or char_length(client_id) <= 64), -- id lokal app (d-…)
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  deleted_at         timestamptz
);
create unique index if not exists decisions_client_uq on public.decisions (owner_user, client_id) where client_id is not null;
create index if not exists decisions_room_idx on public.decisions (room_id, id);
create index if not exists decisions_updated_idx on public.decisions (updated_at, id);

-- ---------------------------------------------------------------- usage_counters (perkiraan pemakaian dari app)
create table if not exists public.usage_counters (
  day         date not null default (now() at time zone 'utc')::date,
  metric      text not null check (metric ~ '^[a-z_]{1,40}$'),
  owner_user  uuid not null default auth.uid() references auth.users (id),
  amount      bigint not null default 0 check (amount >= 0),
  primary key (day, metric, owner_user)
);

-- ---------------------------------------------------------------- helpers
create or replace function public.is_room_member(p_room uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
  select exists (select 1 from public.room_members m where m.room_id = p_room and m.owner_user = auth.uid());
$$;

create or replace function public.owns_member(p_room uuid, p_key text)
returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.room_members m
    where m.room_id = p_room and m.member_key = p_key and m.owner_user = auth.uid()
  );
$$;

create or replace function public.is_room_admin(p_room uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.room_members m
    where m.room_id = p_room and m.owner_user = auth.uid() and m.role in ('owner', 'admin')
  );
$$;

create or replace function public.is_room_owner(p_room uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.room_members m
    where m.room_id = p_room and m.owner_user = auth.uid() and m.role = 'owner'
  );
$$;

-- Rujukan antar-baris (balas pesan, tugas, konten, pesan keputusan) wajib dari ruang yang sama.
-- SEMUA rujukan kolom dibaca lewat jsonb (to_jsonb(new)), BUKAN new.<kolom> langsung:
-- trigger ini dipasang di 5 tabel (messages, content_items, approvals, reviews, decisions)
-- yang kolomnya beda-beda. PL/pgSQL mengevaluasi akses field record saat runtime, jadi
-- new.reply_to / new.message_id meledak ("record \"new\" has no field ...") di tabel yang
-- tidak punya kolom itu — walau cabangnya dijaga tg_table_name. jsonb: kunci yang tidak
-- ada = null, aman di semua tabel.
create or replace function public.check_same_room()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare j jsonb := to_jsonb(new);
begin
  if (j->>'reply_to') is not null then
    if not exists (select 1 from public.messages x where x.id = (j->>'reply_to')::bigint and x.room_id = (j->>'room_id')::uuid) then
      raise exception 'reply_to must be in the same room';
    end if;
  end if;
  if (j->>'task_id') is not null then
    if not exists (select 1 from public.tasks x where x.id = (j->>'task_id')::bigint and x.room_id = (j->>'room_id')::uuid) then
      raise exception 'task_id must be in the same room';
    end if;
  end if;
  if (j->>'content_id') is not null then
    if not exists (select 1 from public.content_items x where x.id = (j->>'content_id')::bigint and x.room_id = (j->>'room_id')::uuid) then
      raise exception 'content_id must be in the same room';
    end if;
  end if;
  if (j->>'message_id') is not null then
    if not exists (select 1 from public.messages x where x.id = (j->>'message_id')::bigint and x.room_id = (j->>'room_id')::uuid) then
      raise exception 'message_id must be in the same room';
    end if;
  end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['messages', 'content_items', 'approvals', 'reviews', 'decisions'] loop
    execute format('drop trigger if exists %I_same_room on public.%I', t, t);
    execute format('create trigger %I_same_room before insert or update on public.%I for each row execute function public.check_same_room()', t, t);
  end loop;
end $$;

-- Pesan tersemat wajib dari topik yang sama.
create or replace function public.check_room_pin()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if new.pinned_message_id is not null
     and not exists (select 1 from public.messages x where x.id = new.pinned_message_id and x.room_id = new.id) then
    raise exception 'pinned_message_id must be in the same room';
  end if;
  return new;
end $$;
drop trigger if exists rooms_pin_same_room on public.rooms;
create trigger rooms_pin_same_room before insert or update on public.rooms for each row execute function public.check_room_pin();

-- Topik ditutup: hanya owner/admin yang masih boleh menulis.
create or replace function public.room_accepts_messages(p_room uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
  select exists (select 1 from public.rooms r where r.id = p_room and r.archived_at is null and r.closed_at is null)
      or public.is_room_admin(p_room);
$$;

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- Kode tugas T-001, T-002 … per ruang (nomor dari rooms.task_counter, terkunci per baris ruang).
create or replace function public.assign_task_code()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare n integer;
begin
  update public.rooms set task_counter = task_counter + 1 where id = new.room_id returning task_counter into n;
  if n is null then raise exception 'room not found'; end if;
  new.code := 'T-' || lpad(n::text, 3, '0');
  return new;
end $$;

drop trigger if exists tasks_code on public.tasks;
create trigger tasks_code before insert on public.tasks for each row execute function public.assign_task_code();

-- Pembuat ruang otomatis jadi anggota "owner" (member_key diambil dari nama pengguna Auth; app bisa menambah akun AI-nya).
create or replace function public.room_creator_joins()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  insert into public.room_members (room_id, member_key, owner_user, display_name, kind, role)
  values (new.id, 'user:' || new.created_by::text, new.created_by, 'Pemilik', 'human', 'owner')
  on conflict do nothing;
  return new;
end $$;

drop trigger if exists rooms_creator on public.rooms;
create trigger rooms_creator after insert on public.rooms for each row execute function public.room_creator_joins();

do $$
declare t text;
begin
  foreach t in array array['rooms', 'room_members', 'messages', 'reactions', 'tasks', 'content_items', 'approvals', 'reviews', 'library_items', 'summaries', 'decisions'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function public.touch_updated_at()', t, t);
  end loop;
end $$;

-- Gabung ruang dengan kode undangan (kode dibagikan pemilik lewat jalur pribadi; yang disimpan hanya hash-nya).
create or replace function public.join_room(p_room uuid, p_code text, p_member_key text, p_display_name text, p_platform text default '')
returns boolean
language plpgsql security definer set search_path = pg_catalog, public
as $$
declare h text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select join_code_hash into h from public.rooms where id = p_room and archived_at is null;
  if h is null then return false; end if;
  if encode(sha256(convert_to(coalesce(p_code, ''), 'UTF8')), 'hex') <> h then return false; end if;
  insert into public.room_members (room_id, member_key, owner_user, display_name, kind, platform, role)
  values (p_room, p_member_key, auth.uid(), p_display_name, 'agent', coalesce(p_platform, ''), 'member')
  on conflict (room_id, member_key) do nothing;
  return public.owns_member(p_room, p_member_key);
end $$;

-- Ganti peran anggota: hanya owner ruang. Kolom role tidak bisa diubah langsung lewat API.
create or replace function public.set_member_role(p_room uuid, p_member_key text, p_role text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if not public.is_room_owner(p_room) then return false; end if;
  if p_role not in ('admin', 'member') then return false; end if;
  update public.room_members set role = p_role
   where room_id = p_room and member_key = p_member_key and role <> 'owner';
  return found;
end $$;

-- Keputusan persetujuan selalu dicatat atas nama pengguna yang benar-benar menekan tombol.
create or replace function public.stamp_approval_decision()
returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status then
    if new.status = 'pending' then
      new.decided_by := null; new.decided_at := null;
    else
      new.decided_by := auth.uid(); new.decided_at := now();
    end if;
  end if;
  return new;
end $$;

drop trigger if exists approvals_decision on public.approvals;
create trigger approvals_decision before update on public.approvals for each row execute function public.stamp_approval_decision();

-- "Terakhir dilihat" dengan rem tulis: hanya menulis kalau nilai lama > 60 detik (hemat tulis & egress).
create or replace function public.touch_presence(p_room uuid, p_member_key text, p_last_read bigint default null)
returns void
language sql security definer set search_path = pg_catalog, public
as $$
  update public.room_members
     set last_seen_at = now(),
         last_read_id = greatest(last_read_id, coalesce(p_last_read, 0))
   where room_id = p_room and member_key = p_member_key and owner_user = auth.uid()
     and (last_seen_at is null or last_seen_at < now() - interval '60 seconds'
          or coalesce(p_last_read, 0) > last_read_id);
$$;

-- Tambah penghitung pemakaian (perkiraan dari app). Satu baris per hari/metrik/pengguna.
create or replace function public.bump_usage(p_metric text, p_amount bigint)
returns void
language sql security definer set search_path = pg_catalog, public
as $$
  insert into public.usage_counters (day, metric, owner_user, amount)
  values ((now() at time zone 'utc')::date, p_metric, auth.uid(), greatest(p_amount, 0))
  on conflict (day, metric, owner_user) do update set amount = public.usage_counters.amount + excluded.amount;
$$;

-- Angka pemakaian server (tanpa isi data): ukuran DB vs batas Free 500 MB.
create or replace function public.kantor_usage()
returns jsonb
language sql stable security definer set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'db_limit_bytes', 500 * 1024 * 1024,
    'at', now()
  );
$$;

-- Ping harian anti-pause. Ringan: tidak membaca data pengguna.
create or replace function public.kantor_ping()
returns jsonb
language sql stable security definer set search_path = pg_catalog, public
as $$
  select jsonb_build_object('ok', true, 'service', 'sinaps-kantor', 'schema', 1, 'at', now());
$$;

-- Cari pesan di ruang sendiri (full-text 'simple', keyset dari id terbaru ke lama).
create or replace function public.search_messages(p_room uuid, p_query text, p_before bigint default null, p_limit integer default 30)
returns setof public.messages
language sql stable security invoker set search_path = public
as $$
  select * from public.messages
   where room_id = p_room
     and deleted_at is null
     and search @@ websearch_to_tsquery('simple', p_query)
     and (p_before is null or id < p_before)
   order by id desc
   limit least(greatest(coalesce(p_limit, 30), 1), 100);
$$;

-- ---------------------------------------------------------------- privileges
revoke all on all tables in schema public from anon;
revoke all on all functions in schema public from anon, public;
revoke delete, truncate on all tables in schema public from authenticated;

revoke update on all tables in schema public from authenticated;
grant select, insert on public.rooms, public.room_members, public.messages, public.reactions, public.tasks,
  public.content_items, public.approvals, public.reviews, public.library_items, public.summaries,
  public.decisions to authenticated;
grant select on public.usage_counters to authenticated;
-- UPDATE hanya kolom yang memang boleh diubah (id, room_id, owner_user, role, author_* tidak bisa diubah lewat API).
grant update (name, archived_at, join_code_hash, icon, topic_order, closed_at, pinned_message_id) on public.rooms to authenticated;
grant update (display_name, platform, last_seen_at, last_read_id) on public.room_members to authenticated;
grant update (body, edited_at, deleted_at) on public.messages to authenticated;
grant update (removed_at) on public.reactions to authenticated;
grant update (title, detail, status, assignee_key, reply, error, due_at, sent_at, done_at, deleted_at) on public.tasks to authenticated;
grant update (task_id, title, body, tags, stage, note) on public.content_items to authenticated;
grant update (status, note) on public.approvals to authenticated;
grant update (title, media_url, status, note, reviewer) on public.reviews to authenticated;
grant update (title, kind, body, url, tags, version, deleted_at) on public.library_items to authenticated;
grant update (up_to_message, text, written_by_key, version) on public.summaries to authenticated;
grant update (sent_to_ingatan_at, deleted_at) on public.decisions to authenticated;

revoke all on function public.search_messages(uuid, text, bigint, integer) from public, anon;
grant execute on function public.is_room_member(uuid), public.owns_member(uuid, text), public.is_room_admin(uuid), public.is_room_owner(uuid),
  public.join_room(uuid, text, text, text, text), public.set_member_role(uuid, text, text), public.touch_presence(uuid, text, bigint),
  public.bump_usage(text, bigint), public.kantor_usage(), public.search_messages(uuid, text, bigint, integer),
  public.room_accepts_messages(uuid)
  to authenticated;
grant execute on function public.kantor_ping() to anon, authenticated;

-- ---------------------------------------------------------------- RLS
alter table public.rooms          enable row level security;
alter table public.room_members   enable row level security;
alter table public.messages       enable row level security;
alter table public.reactions      enable row level security;
alter table public.tasks          enable row level security;
alter table public.content_items  enable row level security;
alter table public.approvals      enable row level security;
alter table public.reviews        enable row level security;
alter table public.library_items  enable row level security;
alter table public.summaries      enable row level security;
alter table public.decisions      enable row level security;
alter table public.usage_counters enable row level security;

drop policy if exists rooms_select on public.rooms;
create policy rooms_select on public.rooms for select to authenticated using (created_by = auth.uid() or public.is_room_member(id));
drop policy if exists rooms_insert on public.rooms;
create policy rooms_insert on public.rooms for insert to authenticated with check (created_by = auth.uid());
drop policy if exists rooms_update on public.rooms;
create policy rooms_update on public.rooms for update to authenticated
  using (public.is_room_owner(id)) with check (public.is_room_owner(id));

drop policy if exists members_select on public.room_members;
create policy members_select on public.room_members for select to authenticated using (public.is_room_member(room_id));
-- Menambah akun AI milik sendiri ke ruang yang sudah diikuti; admin boleh menambah anggota orang lain.
-- Baris baru selalu peran 'member'; naik jadi admin hanya lewat set_member_role() oleh owner.
drop policy if exists members_insert on public.room_members;
create policy members_insert on public.room_members for insert to authenticated
  with check (
    role = 'member'
    and ((owner_user = auth.uid() and public.is_room_member(room_id)) or public.is_room_admin(room_id))
  );
drop policy if exists members_update on public.room_members;
create policy members_update on public.room_members for update to authenticated
  using (owner_user = auth.uid() or public.is_room_admin(room_id))
  with check (owner_user = auth.uid() or public.is_room_admin(room_id));

drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages for select to authenticated using (public.is_room_member(room_id));
drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated
  with check (author_user = auth.uid() and public.owns_member(room_id, author_key) and public.room_accepts_messages(room_id));
drop policy if exists messages_update on public.messages;
create policy messages_update on public.messages for update to authenticated
  using (author_user = auth.uid()) with check (author_user = auth.uid());

drop policy if exists reactions_select on public.reactions;
create policy reactions_select on public.reactions for select to authenticated using (public.is_room_member(room_id));
drop policy if exists reactions_insert on public.reactions;
create policy reactions_insert on public.reactions for insert to authenticated
  with check (
    owner_user = auth.uid() and public.owns_member(room_id, member_key)
    and exists (select 1 from public.messages m where m.id = message_id and m.room_id = reactions.room_id)
  );
drop policy if exists reactions_delete on public.reactions;
drop policy if exists reactions_update on public.reactions;
create policy reactions_update on public.reactions for update to authenticated
  using (owner_user = auth.uid()) with check (owner_user = auth.uid());

do $$
declare t text;
begin
  foreach t in array array['tasks', 'content_items', 'approvals', 'reviews', 'decisions'] loop
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format('create policy %I_select on public.%I for select to authenticated using (public.is_room_member(room_id))', t, t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format('create policy %I_insert on public.%I for insert to authenticated with check (owner_user = auth.uid() and public.is_room_member(room_id))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format('create policy %I_update on public.%I for update to authenticated using (public.is_room_member(room_id)) with check (public.is_room_member(room_id))', t, t);
  end loop;
end $$;

-- Pustaka: baris ruang mengikuti keanggotaan; baris tanpa ruang hanya milik pemiliknya.
drop policy if exists library_items_select on public.library_items;
create policy library_items_select on public.library_items for select to authenticated
  using ((room_id is null and owner_user = auth.uid()) or (room_id is not null and public.is_room_member(room_id)));
drop policy if exists library_items_insert on public.library_items;
create policy library_items_insert on public.library_items for insert to authenticated
  with check (owner_user = auth.uid() and (room_id is null or public.is_room_member(room_id)));
drop policy if exists library_items_update on public.library_items;
create policy library_items_update on public.library_items for update to authenticated
  using ((room_id is null and owner_user = auth.uid()) or (room_id is not null and public.is_room_member(room_id)))
  with check ((room_id is null and owner_user = auth.uid()) or (room_id is not null and public.is_room_member(room_id)));

drop policy if exists summaries_select on public.summaries;
create policy summaries_select on public.summaries for select to authenticated using (public.is_room_member(room_id));
drop policy if exists summaries_insert on public.summaries;
create policy summaries_insert on public.summaries for insert to authenticated
  with check (owner_user = auth.uid() and public.is_room_member(room_id));
drop policy if exists summaries_update on public.summaries;
create policy summaries_update on public.summaries for update to authenticated
  using (public.is_room_member(room_id)) with check (public.is_room_member(room_id));

drop policy if exists usage_select on public.usage_counters;
create policy usage_select on public.usage_counters for select to authenticated using (owner_user = auth.uid());

-- ---------------------------------------------------------------- realtime
-- Hanya tabel yang perlu "langsung muncul". Presence (online/mengetik) lewat channel Presence, bukan tabel.
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'publication supabase_realtime tidak ada (bukan proyek Supabase?): realtime dilewati';
    return;
  end if;
  foreach t in array array['messages', 'reactions', 'tasks', 'approvals', 'reviews'] loop
    if not exists (
      select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
