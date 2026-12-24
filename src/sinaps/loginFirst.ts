// Login per provider jadi bawaan tambah akun (permintaan Amaan 23 Des 2026 15:30 WIB,
// ditegaskan 15:31: "opsi default pake login, nanti kalau pengen mau pake cookies ada
// tombol pakai cookies di bawah formulir login").
//
// Audit sebelumnya: tambah akun sebenarnya sudah bisa login manual sesudah akun dibuat
// (cookie kosong = "创建后手动登录"), tetapi formulirnya menonjolkan impor cookie
// sehingga terlihat wajib cookie. Sekarang login yang utama: akun dibuat lalu halaman
// login resmi provider dibuka di WebView terisolasi per akun, sesi tertangkap otomatis
// di cookie jar akun itu. Password tidak pernah disimpan app. Impor cookie manual
// tetap ada di bawah tombol "Pakai cookies" sebagai cadangan (mis. SSO Google yang
// kadang menolak WebView). Provider API/CLI tetap key/binary, tidak dipaksa login web.

export type ProviderLoginMethod = "web" | "sms-qr" | "key";

export interface ProviderLogin {
  method: ProviderLoginMethod;
  /** Halaman login resmi provider (kosong untuk API/CLI). */
  loginUrl: string;
  /** Catatan jujur batas login provider ini, kosong bila tidak ada. */
  note: string;
}

const GOOGLE_SSO_NOTE =
  "Login Google dicoba di dalam app. Kalau Google tetap menolak, browser sistem dibuka sebagai fallback, sesinya tidak otomatis pindah, dan sesi app resmi provider juga tidak bisa dipindah ke Sinaps. Jalan masuknya email provider atau tombol Pakai cookies di bawah.";
const SMS_QR_NOTE = "Provider ini login pakai SMS/QR di halaman resminya, bukan email-password.";

const LOGIN_URLS: Record<string, { url: string; note?: string; method?: ProviderLoginMethod }> = {
  muse: { url: "https://muse.ai/" },
  instinct: { url: "https://app.instinct.com/" },
  chatgpt: { url: "https://chatgpt.com/auth/login", note: GOOGLE_SSO_NOTE },
  gemini: { url: "https://gemini.google.com/app", note: GOOGLE_SSO_NOTE },
  claude: { url: "https://claude.ai/login", note: GOOGLE_SSO_NOTE },
  deepseek: { url: "https://chat.deepseek.com/sign_in" },
  perplexity: { url: "https://www.perplexity.ai/" },
  kimi: { url: "https://www.kimi.com/" },
  qwen: { url: "https://chat.qwen.ai/" },
  copilot: { url: "https://copilot.microsoft.com/" },
  metaai: { url: "https://www.meta.ai/" },
  mistral: { url: "https://chat.mistral.ai/" },
  grokweb: { url: "https://grok.com/" },
  grok: { url: "https://x.com/i/flow/login" },
  zai: { url: "https://chat.z.ai/" },
  poe: { url: "https://poe.com/login" },
  hark: { url: "https://app.hark.com/" },
  cue: { url: "https://cue.im/login" },
  dot: { url: "https://chatgpt.com/dots", note: GOOGLE_SSO_NOTE },
  xiaodou: { url: "https://www.doubao.com/", note: SMS_QR_NOTE, method: "sms-qr" },
};

export function providerLogin(providerId: string, entryUrl = ""): ProviderLogin {
  if (providerId === "api" || providerId === "cli") {
    return { method: "key", loginUrl: "", note: "Provider API/CLI memakai key/binary, bukan login web." };
  }
  const known = LOGIN_URLS[providerId];
  if (known) return { method: known.method ?? "web", loginUrl: known.url, note: known.note ?? "" };
  // Provider custom: halaman masuknya URL situsnya sendiri.
  return { method: "web", loginUrl: entryUrl, note: "" };
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/**
 * Layar login provider (koreksi Amaan 24 Des 2026): tambah akun mukanya
 * login provider itu sendiri, kurang lebih sama login aslinya, bukan
 * formulir generik Sinaps. Tombol utama membuka halaman login resmi
 * provider di WebView akun itu; nama sesudah login/dari akun.
 * "Pakai cookies" cadangan kecil di bawahnya.
 */
export function loginFirstHtml(opts: {
  providerId: string;
  providerName: string;
  entryUrl?: string;
  cookieOpen: boolean;
  cookieDraft?: string;
  saving?: boolean;
  logoHtml?: string;
}): string {
  const login = providerLogin(opts.providerId, opts.entryUrl ?? "");
  const name = esc(opts.providerName);
  const disabled = opts.saving ? "disabled" : "";
  if (login.method === "key") {
    return `<div class="login-first-box"><div class="modal-desc">${esc(login.note)}</div></div>`;
  }
  const cookieSection = opts.cookieOpen
    ? `
      <div class="cookie-import-section">
        <label class="modal-desc" for="modal-cookie-import-input">Impor cookie (cadangan)</label>
        <textarea id="modal-cookie-import-input" class="modal-textarea compact-cookie-textarea" rows="3" placeholder="Tempel Cookie header (a=1; b=2), Netscape cookies.txt, atau JSON ekspor browser..." ${disabled}>${esc(opts.cookieDraft ?? "")}</textarea>
        <div class="modal-hint">Cookie masuk ke profil terisolasi akun ini saja. Kosongkan kalau mau login biasa.</div>
      </div>`
    : "";
  const logo = opts.logoHtml ?? `<span class="provider-login-initial" aria-hidden="true">${esc(Array.from(opts.providerName.trim())[0]?.toUpperCase() || "A")}</span>`;
  return `
    <div class="provider-login" data-provider="${esc(opts.providerId)}">
      <div class="provider-login-logo">${logo}</div>
      <div class="provider-login-title">Login ${name}</div>
      <p class="provider-login-sub">Halaman login resmi ${name} dibuka di dalam app, sesinya tersimpan untuk akun ini saja. Password tidak disimpan app.${login.note ? ` ${esc(login.note)}` : ""}</p>
      <button id="modal-use-cookies-btn" class="provider-login-cookies" type="button" aria-expanded="${opts.cookieOpen ? "true" : "false"}" ${disabled}>${opts.cookieOpen ? "Sembunyikan cookies" : "Pakai cookies"}</button>
      ${cookieSection}
    </div>`;
}
