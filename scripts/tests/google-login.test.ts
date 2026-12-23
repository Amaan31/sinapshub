// Benerin login Google yang ditolak (Amaan 23 Des 2026 15:36-15:38 WIB).
// Akar: app sendiri memblokir accounts.google.com di WebView lalu melempar ke
// browser sistem, sesinya tidak balik. Sekarang login Google dicoba di dalam
// app (host diizinkan, UA Chrome bersih, popup OAuth sesi sama, cookie pihak
// ketiga), halaman penolakan Google terdeteksi lalu fallback jujur.
// Sesi app resmi provider terkurung sandbox Android, tidak bisa diambil.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerLogin } from "../../src/sinaps/loginFirst.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const activity = read("../../src-tauri/plugins/account-session/android/src/main/java/id/amaan/sinapshub/AccountWebActivity.kt");
const providers = read("../../src-tauri/src/providers.rs");

test("host Google tidak lagi diblokir membabi buta di WebView", () => {
  assert.doesNotMatch(activity, /isGoogleOAuthHost\(uri\) && !spec\.allowedHosts/);
});

test("Dot dan Cue mengizinkan accounts.google.com seperti ChatGPT/Gemini/Claude", () => {
  const dot = providers.slice(providers.indexOf("ProviderId::dot()"));
  assert.match(dot.slice(0, 900), /accounts\.google\.com/);
  const cue = providers.slice(providers.indexOf("ProviderId::cue()"));
  assert.match(cue.slice(0, 900), /accounts\.google\.com/);
});

test("UA Chrome bersih, popup OAuth boleh, cookie pihak ketiga nyala", () => {
  assert.match(activity, /sanitizeAndroidUserAgent/);
  assert.match(activity, /javaScriptCanOpenWindowsAutomatically = true/);
  assert.match(activity, /setAcceptThirdPartyCookies\(wv, true\)/);
  assert.match(activity, /domStorageEnabled = true/);
});

test("halaman penolakan Google terdeteksi dan fallback-nya jujur", () => {
  assert.match(activity, /disallowed_useragent|browser.*tidak.*aman|Couldn't sign you in/i);
  assert.match(activity, /emitExternalAuthUnavailable/);
});

test("catatan login Google jujur: dicoba di app, sesi app provider tidak bisa dipindah", () => {
  for (const p of ["chatgpt", "gemini", "claude", "dot"]) {
    assert.match(providerLogin(p).note, /Google/, p);
    assert.doesNotMatch(providerLogin(p).note, /kadang ditolak/, p);
  }
});
