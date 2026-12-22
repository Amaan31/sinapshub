// Master avatar swipe (permintaan Amaan 20 Des 2026): ganti agent dengan
// swipe kiri/kanan, panel model nyata per agent.
import assert from "node:assert/strict";
import { cycleAgentIndex, modelPanelOptions, pickSelectedAgent, swipeDirection } from "../../src/sinaps/masterSwipe.ts";

const members = [
  { id: "muse:u1", label: "SAVIRA", platform: "muse", model: "muse", enabled: true },
  { id: "ext:e1", label: "SINTYA", platform: "hermes", model: "auto", enabled: true },
  { id: "ext:e2", label: "Mati", platform: "api", model: "x", enabled: false },
];

// Swipe: geser kiri = agent berikutnya, kanan = sebelumnya, kecil = bukan swipe.
assert.equal(swipeDirection(-80, 10), 1);
assert.equal(swipeDirection(80, 10), -1);
assert.equal(swipeDirection(20, 5), 0);
assert.equal(swipeDirection(-80, 90), 0); // dominan vertikal = gulir, bukan swipe

// Siklus hanya di agent aktif, membungkus di ujung.
assert.equal(cycleAgentIndex(members, 0, 1), 1);
assert.equal(cycleAgentIndex(members, 1, 1), 0);
assert.equal(cycleAgentIndex(members, 0, -1), 1);
assert.equal(cycleAgentIndex([members[0]], 0, 1), 0);
assert.equal(cycleAgentIndex([], 0, 1), -1);

// Pilihan tersimpan menang, lalu kunci mode, lalu agent aktif pertama.
assert.equal(pickSelectedAgent(members, "ext:e1", null)?.id, "ext:e1");
assert.equal(pickSelectedAgent(members, "ext:e2", null)?.id, "muse:u1"); // mati tidak dipilih
assert.equal(pickSelectedAgent(members, null, "hermes")?.id, "ext:e1");
assert.equal(pickSelectedAgent(members, null, null)?.id, "muse:u1");
assert.equal(pickSelectedAgent([], null, null), undefined);

// Panel model: hanya model nyata agent itu + Otomatis rotasi. Tanpa model palsu.
const opts = modelPanelOptions(members[1], { type: "auto" });
assert.deepEqual(opts.map((o) => o.id), ["auto", "lock-agent"]);
assert.equal(opts[1].model, "auto");
assert.equal(opts[0].selected, true);
assert.equal(opts[1].selected, false);
const locked = modelPanelOptions(members[1], { type: "locked", query: "ext:e1" });
assert.equal(locked[1].selected, true);
const noModel = modelPanelOptions({ ...members[1], model: "" }, { type: "auto" });
assert.equal(noModel[1].model, "");

console.log("master-swipe: ok");

// Master bersih: panel model tidak permanen di chat, tap profil lembar profil.
import { readFileSync } from "node:fs";
const masterSrc = readFileSync(new URL("../../src/sinaps/master.ts", import.meta.url), "utf8");
if (!masterSrc.includes("sx-master-sheet")) throw new Error("lembar profil Master hilang");
if (masterSrc.includes('id="master-mode"')) throw new Error("picker model masih permanen di chat Master");
if (!masterSrc.includes("Not a group chat")) throw new Error("Master bukan grup tidak dinyatakan");
console.log("master-bersih: ok");
