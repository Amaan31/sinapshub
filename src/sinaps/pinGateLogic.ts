// Sinaps Hub Gelombang V: logika murni gerbang PIN kunci ADB (tanpa DOM/Tauri, bisa diuji node).
//
// Sebab laporan 17 Des 2026: banner "Brankas terbuka" tetapi Kendalikan tetap meminta PIN dan
// menolaknya "PIN salah". Ada dua catatan PIN yang bisa berpisah: catatan frontend (brankas
// WebView, yang membuka banner itu) dan catatan backend Rust (sinaps_mcp_machines, yang memeriksa
// PIN untuk kunci ADB). Sinkronisasi backend hanya terjadi saat PIN dibuat/diganti dan kegagalannya
// dulu hanya console.warn, jadi keduanya bisa beda diam-diam. PIN yang benar untuk brankas lalu
// ditolak backend sebagai "PIN salah" — menyesatkan, karena PIN-nya tidak salah.

export type AdbUnlockAction = "already" | "session" | "prompt" | "no-pin";

/** Apa yang dilakukan sebelum Kendalikan/ukur/agen adb membuka kunci ADB. */
export function adbUnlockAction(state: { locked: boolean; vaultUnlocked: boolean; hasPin: boolean }): AdbUnlockAction {
  if (!state.locked) return "already";
  // Brankas sudah terbuka di sesi ini: PIN sesi yang sama membuka kunci ADB, jangan tanya lagi.
  if (state.vaultUnlocked) return "session";
  if (!state.hasPin) return "no-pin";
  return "prompt";
}

export type AdbUnlockErrorKind = "wrong" | "not-set" | "key-mismatch" | "locked-out" | "key-damaged" | "other";

/** Bedakan galat buka kunci ADB supaya pesannya tidak semua jadi "PIN salah". */
export function adbUnlockErrorKind(msg: string): AdbUnlockErrorKind {
  if (msg.includes("ADB_KEY_PIN_MISMATCH")) return "key-mismatch";
  if (msg.includes("MCPM_PIN_NOT_SET")) return "not-set";
  if (msg.includes("MCPM_PIN_LOCKED")) return "locked-out";
  if (msg.includes("MCPM_PIN_WRONG")) return "wrong";
  if (msg.includes("ADB_KEY_INVALID") || msg.includes("ADB_KEY_LOCKED")) return "key-damaged";
  return "other";
}
