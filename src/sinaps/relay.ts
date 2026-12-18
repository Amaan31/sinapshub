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

/**
 * Id mesin relay, sama persis dengan validasi Worker (`isMachineId`) dan Rust:
 * huruf kecil/angka/strip, diawali huruf/angka, maks 32. Id di luar pola ini pasti
 * ditolak Worker HTTP 400, jadi ditolak jelas di app sebelum menyambung.
 */
export const RELAY_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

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

/**
 * Detail galat relay apa adanya untuk ditampilkan sesudah pesan manusiawi, mis.
 * "RELAY_UNAUTHORIZED: HTTP 401 unauthorized". Tanpa ini UI membuang kode/sebab
 * dari Worker dan pengguna hanya melihat pesan umum (Gelombang W).
 */
export function relayErrorDetail(raw: unknown): string | null {
  const text = raw instanceof Error ? raw.message : String(raw);
  const m = /RELAY_[A-Z_]+(?::[^\n]*)?/.exec(text);
  return m ? m[0].trim() : null;
}

/** Batas keras tahap menyambung (ms): preflight HTTPS, lalu invoke connect utuh. */
export const RELAY_PREFLIGHT_TIMEOUT_MS = 12_000;
export const RELAY_CONNECT_TIMEOUT_MS = 100_000;

/**
 * Timeout keras di frontend: promise yang menggantung (mis. invoke Rust yang task-nya
 * panic sehingga callback tidak pernah dipanggil) tetap berakhir dengan galat jelas.
 */
export function withHardTimeout<T>(promise: Promise<T>, ms: number, makeError: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(makeError()), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

export type RelayPreflightState = "online" | "agent-offline" | "unauthorized" | "error";

export interface RelayPreflight {
  state: RelayPreflightState;
  httpStatus: number;
  /** Kode galat Worker apa adanya (`error` di body), bila ada. */
  errorCode: string | null;
  /** Pesan Worker apa adanya (`message` di body), bila ada. */
  message: string | null;
}

/**
 * Hasil preflight `GET /v1/relay/status?machine=<id>` memakai token brankas, sebelum
 * layar hitam Kendalikan: membuktikan token diterima Worker dan agen online, atau
 * gagal jelas dengan kode HTTP + sebab Worker (Gelombang W).
 */
export function parseRelayPreflight(httpStatus: number, bodyText: string): RelayPreflight {
  let body: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(bodyText);
    if (v && typeof v === "object") body = v as Record<string, unknown>;
  } catch {
    body = null;
  }
  const errorCode = typeof body?.error === "string" ? body.error : null;
  const message = typeof body?.message === "string" ? body.message : null;
  if (httpStatus === 401 || httpStatus === 403) {
    return { state: "unauthorized", httpStatus, errorCode, message };
  }
  if (httpStatus === 200 && body?.ok === true) {
    // appOnline tidak menghalangi: soket WSS dipertahankan Rust antar percobaan
    // (sering sesi sendiri, RELAY_BUSY 18 Des 2026) dan Worker mengambil alih
    // sesi app lama pemilik yang sama saat sambungan baru masuk.
    if (body.agentOnline === true) return { state: "online", httpStatus, errorCode, message };
    return { state: "agent-offline", httpStatus, errorCode, message };
  }
  return { state: "error", httpStatus, errorCode, message };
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
