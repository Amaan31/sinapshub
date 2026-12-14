-- Perbaikan bug kirim pesan Ruang Sinaps (15 Des 2026): HTTP 400 record "new" has no field "message_id".
--
-- Sebab: public.check_same_room() membaca new.reply_to / new.message_id langsung, padahal
-- trigger-nya dipasang di 5 tabel (messages, content_items, approvals, reviews, decisions)
-- yang tidak semuanya punya kolom itu. PL/pgSQL mengevaluasi akses field record saat runtime,
-- jadi insert/update di tabel tanpa kolom tersebut gagal — termasuk kirim pesan ke messages
-- (tidak punya message_id).
--
-- Cara pakai: Supabase Dashboard > SQL Editor > New query > tempel seluruh file ini > Run.
-- Aman dijalankan ulang (CREATE OR REPLACE saja; tidak mengubah data/tabel/trigger/policy).
-- Sesudah Run, kirim pesan uji dari app: harus terkirim tanpa HTTP 400.
-- Isi fungsi ini identik dengan yang ada di schema.sql.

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
