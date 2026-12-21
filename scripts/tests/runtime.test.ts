import assert from "node:assert/strict";
import { AGENT_CATALOG, customAgentPlan, runtimeCardHtml } from "../../src/sinaps/runtime.ts";

assert.equal(AGENT_CATALOG[0].id, "opencode");
assert.ok(AGENT_CATALOG[0].install.includes("opencode"));
assert.equal(customAgentPlan("Agent Saya", "npm:@scope/agent")?.kind, "npm");
assert.equal(customAgentPlan("Agent Saya", "https://example.com/agent-arm64.tar.gz")?.kind, "url");
assert.equal(customAgentPlan("", "npm:x"), null);
assert.equal(customAgentPlan("X", "rm -rf /"), null);
const html = runtimeCardHtml({ ready: false, agents: [], status: "", busy: false });
assert.ok(html.includes('data-act="runtime-install"'));
assert.ok(html.includes('data-act="runtime-custom-add"'));
import { readFileSync } from "node:fs";
const syncScript = readFileSync(new URL("../sync-android-resources.mjs", import.meta.url), "utf8");
assert.ok(syncScript.includes('extractNativeLibs="true"'), "proot harus terekstrak ke nativeLibraryDir");
assert.ok(syncScript.includes("useLegacyPackaging = true"), "DSL harus selaras manifest agar AGP tidak menolak splits");
assert.ok(syncScript.includes("-dontwarn com.google.android.play.core.splitcompat.SplitCompatApplication"), "R8: MainApplication hasil generate merujuk SplitCompatApplication yang tidak ada di classpath dan tidak dipakai manifest; aturan dontwarn harus dipasang script sinkron");
// R8 kedua (run arm64 50727049577): okio (transitif Lottie) merujuk anotasi
// compile-time javax.annotation.Nullable yang tidak ada di classpath.
// Perbaikan menyeluruh: dontwarn semua paket anotasi compile-time dari
// dependensi nyata app (okio/Lottie/Kotlin/AndroidX), bukan satu kelas per build.
for (const rule of [
  "-dontwarn javax.annotation.**",
  "-dontwarn edu.umd.cs.findbugs.annotations.**",
  "-dontwarn org.jetbrains.annotations.**",
  "-dontwarn org.codehaus.mojo.animal_sniffer.**",
  "-dontwarn com.google.errorprone.annotations.**",
  "-dontwarn com.uber.nullaway.annotations.**",
  "-dontwarn org.checkerframework.**",
]) assert.ok(syncScript.includes(rule), `R8: aturan anotasi compile-time harus dipasang script sinkron: ${rule}`);
console.log("runtime ok");

// Progres pasang: tahap nyata tampil, tombol mati selama pasang, galat jelas.
const busyHtml = runtimeCardHtml({ ready: false, agents: [], status: "", busy: true, stage: "download-agent", percent: 42, detail: "OpenCode 1.19.6" });
assert.ok(busyHtml.includes("42%"), "persen unduhan tampil");
assert.ok(busyHtml.includes("sx-progress"), "bar progres hidup tampil");
assert.ok(busyHtml.includes("disabled"), "tombol nonaktif selama pasang");
const errHtml = runtimeCardHtml({ ready: true, agents: [], status: "", busy: false, stage: "error", detail: "RUNTIME_DOWNLOAD: HTTP 503" });
assert.ok(errHtml.includes("RUNTIME_DOWNLOAD"), "galat tampil jelas");
const rust = readFileSync(new URL("../../src-tauri/src/sinaps_runtime.rs", import.meta.url), "utf8");
for (const s of ["download-alpine", "extract", "deps", "download-agent", "verify", "done", "error"]) assert.ok(rust.includes(`"${s}"`), `tahap backend ${s}`);
assert.ok(rust.includes("progress"), "status backend membawa progres untuk dipoll");
assert.ok(AGENT_CATALOG.some((a) => a.id === "claude-code"), "Claude Code di katalog");
assert.ok(AGENT_CATALOG.some((a) => a.id === "codex"), "Codex di katalog");
const mainSrc = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
assert.ok(mainSrc.includes('data-quick-agent'), "agent muncul di menu tambah");
assert.ok(!mainSrc.includes("Install on this device first"), "keterangan install tidak di item menu (koreksi Amaan 21 Des)");
assert.ok(mainSrc.includes("must be installed on this device first"), "keterangan install di dialog konfirmasi");
const hubSrc = readFileSync(new URL("../../src/sinaps/hub.ts", import.meta.url), "utf8");
assert.ok(hubSrc.includes("upsert_external_agent"), "agent terpasang jadi AI external (Rumah/Obrolan/Master)");
