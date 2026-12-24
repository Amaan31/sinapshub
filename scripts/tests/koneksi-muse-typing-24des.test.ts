import test from "node:test"; import assert from "node:assert/strict"; import {readFileSync} from "node:fs";
const rs=readFileSync("src-tauri/src/protocol_muse.rs","utf8"); const main=readFileSync("src/main.ts","utf8"); const css=readFileSync("src/styles.css","utf8");
test("subscribe ack before send + history poll fallback",()=>{assert.match(rs,/await_subscribe_ack\(Duration::from_secs\(2\)\)/);assert.match(rs,/extract_current_turn_history_text/);assert.match(rs,/\/chat\/history\?limit=15/);});
test("typing animation not pending text",()=>{assert.match(main,/sx-typing/);assert.doesNotMatch(main,/Menunggu jawaban…/);assert.match(css,/@keyframes sx-typing-bounce/);});
