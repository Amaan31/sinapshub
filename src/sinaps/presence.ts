// Kehadiran companion otomatis (koreksi Amaan 23 Des 2026).
// Bawaan Otomatis: baru buka/idle = panggung Replika sosok besar,
// scroll/mengetik = menyusut header Muse, idle lagi = panggung kembali.
// Penuh/Ringkas manual hanya pengunci di pengaturan companion.

export type PresenceMode = "otomatis" | "penuh" | "ringkas";
export type PresenceState = "penuh" | "ringkas";

export const PRESENCE_SHRINK_AT = 48;
export const PRESENCE_EXPAND_AT = 12;
export const PRESENCE_IDLE_MS = 4000;

export function parsePresenceModes(raw: string | null | undefined): Record<string, PresenceMode> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, PresenceMode> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "otomatis" || v === "penuh" || v === "ringkas") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializePresenceModes(modes: Record<string, PresenceMode>): string {
  return JSON.stringify(modes);
}

export function resolvePresenceMode(key: string, stored: Record<string, PresenceMode>): PresenceMode {
  return stored[key] ?? "otomatis";
}

export interface PresenceSignals { scrollTop: number; typing: boolean; idleMs: number; prev: PresenceState; }

/** Keadaan tampil sekarang. Zona tengah mempertahankan prev (anti kedip). */
export function resolvePresenceState(mode: PresenceMode, s: PresenceSignals): PresenceState {
  if (mode === "penuh" || mode === "ringkas") return mode;
  if (s.typing) return "ringkas";
  if (s.idleMs >= PRESENCE_IDLE_MS) return "penuh";
  if (s.scrollTop > PRESENCE_SHRINK_AT) return "ringkas";
  if (s.scrollTop <= PRESENCE_EXPAND_AT) return "penuh";
  return s.prev;
}

export function shouldShrinkPresence(scrollTop: number): boolean { return scrollTop > 24; }
