// Sinaps Hub Gelombang K: negara proxy dibatasi (keputusan Amaan 12 Des 2026 09:12 WIB: 4 negara saja).
// SATU tempat untuk daftar negaranya. `null` = daftar final belum diisi → semua negara tampil seperti
// sebelumnya (tidak ada perubahan perilaku sampai daftar diisi).
// Aturan saat daftar terisi:
// - pilihan negara di pengaturan pool hanya menampilkan negara di daftar;
// - pilihan pool di kartu akun hanya menampilkan pool yang negaranya ada di daftar (pool tanpa negara
//   juga disembunyikan karena negaranya tidak diketahui), kecuali pool yang sedang dipakai akun itu;
// - akun lama yang pool-nya di luar daftar TIDAK dihapus/diubah: diberi tanda minta pilih ulang.

/** Kode ISO 2 huruf, huruf besar. Daftar final Amaan 12 Des 2026 09:14 WIB (Indonesia tidak termasuk). */
export const ALLOWED_PROXY_COUNTRIES: readonly string[] | null = ["US", "CA", "JP", "SG"];

function norm(code: string | null | undefined): string {
  return (code ?? "").trim().toUpperCase();
}

/** Negara boleh dipilih? Tanpa daftar = semua boleh. */
export function countryAllowed(code: string | null | undefined, list: readonly string[] | null = ALLOWED_PROXY_COUNTRIES): boolean {
  if (!list) return true;
  const c = norm(code);
  return c !== "" && list.map(norm).includes(c);
}

/** Saring daftar kode negara untuk pilihan negara pool. `keep` (pilihan saat ini) tidak dibuang. */
export function filterCountryCodes(codes: Iterable<string>, keep = "", list: readonly string[] | null = ALLOWED_PROXY_COUNTRIES): string[] {
  const out = [...codes].filter((c) => countryAllowed(c, list));
  const k = norm(keep);
  if (k && !out.map(norm).includes(k)) out.push(k);
  return out;
}

/** Pool tampil di pilihan pool kartu akun? `currentId` = pool yang sedang dipilih/dipakai. */
export function poolSelectable(pool: { id: string; country?: string | null }, currentId = "", list: readonly string[] | null = ALLOWED_PROXY_COUNTRIES): boolean {
  if (pool.id === currentId) return true;
  return countryAllowed(pool.country, list);
}

/** Akun memakai pool yang negaranya di luar daftar → minta pilih ulang (data tidak diubah). */
export function needsCountryReselect(pool: { country?: string | null } | null | undefined, list: readonly string[] | null = ALLOWED_PROXY_COUNTRIES): boolean {
  if (!list || !pool) return false;
  return !countryAllowed(pool.country, list);
}
