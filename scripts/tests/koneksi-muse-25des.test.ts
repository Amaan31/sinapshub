import test from "node:test"; import assert from "node:assert/strict"; import {readFileSync} from "node:fs";
const rs=readFileSync("src-tauri/src/protocol_muse.rs","utf8"); const main=readFileSync("src/main.ts","utf8");
test("avatar figura direct chat satu saja",()=>{const seg=main.slice(main.indexOf("sx-direct-figura"),main.indexOf("group-messages",main.indexOf("sx-direct-figura")));assert.equal((seg.match(/cfg\.avatarHtml/g)||[]).length,1);assert.doesNotMatch(seg,/cmp-presence-ringkas/);});
test("poll history timer sendiri + baseline seq + capabilities objek",()=>{assert.match(rs,/last_history_poll_at/);assert.match(rs,/baseline_seq/);assert.match(rs,/"capabilities": \{\}/);assert.match(rs,/history_entry_seq/);});
test("pending basi tidak mengunci composer",()=>{assert.match(main,/isStaleBusyMsg/);assert.match(main,/5 \* 60 \* 1000/);});
test("log diagnostik aman tanpa cookie token",()=>{assert.match(rs,/\[muse-diag\]/);assert.match(rs,/hatch_sess_present/);assert.doesNotMatch(rs,/\[muse-diag\][^\n]*cookie_header/);});
test("chat pribadi provider WebView server langsung",()=>{const vm=readFileSync("src/sinaps/viewMode.ts","utf8");assert.match(vm,/langsung ke server/);assert.match(main,/aiViewModes\[.*\] !== "ecosystem"/);});
