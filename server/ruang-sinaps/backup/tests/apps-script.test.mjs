// Uji logika Code.gs dengan tiruan layanan Apps Script (bukan bukti jalan di akun Google sungguhan).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";

const code = readFileSync(new URL("../apps-script/Code.gs", import.meta.url), "utf8");

function harness({ rowsPerTable = 3, failCreate = false, status = 200 } = {}) {
  const props = new Map([["MIRROR_URL", "https://m.akun.workers.dev"], ["BACKUP_TOKEN", "tok-backup-uji-1234567890"]]);
  const files = [];
  const calls = [];
  const logs = [];
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => props.get(k) ?? null,
      setProperty: (k, v) => props.set(k, v),
      setProperties: (o) => { for (const [k, v] of Object.entries(o)) props.set(k, v); },
      deleteProperty: (k) => props.delete(k),
    }) },
    UrlFetchApp: { fetch: (url, opt) => {
      calls.push({ url, auth: opt.headers.authorization, payload: opt.payload });
      if (url.endsWith("/v1/admin/tokens")) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ token: `tok-${JSON.parse(opt.payload).scope}` }) };
      }
      const u = new URL(url);
      const since = u.searchParams.get("since");
      const start = since ? Number(since.split("|")[1]) : 0;
      const rows = [];
      for (let i = start + 1; i <= Math.min(rowsPerTable, start + 2); i += 1) rows.push({ id: i, updated_at: "2026-12-11T00:00:00.000000Z" });
      const next = start + 2 < rowsPerTable ? `2026-12-11T00:00:00.000000Z|${start + 2}` : null;
      return { getResponseCode: () => status, getContentText: () => JSON.stringify({ rows, next }) };
    } },
    Utilities: {
      formatDate: () => "2026-12-11",
      newBlob: (text) => ({ text }),
      gzip: (blob, name) => ({ name, bytes: gzipSync(blob.text) }),
    },
    DriveApp: {
      getFoldersByName: () => ({ hasNext: () => false }),
      createFolder: () => ({ createFile: (b) => { if (failCreate) throw new Error("drive penuh"); files.push(b); } }),
    },
    ScriptApp: {},
    Logger: { log: (m) => logs.push(m) },
    Date,
    JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${code}\nthis.backupDaily = backupDaily;\nthis.issueTokens = issueTokens;`, sandbox);
  return { sandbox, props, files, calls, logs };
}

test("backup menulis semua halaman keyset ke satu file gzip dan menyimpan watermark", () => {
  const h = harness({ rowsPerTable: 5 });
  h.sandbox.backupDaily();
  assert.equal(h.files.length, 1);
  const data = JSON.parse(gunzipSync(h.files[0].bytes).toString());
  assert.equal(data.tables.messages.length, 5);
  assert.ok(h.calls.every((c) => c.auth === "Bearer tok-backup-uji-1234567890" && !/offset/i.test(c.url)));
  if (data.kind === "incremental") assert.equal(h.props.get("wm:messages"), "2026-12-11T00:00:00.000000Z|4");
});

test("kalau Drive gagal, watermark tidak maju (data tidak terlewat)", () => {
  const h = harness({ failCreate: true });
  assert.throws(() => h.sandbox.backupDaily(), /drive penuh/);
  assert.equal(h.props.get("wm:messages"), undefined);
});

test("rem 429 di Worker dicatat sebagai belum selesai, bukan dianggap sukses", () => {
  const h = harness({ status: 429 });
  h.sandbox.backupDaily();
  const data = JSON.parse(gunzipSync(h.files[0].bytes).toString());
  assert.ok(data.unfinished.length === 11);
});

test("issueTokens menyimpan token backup, menampilkan token app sekali, lalu menghapus ADMIN_TOKEN", () => {
  const h = harness();
  h.props.set("ADMIN_TOKEN", "admin-uji-yang-panjang-0123456789abcdef");
  h.props.set("APP_OWNER_UID", "11111111-1111-4111-8111-111111111111");
  h.sandbox.issueTokens();
  assert.equal(h.props.get("BACKUP_TOKEN"), "tok-backup");
  assert.equal(h.props.has("ADMIN_TOKEN"), false);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /tok-app/);
});
