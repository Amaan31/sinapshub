// Mode kehadiran companion di chat personal (permintaan Amaan 22 Des 2026).
// Penuh = sosok companion hadir besar seperti Replika. Ringkas = avatar bulat
// tengah atas + label nama pill seperti Muse. Bawaan Ringkas (discreet).
// Pilihan per AI tersimpan lokal, pola sama dengan sinaps.aiViewMode.

export type PresenceMode = "penuh" | "ringkas";

export function parsePresenceModes(raw: string | null | undefined): Record<string, PresenceMode> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, PresenceMode> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "penuh" || v === "ringkas") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializePresenceModes(modes: Record<string, PresenceMode>): string {
  return JSON.stringify(modes);
}

export function resolvePresenceMode(
  key: string,
  stored: Record<string, PresenceMode>
): PresenceMode {
  return stored[key] ?? "ringkas";
}

/** Panggung Penuh menyusut jadi header Ringkas sesudah scroll melewati ambang. */
export function shouldShrinkPresence(scrollTop: number): boolean {
  return scrollTop > 24;
}
