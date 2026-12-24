// Dua mode tampilan per AI (permintaan Amaan 21 Des 2026 03:48 WIB).
// WebView = situs asli AI di dalam app. Ekosistem = UI asli Sinaps Hub
// memakai ekosistem AI itu sendiri lewat jalur nyata yang sudah ada
// (chat native/API Muse, API/CLI, runtime perangkat). AI web tanpa jalur
// ekosistem nyata: mode Ekosistem jujur belum tersedia, bukan dekorasi.

export type AiViewMode = "webview" | "ecosystem";
export type EcosystemKind = "muse" | "native" | "api" | "cli" | "runtime";

export interface EcosystemInfo {
  available: boolean;
  kind: EcosystemKind | null;
  /** Kunci i18n alasan bila belum tersedia. */
  reason: string;
}

export interface AiViewSubject {
  providerId: string;
  extId?: string;
  lightweightChat?: boolean;
}

export function ecosystemFor(s: AiViewSubject): EcosystemInfo {
  if (s.extId?.startsWith("runtime-")) {
    return { available: true, kind: "runtime", reason: "" };
  }
  if (s.providerId === "api") return { available: true, kind: "api", reason: "" };
  if (s.providerId === "cli") return { available: true, kind: "cli", reason: "" };
  if (s.providerId === "muse") return { available: true, kind: "muse", reason: "" };
  if (["cue", "xiaodou", "dot", "hark"].includes(s.providerId)) {
    return { available: true, kind: "native", reason: "" };
  }
  return {
    available: false,
    kind: null,
    reason: "Ecosystem mode is not available yet for this AI. It only has the original website for now.",
  };
}

/** Mode bawaan mengikuti keadaan nyata: chat native aktif = Ekosistem. */
export function defaultViewMode(s: AiViewSubject): AiViewMode {
  if (!ecosystemFor(s).available) return "webview";
  if (s.extId) return "ecosystem";
  // Habis login langsung halaman chat Sinaps (vonis HP Amaan 24 Des):
  // provider berjalur native bawaan Ekosistem, WebView hanya pilihan tersimpan.
  if (["cue", "xiaodou", "muse", "hark", "dot"].includes(s.providerId)) return "ecosystem";
  return s.lightweightChat ? "ecosystem" : "webview";
}

export function parseViewModes(raw: string | null | undefined): Record<string, AiViewMode> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, AiViewMode> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "webview" || v === "ecosystem") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeViewModes(modes: Record<string, AiViewMode>): string {
  return JSON.stringify(modes);
}

/** Pilihan terakhir per AI; ekosistem tersimpan tidak memaksa mode palsu. */
export function resolveViewMode(
  key: string,
  stored: Record<string, AiViewMode>,
  s: AiViewSubject
): AiViewMode {
  const saved = stored[key];
  if (saved === "ecosystem" && !ecosystemFor(s).available) return "webview";
  return saved ?? defaultViewMode(s);
}
