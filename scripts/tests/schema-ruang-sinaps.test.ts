// Regresi bug 15 Des 2026: kirim pesan ruang server gagal HTTP 400
// record "new" has no field "message_id". Sebab: check_same_room() membaca
// new.reply_to/new.message_id langsung padahal trigger dipasang di 5 tabel yang
// kolomnya beda-beda. Semua rujukan wajib lewat jsonb to_jsonb(new).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const schema = readFileSync(new URL("../../server/ruang-sinaps/supabase/schema.sql", import.meta.url), "utf8");
const fix = readFileSync(new URL("../../server/ruang-sinaps/supabase/perbaikan-check-same-room.sql", import.meta.url), "utf8");

function fnBody(sql: string): string {
  const m = sql.match(/create or replace function public\.check_same_room\(\)[\s\S]*?end \$\$;/);
  assert.ok(m, "fungsi check_same_room ada");
  return m[0];
}

test("check_same_room: semua rujukan lewat jsonb, tanpa new.<kolom> langsung", () => {
  for (const sql of [schema, fix]) {
    const body = fnBody(sql);
    assert.match(body, /to_jsonb\(new\)/);
    for (const col of ["reply_to", "task_id", "content_id", "message_id", "room_id"]) {
      assert.ok(body.includes(`(j->>'${col}')`), `rujukan ${col} lewat jsonb`);
      assert.equal(new RegExp(`new\\.${col}\\b`).test(body), false, `tidak ada new.${col} langsung`);
    }
  }
  assert.equal(fnBody(schema), fnBody(fix), "file perbaikan identik dengan schema.sql");
});

test("trigger lain aman: tabel touch punya updated_at, fungsi satu-tabel kolomnya ada", () => {
  const tables = new Map<string, Set<string>>();
  for (const m of schema.matchAll(/create table if not exists public\.(\w+) \(([\s\S]*?)\n\);/g)) {
    tables.set(m[1], new Set([...m[2].matchAll(/^ {2}(\w+)\s/gm)].map((x) => x[1])));
  }
  for (const t of ["rooms", "room_members", "messages", "reactions", "tasks", "content_items", "approvals", "reviews", "library_items", "summaries", "decisions"]) {
    assert.ok(tables.get(t)?.has("updated_at"), `${t} punya updated_at untuk touch_updated_at`);
  }
  // check_room_pin hanya di rooms; pinned_message_id ditambah lewat ALTER.
  assert.match(schema, /alter table public\.rooms add column if not exists pinned_message_id/);
  assert.match(schema, /create trigger rooms_pin_same_room before insert or update on public\.rooms/);
  assert.match(schema, /create trigger tasks_code before insert on public\.tasks/);
  assert.ok(tables.get("tasks")?.has("code") && tables.get("tasks")?.has("room_id"));
  assert.match(schema, /create trigger approvals_decision before update on public\.approvals/);
  for (const col of ["status", "decided_by", "decided_at"]) assert.ok(tables.get("approvals")?.has(col));
});
