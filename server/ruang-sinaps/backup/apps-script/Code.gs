/**
 * Backup harian Kantor Sinaps Hub ke Google Drive — Google Apps Script di akun Google milikmu sendiri.
 *
 * Kenapa Apps Script: jalan di server Google (tidak butuh PC), gratis, bisa menulis ke My Drive pemilik
 * akun. (Service account tidak punya kuota My Drive untuk Gmail pribadi, jadi GitHub Action + service
 * account tidak cocok di sini.)
 *
 * Sumber data: Worker cermin Cloudflare (/v1/export), BUKAN Supabase langsung — supaya tidak memakan
 * jatah egress Supabase. Konsekuensi: backup hanya sebaik cerminnya (rekonsiliasi jalan tiap jam).
 *
 * Pengaturan (Project Settings › Script Properties), diisi sendiri di HP/laptop, JANGAN dikirim ke chat:
 *   MIRROR_URL    https://sinaps-kantor-mirror.<akun>.workers.dev
 *   BACKUP_TOKEN  token scope "backup" dari POST /v1/admin/tokens
 *   FOLDER_NAME   (opsional) nama folder Drive, bawaan "Sinaps Kantor Backup"
 *
 * Jalankan setupTrigger() sekali (izinkan akses Drive + "connect to external service").
 * Status: BELUM DIUJI di akun sungguhan.
 */

const TABLES = [
  "rooms", "room_members", "messages", "reactions", "tasks", "content_items",
  "approvals", "reviews", "library_items", "summaries", "decisions",
];
const PAGE_LIMIT = 200;
const MAX_PAGES_PER_TABLE = 40; // ≤ 8.000 baris per tabel per jalan; sisanya lanjut besok
const DEADLINE_MS = 5 * 60 * 1000; // batas eksekusi Apps Script akun biasa 6 menit

/**
 * Sekali saja, untuk yang tidak punya PC: minta token ke Worker memakai ADMIN_TOKEN.
 * Isi dulu Script Properties ADMIN_TOKEN (sama dengan secret Worker) dan APP_OWNER_UID (User UID Supabase).
 * Hasil: BACKUP_TOKEN langsung disimpan di Script Properties; token app ditampilkan SEKALI di Execution log
 * untuk ditempel ke brankas app. ADMIN_TOKEN dihapus dari Script Properties setelah selesai.
 */
function issueTokens() {
  const props = PropertiesService.getScriptProperties();
  const base = String(props.getProperty("MIRROR_URL") || "").replace(/\/+$/, "");
  const admin = props.getProperty("ADMIN_TOKEN");
  const owner = props.getProperty("APP_OWNER_UID");
  if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/i.test(base) || !admin) throw new Error("MIRROR_URL / ADMIN_TOKEN belum diatur");
  const ask = (body) => {
    const res = UrlFetchApp.fetch(`${base}/v1/admin/tokens`, {
      method: "post",
      contentType: "application/json",
      headers: { authorization: `Bearer ${admin}` },
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) throw new Error(`Worker menolak: HTTP ${res.getResponseCode()}`);
    return JSON.parse(res.getContentText()).token;
  };
  props.setProperty("BACKUP_TOKEN", ask({ scope: "backup", label: "drive-backup" }));
  if (owner) Logger.log(`Token app (salin ke Sinaps Hub, lalu hapus log ini): ${ask({ scope: "app", owner_user: owner, label: "sinaps-hub" })}`);
  props.deleteProperty("ADMIN_TOKEN");
}

function setupTrigger() {
  ScriptApp.getProjectTriggers()
    .filter((tr) => tr.getHandlerFunction() === "backupDaily")
    .forEach((tr) => ScriptApp.deleteTrigger(tr));
  // Sekitar 03:00 waktu zona skrip (atur zona ke Asia/Jakarta di Project Settings).
  ScriptApp.newTrigger("backupDaily").timeBased().everyDays(1).atHour(3).create();
}

function backupDaily() {
  const props = PropertiesService.getScriptProperties();
  const base = String(props.getProperty("MIRROR_URL") || "").replace(/\/+$/, "");
  const token = props.getProperty("BACKUP_TOKEN");
  if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/i.test(base) || !token) {
    throw new Error("MIRROR_URL / BACKUP_TOKEN belum diatur di Script Properties");
  }
  const full = new Date().getDay() === 0; // Minggu: salinan penuh
  const started = Date.now();
  const out = { kind: full ? "full" : "incremental", at: new Date().toISOString(), tables: {}, unfinished: [] };
  const newMarks = {};

  for (const table of TABLES) {
    const wmKey = `wm:${table}`;
    let cursor = full ? "" : props.getProperty(wmKey) || "";
    const rows = [];
    let pages = 0;
    let more = true;
    while (more && pages < MAX_PAGES_PER_TABLE && Date.now() - started < DEADLINE_MS) {
      const url = `${base}/v1/export?table=${table}&limit=${PAGE_LIMIT}` + (cursor ? `&since=${encodeURIComponent(cursor)}` : "");
      const res = UrlFetchApp.fetch(url, { headers: { authorization: `Bearer ${token}` }, muteHttpExceptions: true });
      const code = res.getResponseCode();
      if (code === 429) {
        out.unfinished.push(`${table}: rem pemakaian aktif di Worker, lanjut besok`);
        more = false;
        break;
      }
      if (code !== 200) throw new Error(`export ${table} gagal: HTTP ${code}`);
      const body = JSON.parse(res.getContentText());
      for (const r of body.rows) rows.push(r);
      pages += 1;
      if (body.next) cursor = body.next;
      else more = false;
    }
    if (more) out.unfinished.push(`${table}: belum habis, lanjut di jalan berikutnya`);
    out.tables[table] = rows;
    if (!full && cursor) newMarks[wmKey] = cursor;
  }

  const name = `kantor-${Utilities.formatDate(new Date(), "Asia/Jakarta", "yyyy-MM-dd")}-${out.kind}.json.gz`;
  const blob = Utilities.gzip(Utilities.newBlob(JSON.stringify(out), "application/json", name.replace(/\.gz$/, "")), name);
  folder_().createFile(blob);
  // Watermark baru disimpan SETELAH file berhasil dibuat, supaya gagal tulis tidak membuat data terlewat.
  props.setProperties(newMarks);
  props.setProperty("last_backup", JSON.stringify({ at: out.at, kind: out.kind, file: name, unfinished: out.unfinished }));
}

function folder_() {
  const name = PropertiesService.getScriptProperties().getProperty("FOLDER_NAME") || "Sinaps Kantor Backup";
  const it = DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : DriveApp.createFolder(name);
}
