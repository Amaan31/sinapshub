import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
const rs = readFileSync('src-tauri/src/protocol_muse.rs','utf8');
test('noise selalu host bersama hatch, bukan per-VM', () => {
  assert.match(rs, /always shared hatch host/);
});
test('app_version=2 seperti muse-gateway', () => {
  assert.match(rs, /append_pair\("app_version", "2"\)/);
});
test('poll history 1 detik seperti muse-cli', () => {
  assert.match(rs, /last_history_poll_at\.elapsed\(\) >= Duration::from_millis\(1000\)/);
});
const relay = readFileSync('src-tauri/src/sinaps_relay.rs','utf8');
const lib = readFileSync('src-tauri/src/lib.rs','utf8');
test('crypto provider rustls terpasang sebelum WSS Muse (panic logcat 25 Des 13:56)', () => {
  assert.match(relay, /pub\(crate\) fn ensure_crypto_provider/);
  const connect = rs.slice(rs.indexOf('async fn connect_muse_noise'));
  assert.ok(connect.indexOf('ensure_crypto_provider()') > -1, 'connect_muse_noise memanggil ensure_crypto_provider');
  assert.ok(connect.indexOf('ensure_crypto_provider()') < connect.indexOf('tokio_tungstenite::client_async_tls'), 'provider terpasang sebelum client_async_tls');
  const run = lib.slice(lib.indexOf('pub fn run()'));
  assert.ok(run.indexOf('ensure_crypto_provider()') > -1 && run.indexOf('ensure_crypto_provider()') < run.indexOf('tauri::Builder::default'), 'provider terpasang saat startup sebelum Builder');
});
test('diag ws tanpa token di log', () => {
  assert.match(rs, /\[muse-diag\] ws_connect attempt=\{\} host=\{\}/);
  assert.doesNotMatch(rs, /muse-diag[^\n]*ws_url/);
});
