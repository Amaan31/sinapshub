import assert from "node:assert/strict";
import { isMemoryServerUrl, normalizeMemoryServerUrl, recallUrl } from "../../src/sinaps/memoryServer.ts";

// Belum dikonfigurasi: tidak ada server bawaan.
assert.equal(normalizeMemoryServerUrl(""), null);
assert.equal(normalizeMemoryServerUrl("bukan url"), null);
assert.equal(normalizeMemoryServerUrl("http://memori.contoh.id"), null, "wajib https");
assert.equal(normalizeMemoryServerUrl("https://memori.contoh.id/"), "https://memori.contoh.id/");
assert.equal(normalizeMemoryServerUrl("https://memori.contoh.id/pustaka"), "https://memori.contoh.id/pustaka/");
assert.equal(isMemoryServerUrl("https://memori.contoh.id/x", "https://memori.contoh.id/"), true);
assert.equal(isMemoryServerUrl("https://lain.contoh.id/x", "https://memori.contoh.id/"), false);
assert.equal(isMemoryServerUrl("https://memori.contoh.id/x", null), false);
assert.equal(recallUrl("https://memori.contoh.id/", "halo dunia"), "https://memori.contoh.id/ingatan/api/recall?q=halo%20dunia&n=8");
console.log("memory-server ok");
