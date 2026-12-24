import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultViewMode } from "../../src/sinaps/viewMode.ts";
const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const rust = readFileSync(new URL("../../src-tauri/src/protocol_muse.rs", import.meta.url), "utf8");
test("habis login bawaan Ekosistem chat Sinaps, bukan WebView Muse", () => {
  assert.equal(defaultViewMode({ providerId: "muse", lightweightChat: false }), "ecosystem");
  assert.match(main, /Habis login langsung halaman chat Sinaps/);
  assert.match(main, /aiViewModes\[`\$\{acc\.providerId\}:\$\{acc\.uuid\}`\] !== "webview"/);
});
test("header chat bersih nama saja + figura, tanpa email/quota/mode", () => {
  assert.match(main, /Header bersih nama saja/);
  assert.match(main, /sx-direct-figura/);
  assert.match(main, /quotaPillHtml: ""/);
});
test("pending berdetik dan timeout Muse berbatas", () => {
  assert.match(main, /data-pending-since/);
  assert.match(rust, /hard_deadline = started_at \+ Duration::from_secs\(180\)/);
  assert.match(rust, /idle_deadline = started_at \+ Duration::from_secs\(45\)/);
});
