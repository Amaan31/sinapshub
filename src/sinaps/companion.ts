// Sinaps Hub companion discreet (permintaan Amaan 20 Des 2026).
// Logika murni tampilan companion: struktur chat per aplikasi asal, filter
// AI Saya, Mode Privasi, dan pilihan companion utama Beranda.

export type CompanionFilter = "all" | "favorite" | "online";
export type ChatStructure = "main-side" | "history";

export interface CompanionItem {
  key: string;
  name: string;
  role: string;
  online: boolean;
  favorite: boolean;
  unread: number;
}

/**
 * Muse punya Obrolan Utama + Side Chat. Aplikasi lain (ChatGPT, Gemini,
 * Claude, Hermes/API/CLI, situs kustom) tidak punya obrolan utama: semua
 * thread setara sebagai Riwayat Obrolan.
 */
export function chatStructureFor(providerId: string): ChatStructure {
  return providerId === "muse" ? "main-side" : "history";
}

export function filterCompanions<T extends CompanionItem>(
  items: T[],
  query: string,
  filter: CompanionFilter
): T[] {
  const q = query.trim().toLowerCase();
  return items.filter((i) => {
    if (filter === "favorite" && !i.favorite) return false;
    if (filter === "online" && !i.online) return false;
    if (q && !i.name.toLowerCase().includes(q) && !i.role.toLowerCase().includes(q)) return false;
    return true;
  });
}

/** Mode Privasi: foto companion disembunyikan jadi inisial. */
export function companionAvatarMode(
  avatarUrl: string | undefined | null,
  privacyMode: boolean
): "photo" | "initial" {
  return avatarUrl && !privacyMode ? "photo" : "initial";
}

/** Kartu utama Beranda: akun aktif, lalu favorit online, favorit, online, pertama. */
export function pickPrimaryCompanion<T extends CompanionItem>(
  items: T[],
  activeKey: string | null
): T | undefined {
  return (
    items.find((i) => i.key === activeKey) ??
    items.find((i) => i.favorite && i.online) ??
    items.find((i) => i.favorite) ??
    items.find((i) => i.online) ??
    items[0]
  );
}
