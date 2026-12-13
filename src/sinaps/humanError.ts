// Gelombang N: kenali galat jaringan mentah (reqwest/backend) dan alamat mesin,
// supaya UI menampilkan saran manusiawi, bukan "error sending request".
// Modul murni tanpa i18n: hub.ts yang memilih teks id/en dari jenisnya.

const NETWORK_PATTERNS = [
  "error sending request",
  "failed to fetch",
  "network error",
  "networkerror",
  "connection refused",
  "connection reset",
  "connection closed",
  "connection aborted",
  "timed out",
  "timeout",
  "dns error",
  "failed to lookup address",
  "name or service not known",
  "nodename nor servname",
  "network is unreachable",
  "no route to host",
  "host is unreachable",
  "broken pipe",
  "unexpected eof",
  "error reading a body",
  "read failed",
  "request failed",
  "offline",
];

/** True bila teks galat kelihatan seperti putus jaringan, bukan galat server/auth/RLS. */
export function isNetworkErrorText(text: string): boolean {
  const s = text.toLowerCase();
  // Galat HTTP dari server (status + isi) bukan galat jaringan walau ada kata "request".
  if (/http\s*\d{3}/.test(s) || s.includes("row-level security") || s.includes("permission denied")) return false;
  return NETWORK_PATTERNS.some((p) => s.includes(p));
}

export type MachineHintKind = "tailnet-no-port" | "tailnet" | "no-port" | "general";

/** Jenis saran untuk Cek koneksi mesin yang gagal, dari alamat yang disimpan pengguna. */
export function machineHintKind(address: string): MachineHintKind {
  const raw = address.trim();
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  let host = "";
  let hasPort = false;
  try {
    const u = new URL(withScheme);
    host = u.hostname.toLowerCase();
    hasPort = u.port !== "";
  } catch {
    // Alamat tidak terbaca sebagai URL: tebak port dari ":angka" di ujung.
    hasPort = /:\d{1,5}(\/|$)/.test(raw);
    host = raw.replace(/^https?:\/\//i, "").split(/[/:]/)[0].toLowerCase();
  }
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  const tailnet = (m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127) || host.endsWith(".ts.net");
  if (tailnet) return hasPort ? "tailnet" : "tailnet-no-port";
  return hasPort ? "general" : "no-port";
}
