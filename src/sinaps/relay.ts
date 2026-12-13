// Sinaps Hub Gelombang O: Kendalikan lewat relay Cloudflare Worker (tanpa Tailscale).
// Bagian murni (tanpa DOM/Tauri) supaya bisa diuji di scripts/tests: bentuk alamat relay,
// pemetaan kode galat Rust (RELAY_*) dan pemeriksaan kelengkapan pengaturan sebelum menyambung.
// Sambungan WSS-nya sendiri di Rust (sinaps_relay.rs); token perangkat datang dari brankas PIN
// dan hanya diteruskan ke Rust saat sinaps_adb_connect, tidak disimpan di frontend.

/** Konfigurasi relay yang diteruskan ke Rust per sambungan (workerUrl + token perangkat). */
export interface RelayTarget {
  workerUrl: string;
  token: string;
}

/** Id mesin relay: huruf/angka/titik/garis bawah/strip, 1..64 (sama dengan validasi Rust). */
export const RELAY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function validRelayId(value: string): boolean {
  return RELAY_ID_RE.test(value.trim());
}

/** Alamat khusus yang dimengerti Rust: `relay:<machineId>`. */
export function relayAddress(machineId: string): string {
  return `relay:${machineId.trim()}`;
}

export function isRelayAddress(address: string): boolean {
  return address.startsWith("relay:") && validRelayId(address.slice("relay:".length));
}

export type RelayErrorKind =
  | "offline"
  | "unauthorized"
  | "busy"
  | "quota"
  | "closed"
  | "not-configured"
  | "tls-unsupported";

/**
 * Kode galat relay dari Rust → jenis untuk pesan manusiawi. Kode dicari di seluruh teks karena
 * galat di tengah sesi adb terbungkus, mis. "ADB_IO: RELAY_CLOSED".
 */
export function relayErrorKind(raw: unknown): RelayErrorKind | null {
  const text = raw instanceof Error ? raw.message : String(raw);
  if (text.includes("RELAY_AGENT_OFFLINE")) return "offline";
  if (text.includes("RELAY_UNAUTHORIZED")) return "unauthorized";
  if (text.includes("RELAY_BUSY")) return "busy";
  if (text.includes("RELAY_QUOTA")) return "quota";
  if (text.includes("RELAY_NOT_CONFIGURED")) return "not-configured";
  if (text.includes("RELAY_TLS_UNSUPPORTED")) return "tls-unsupported";
  if (text.includes("RELAY_CLOSED")) return "closed";
  return null;
}

export type RelaySetupProblem = "no-worker" | "vault-locked" | "no-token" | null;

/**
 * Apa yang kurang sebelum Kendalikan lewat relay bisa jalan: alamat Worker kantor
 * (officeServer.cloudflareUrl), brankas PIN terbuka, token perangkat tersimpan di brankas.
 */
export function relaySetupProblem(
  workerUrl: string | null,
  vaultIsUnlocked: boolean,
  token: string | null
): RelaySetupProblem {
  if (!workerUrl) return "no-worker";
  if (!vaultIsUnlocked) return "vault-locked";
  if (!token) return "no-token";
  return null;
}
