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
