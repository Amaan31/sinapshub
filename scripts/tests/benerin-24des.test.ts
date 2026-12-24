import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

test("VN native Android SpeechRecognizer, bukan cuma WebView", () => {
  const kt = "src-tauri/plugins/account-session/android/src/main/java/id/amaan/sinapshub/VoiceNoteActivity.kt";
  assert.ok(existsSync(new URL(`../../${kt}`, import.meta.url)), "VoiceNoteActivity ada");
  const src = read(kt);
  assert.match(src, /SpeechRecognizer\.createSpeechRecognizer/);
  assert.match(src, /RECORD_AUDIO/);
  assert.match(read("src-tauri/plugins/account-session/android/src/main/AndroidManifest.xml"), /VoiceNoteActivity/);
  assert.match(read("src-tauri/plugins/account-session/android/src/main/java/id/amaan/sinapshub/AccountSessionPlugin.kt"), /fun voiceNote/);
  assert.match(read("src-tauri/src/lib.rs"), /sinaps_voice_note/);
  assert.match(read("src/sinaps/composer.ts"), /sinaps_voice_note/);
});

test("setup persona/ingatan/model diinjeksikan ke Master/API/CLI", () => {
  assert.match(read("src/sinaps/aiSetup.ts"), /memberIdForSetupKey/);
  assert.match(read("src/sinaps/master.ts"), /setups: collectAiSetups\(\)/);
  const drv = read("src-tauri/src/sinaps_muse_api_driver.rs");
  assert.match(drv, /setup_prompt/);
  assert.match(drv, /ext\.model = s\.model/);
  assert.match(read("src-tauri/src/lib.rs"), /setups/);
});

test("label jujur setup di profil", () => {
  assert.match(read("src/main.ts"), /berlaku di Master, API, dan CLI/);
});
