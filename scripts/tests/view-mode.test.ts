// Dua mode tampilan per AI (permintaan Amaan 21 Des 2026 03:48 WIB):
// WebView situs asli vs Ekosistem bawaan UI Sinaps Hub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ecosystemFor,
  parseViewModes,
  resolveViewMode,
  serializeViewModes,
} from "../../src/sinaps/viewMode.ts";

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../../src/sinaps/sinaps-ui.css", import.meta.url), "utf8");

test("Muse ekosistem tersedia lewat jalur native/API, web AI lain jujur belum", () => {
  assert.equal(ecosystemFor({ providerId: "muse" }).available, true);
  assert.equal(ecosystemFor({ providerId: "muse" }).kind, "muse");
  for (const p of ["chatgpt", "gemini", "claude", "deepseek", "custom-x"]) {
    const e = ecosystemFor({ providerId: p });
    assert.equal(e.available, false, p);
    assert.match(e.reason, /not available yet/i, p);
  }
});

test("agent runtime terpasang ekosistemnya runtime perangkat, API/CLI native", () => {
  const rt = ecosystemFor({ providerId: "cli", extId: "runtime-opencode" });
  assert.equal(rt.available, true);
  assert.equal(rt.kind, "runtime");
  assert.equal(ecosystemFor({ providerId: "api", extId: "x" }).kind, "api");
  assert.equal(ecosystemFor({ providerId: "cli", extId: "x" }).kind, "cli");
  assert.equal(ecosystemFor({ providerId: "cue" }).available, true);
});

test("pilihan mode terakhir diingat per AI, bawaan mengikuti keadaan nyata", () => {
  const stored = parseViewModes('{"muse:1":"webview","chatgpt:2":"ecosystem"}');
  assert.equal(resolveViewMode("muse:1", stored, { providerId: "muse", lightweightChat: true }), "webview");
  // Ekosistem belum tersedia: pilihan tersimpan tidak memaksa mode palsu.
  assert.equal(resolveViewMode("chatgpt:2", stored, { providerId: "chatgpt" }), "webview");
  assert.equal(resolveViewMode("muse:9", {}, { providerId: "muse", lightweightChat: true }), "ecosystem");
  assert.equal(resolveViewMode("muse:9", {}, { providerId: "muse", lightweightChat: false }), "ecosystem");
  assert.equal(resolveViewMode("api:3", {}, { providerId: "api", extId: "3" }), "ecosystem");
  assert.deepEqual(parseViewModes("rusak"), {});
  assert.equal(serializeViewModes({ "muse:1": "ecosystem" }), '{"muse:1":"ecosystem"}');
});

test("profil AI punya pengalih WebView/Ekosistem dan buka chat menghormati mode", () => {
  assert.match(main, /data-cmp-view-mode="webview"/);
  assert.match(main, /data-cmp-view-mode="ecosystem"/);
  assert.match(main, /sinaps\.aiViewMode/);
  assert.match(main, /set_account_lightweight_chat/);
  assert.match(css, /\.cmp-view-seg/);
});
