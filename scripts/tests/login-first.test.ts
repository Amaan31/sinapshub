// Login per provider jadi bawaan tambah akun (permintaan Amaan 23 Des 2026 15:30-15:31 WIB):
// formulir bawaan login, tombol "Pakai cookies" di bawahnya membuka impor cookie manual.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loginFirstHtml, providerLogin } from "../../src/sinaps/loginFirst.ts";

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");

test("provider web punya halaman login resmi, API/CLI tidak dipaksa login web", () => {
  for (const p of ["muse","chatgpt","gemini","claude","deepseek","perplexity","kimi","qwen","copilot","metaai","mistral","grokweb","zai","poe","instinct","hark","cue","dot","grok","xiaodou"]) {
    const l = providerLogin(p);
    assert.equal(l.method === "web" || l.method === "sms-qr", true, p);
    assert.match(l.loginUrl, /^https:\/\//, p);
  }
  assert.equal(providerLogin("api").method, "key");
  assert.equal(providerLogin("cli").method, "key");
  assert.equal(providerLogin("custom-foo", "https://example.com/").loginUrl, "https://example.com/");
});

test("SSO Google dicatat bisa terhalang WebView, cookie jadi cadangan jujur", () => {
  assert.match(providerLogin("gemini").note, /Google/);
  assert.match(providerLogin("xiaodou").note, /SMS|QR/);
});

test("formulir bawaan login, cookie tersembunyi sampai tombol Pakai cookies", () => {
  const closed = loginFirstHtml({ providerId: "claude", providerName: "Claude", cookieOpen: false });
  assert.match(closed, /Login Claude/);
  assert.match(closed, /Pakai cookies/);
  assert.doesNotMatch(closed, /modal-cookie-import-input/);
  const open = loginFirstHtml({ providerId: "claude", providerName: "Claude", cookieOpen: true });
  assert.match(open, /modal-cookie-import-input/);
  // tombol cookies di bawah formulir login
  assert.ok(open.indexOf("Login Claude") < open.indexOf("Pakai cookies"));
});

test("main.ts memakai login-first saat tambah akun, cookie lama tetap untuk edit akun", () => {
  assert.match(main, /loginFirstHtml/);
  assert.match(main, /modal-use-cookies-btn/);
  assert.match(main, /cookieOpen/);
});
