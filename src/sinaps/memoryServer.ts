// Server memori opsional milik pengguna sendiri (Ingatan/Pustaka).
// Tidak ada server bawaan: fitur mati/tersembunyi sampai pengguna memasang
// URL servernya sendiri di pengaturan. URL disimpan lokal di perangkat.
const KEY = "sinaps.memoryServer.url";

export function normalizeMemoryServerUrl(raw: string): string | null {
  const clean = raw.trim();
  if (!clean) return null;
  try {
    const url = new URL(clean);
    if (url.protocol !== "https:") return null;
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function memoryServerUrl(): string | null {
  try {
    return normalizeMemoryServerUrl(localStorage.getItem(KEY) ?? "");
  } catch {
    return null;
  }
}

export function setMemoryServerUrl(raw: string): string | null {
  const url = normalizeMemoryServerUrl(raw);
  try {
    if (url) localStorage.setItem(KEY, url);
    else localStorage.removeItem(KEY);
  } catch { /* penyimpanan lokal tidak tersedia */ }
  return url;
}

export function isMemoryServerUrl(url: string, configured: string | null): boolean {
  if (!configured) return false;
  try {
    return new URL(url).hostname === new URL(configured).hostname;
  } catch {
    return false;
  }
}

export function recallUrl(base: string, query: string): string {
  return `${base}ingatan/api/recall?q=${encodeURIComponent(query)}&n=8`;
}

/**
 * Entri lama "Rumah Amaan" (situs kustom yang dibuat versi lama app) bukan
 * akun AI/companion. Tetap tersaring walau Server Memori belum dikonfigurasi,
 * supaya tidak muncul sebagai kartu AI. Data lamanya tidak dihapus.
 */
export function isLegacyMemorySite(name: string, url: string, configured: string | null): boolean {
  if (isMemoryServerUrl(url, configured)) return true;
  return name.trim().toLowerCase().replace(/\s+/g, " ") === "rumah amaan";
}
