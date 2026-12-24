// Composer interaktif kayak Muse (koreksi Amaan 24 Des 2026):
// diam/kosong tombolnya VN (mic), ngetik berubah tombol kirim panah,
// tombol + tambah file selalu ada di composer chat Sinaps.
export type ComposerAction = "vn" | "send";

export function composerAction(value: string, hasFiles = false): ComposerAction {
  return value.trim() || hasFiles ? "send" : "vn";
}

export const ICON_PLUS_FILE =
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;
export const ICON_MIC =
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`;
export const ICON_SEND_ARROW =
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>`;

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

/**
 * VN nyata: rekam suara -> teks masuk kotak pesan (lalu tombol berubah kirim).
 * Perangkat/WebView tanpa SpeechRecognition: onError jujur, tidak pura-pura merekam.
 * Mengembalikan fungsi stop, atau null bila tidak didukung.
 */
/**
 * VN jalur nyata: Android memakai SpeechRecognizer native (sinaps_voice_note),
 * desktop/WebView yang mendukung memakai Web Speech. Gagal = onError jujur.
 * Mengembalikan fungsi stop (native: layar VN punya tombol Batal sendiri).
 */
export function startVoiceNoteNative(opts: {
  lang: string;
  onText: (text: string) => void;
  onError: (msg?: string) => void;
  onEnd: () => void;
}): (() => void) | null {
  let done = false;
  import("./invoke-i18n").then(({ invoke }) => invoke<{ text: string; cancelled: boolean }>("sinaps_voice_note", { lang: opts.lang }))
    .then((r) => {
      if (done) return;
      done = true;
      if (!r.cancelled && r.text.trim()) opts.onText(r.text.trim());
      opts.onEnd();
    })
    .catch((e) => {
      if (done) return;
      // Bukan Android / native tidak tersedia: coba Web Speech, gagal baru jujur.
      const stop = startVoiceNote({
        lang: opts.lang,
        onText: opts.onText,
        onError: () => { if (!done) { done = true; opts.onError(String(e)); opts.onEnd(); } },
        onEnd: () => { if (!done) { done = true; opts.onEnd(); } },
      });
      if (!stop) { done = true; opts.onError(String(e)); opts.onEnd(); }
    });
  return () => { /* layar VN native dibatalkan dari tombol Batal di layarnya */ };
}

export function startVoiceNote(opts: {
  lang: string;
  onText: (text: string) => void;
  onError: () => void;
  onEnd: () => void;
}): (() => void) | null {
  const w = window as unknown as Record<string, unknown>;
  const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as
    | (new () => SpeechRecognitionLike)
    | undefined;
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = opts.lang;
  rec.interimResults = false;
  rec.continuous = false;
  rec.onresult = (ev) => {
    const text = ev.results[0]?.[0]?.transcript?.trim();
    if (text) opts.onText(text);
  };
  rec.onerror = () => opts.onError();
  rec.onend = () => opts.onEnd();
  try {
    rec.start();
  } catch {
    return null;
  }
  return () => {
    try { rec.stop(); } catch { /* sudah berhenti */ }
  };
}

/** Pasang morph VN<->kirim pada sepasang tombol mengikuti isi textarea. */
export function bindComposerMorph(
  input: HTMLTextAreaElement | null,
  vnBtn: HTMLElement | null,
  sendBtn: HTMLElement | null,
  hasFiles: () => boolean = () => false,
): void {
  if (!input || !vnBtn || !sendBtn) return;
  const apply = () => {
    const act = composerAction(input.value, hasFiles());
    vnBtn.hidden = act !== "vn";
    sendBtn.hidden = act !== "send";
  };
  input.addEventListener("input", apply);
  apply();
}
