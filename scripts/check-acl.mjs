#!/usr/bin/env node
// Sinaps Hub: cek ACL Tauri.
// Setiap command di tauri::generate_handler![...] (src-tauri/src/lib.rs) WAJIB:
//   1. terdaftar di APP_COMMANDS (src-tauri/build.rs), dan
//   2. diizinkan ("allow-<nama-dengan-strip>") di salah satu file src-tauri/capabilities/*.json.
// Kalau tidak, panggilan dari webview ditolak dengan "Command ... not allowed by ACL".
// Juga melaporkan entri yatim (ada di build.rs/capabilities tapi tidak ada handler-nya).
// Pemakaian: node scripts/check-acl.mjs   (exit 1 bila ada yang kurang)
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauri = join(root, "src-tauri");

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const lib = stripComments(readFileSync(join(tauri, "src/lib.rs"), "utf8"));
// Semua pemanggilan generate_handler! (bisa lebih dari satu, mis. per platform) digabung.
const blocks = [...lib.matchAll(/generate_handler!\s*\[([\s\S]*?)\]\s*\)/g)];
if (!blocks.length) {
  console.error("generate_handler![...] tidak ditemukan di lib.rs");
  process.exit(2);
}
const handlers = [
  ...new Set(
    blocks.flatMap((b) =>
      b[1]
        .replace(/#\[[^\]]*\]/g, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.split("::").pop())
    )
  ),
];

const build = stripComments(readFileSync(join(tauri, "build.rs"), "utf8"));
const bm = build.match(/APP_COMMANDS\s*:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
if (!bm) {
  console.error("APP_COMMANDS tidak ditemukan di build.rs");
  process.exit(2);
}
const appCommands = [...bm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);

const capDir = join(tauri, "capabilities");
const allowed = new Set();
for (const f of readdirSync(capDir).filter((f) => f.endsWith(".json"))) {
  const cap = JSON.parse(readFileSync(join(capDir, f), "utf8"));
  for (const p of cap.permissions || []) {
    const id = typeof p === "string" ? p : p.identifier;
    if (id && id.startsWith("allow-")) allowed.add(id);
  }
}

const perm = (c) => "allow-" + c.replace(/_/g, "-");
const dupHandlers = handlers.filter((h, i) => handlers.indexOf(h) !== i);
const missingBuild = handlers.filter((h) => !appCommands.includes(h));
const missingCap = handlers.filter((h) => !allowed.has(perm(h)));
const orphanBuild = appCommands.filter((c) => !handlers.includes(c));
const handlerPerms = new Set(handlers.map(perm));
const orphanCap = [...allowed].filter((p) => !handlerPerms.has(p) && appCommands.map(perm).includes(p) === false);

console.log(`handler: ${handlers.length}, APP_COMMANDS: ${appCommands.length}, izin allow-*: ${allowed.size}`);
let bad = false;
if (dupHandlers.length) { bad = true; console.log("Handler dobel:", dupHandlers.join(", ")); }
if (missingBuild.length) { bad = true; console.log(`Kurang di build.rs APP_COMMANDS (${missingBuild.length}):\n  ` + missingBuild.join("\n  ")); }
if (missingCap.length) { bad = true; console.log(`Kurang di capabilities (${missingCap.length}):\n  ` + missingCap.map(perm).join("\n  ")); }
if (orphanBuild.length) console.log(`Peringatan: di APP_COMMANDS tapi tanpa handler (${orphanBuild.length}): ${orphanBuild.join(", ")}`);
if (orphanCap.length) console.log(`Peringatan: izin tanpa command (${orphanCap.length}): ${orphanCap.join(", ")}`);
if (bad) {
  console.log("GAGAL: ACL tidak lengkap.");
  process.exit(1);
}
console.log("OK: semua command terdaftar di build.rs dan capabilities.");
