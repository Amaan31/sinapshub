import { test } from "node:test";
import assert from "node:assert/strict";
import { countryAllowed, filterCountryCodes, needsCountryReselect, poolSelectable, ALLOWED_PROXY_COUNTRIES } from "../../src/sinaps/proxyCountries.ts";

const FOUR = ["US", "CA", "JP", "SG"];

test("daftar final terpasang: US, CA, JP, SG (tanpa ID)", () => {
  assert.deepEqual(ALLOWED_PROXY_COUNTRIES, FOUR);
  assert.equal(countryAllowed("ID"), false);
  assert.equal(countryAllowed("SG"), true);
  assert.deepEqual(filterCountryCodes(["ID", "US", "BR", "JP"]), ["US", "JP"]);
  assert.equal(needsCountryReselect({ country: "ID" }), true);
});

test("tanpa daftar (null) = semua negara (perilaku lama)", () => {
  assert.equal(countryAllowed("BR", null), true);
  assert.deepEqual(filterCountryCodes(["ID", "BR"], "", null), ["ID", "BR"]);
  assert.equal(poolSelectable({ id: "p", country: null }, "", null), true);
  assert.equal(needsCountryReselect({ country: "BR" }, null), false);
});

test("dengan 4 negara: pilihan disaring, pilihan saat ini tetap tampil", () => {
  assert.equal(countryAllowed("jp", FOUR), true);
  assert.equal(countryAllowed("ID", FOUR), false);
  assert.equal(countryAllowed("", FOUR), false);
  assert.deepEqual(filterCountryCodes(["ID", "US", "SG", "BR"], "", FOUR), ["US", "SG"]);
  assert.deepEqual(filterCountryCodes(["ID", "US"], "br", FOUR), ["US", "BR"]);
});

test("pool di kartu akun: luar daftar & tanpa negara disembunyikan kecuali yang sedang dipakai", () => {
  assert.equal(poolSelectable({ id: "a", country: "US" }, "", FOUR), true);
  assert.equal(poolSelectable({ id: "b", country: "ID" }, "", FOUR), false);
  assert.equal(poolSelectable({ id: "c", country: null }, "", FOUR), false);
  assert.equal(poolSelectable({ id: "b", country: "ID" }, "b", FOUR), true);
});

test("akun lama di luar daftar diberi tanda pilih ulang, tidak dihapus", () => {
  assert.equal(needsCountryReselect({ country: "ID" }, FOUR), true);
  assert.equal(needsCountryReselect({ country: null }, FOUR), true);
  assert.equal(needsCountryReselect({ country: "CA" }, FOUR), false);
  assert.equal(needsCountryReselect(null, FOUR), false);
});
