// Master avatar swipe (permintaan Amaan 20 Des 2026): logika murni ganti
// agent dengan swipe kiri/kanan dan panel model nyata per agent.

export interface SwipeMember {
  id: string;
  label: string;
  platform: string;
  model: string;
  enabled: boolean;
}

export type MasterMode = { type: "auto" } | { type: "locked"; query: string };

/** Geser kiri = agent berikutnya (1), kanan = sebelumnya (-1), selain itu 0. */
export function swipeDirection(dx: number, dy: number): 1 | -1 | 0 {
  if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy)) return 0;
  return dx < 0 ? 1 : -1;
}

/** Indeks agent aktif berikutnya/sebelumnya, membungkus di ujung. -1 bila kosong. */
export function cycleAgentIndex(members: SwipeMember[], current: number, dir: 1 | -1): number {
  const enabled = members.map((m, i) => (m.enabled ? i : -1)).filter((i) => i >= 0);
  if (enabled.length === 0) return -1;
  const pos = enabled.indexOf(current);
  if (pos < 0) return dir === 1 ? enabled[0] : enabled[enabled.length - 1];
  return enabled[(pos + dir + enabled.length) % enabled.length];
}

/** Agent terpilih: pilihan tersimpan, lalu kunci mode, lalu aktif pertama. */
export function pickSelectedAgent<T extends SwipeMember>(
  members: T[],
  savedId: string | null,
  lockedQuery: string | null
): T | undefined {
  const enabled = members.filter((m) => m.enabled);
  return (
    enabled.find((m) => m.id === savedId) ??
    (lockedQuery
      ? enabled.find(
          (m) =>
            m.id === lockedQuery ||
            m.platform === lockedQuery ||
            m.label.toLowerCase() === lockedQuery.toLowerCase() ||
            m.model === lockedQuery
        )
      : undefined) ??
    enabled[0]
  );
}

export interface ModelPanelOption {
  id: "auto" | "lock-agent";
  /** Model nyata agent ini; kosong bila agent tidak melaporkan model. */
  model: string;
  selected: boolean;
}

/**
 * Panel Pilih Model: hanya pilihan yang benar-benar bisa dipakai jalur Master.
 * Otomatis = rotasi semua agent aktif. Kunci agent = agent ini saja dengan
 * model nyatanya (member.model). Tidak ada daftar model karangan.
 */
export function modelPanelOptions(member: SwipeMember, mode: MasterMode): ModelPanelOption[] {
  const lockedToAgent = mode.type === "locked" && mode.query === member.id;
  return [
    { id: "auto", model: "", selected: mode.type === "auto" },
    { id: "lock-agent", model: member.model, selected: lockedToAgent },
  ];
}
