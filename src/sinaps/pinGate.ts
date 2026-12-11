// Sinaps Hub Gelombang I: PIN untuk kartu persetujuan perintah mesin berbahaya diperiksa di backend.
// Frontend hanya meminta PIN lalu mengirimnya ke `sinaps_approval_pin_confirm`; backend yang memutuskan
// (salah 5x → terkunci 60 detik, tahan restart) dan mengikat PIN ke kartu + mesin + perintah persis.
import { invoke } from "./invoke-i18n";
import { t } from "../i18n";
import { hasPin, verifyPin } from "./store";

export function pinGateErrorText(e: unknown): string {
  const msg = String(e);
  if (msg.includes("MCPM_PIN_LOCKED")) return t("Too many wrong PINs. Wait a minute and try again.");
  if (msg.includes("MCPM_PIN_WRONG")) return t("Wrong PIN");
  if (msg.includes("MCPM_PIN_NOT_SET")) return t("Set a 6-digit PIN in Security first.");
  if (msg.includes("PIN_GATE_UNKNOWN")) return t("This approval card has already ended.");
  return msg;
}

/**
 * Dipanggil sebelum mengirim jawaban "izinkan" untuk kartu `approvalId`. Bila backend tidak meminta
 * PIN untuk kartu ini → true tanpa bertanya. Bila meminta → tanya PIN dan periksa di backend.
 * false = jangan kirim jawaban (PIN batal/salah/terkunci; pesan lewat `flash`).
 */
export async function confirmApprovalPin(
  approvalId: string,
  summary: string,
  flash: (msg: string) => void
): Promise<boolean> {
  if (!approvalId) return true;
  let required = false;
  try {
    required = await invoke<boolean>("sinaps_approval_pin_required", { approvalId });
  } catch {
    required = false;
  }
  if (!required) return true;
  if (!hasPin()) {
    flash(t("Set a 6-digit PIN in Security first: dangerous commands always need the PIN."));
    return false;
  }
  const pin = window.prompt(`${summary.slice(0, 300)}\n${t("Enter your 6-digit PIN")}`) ?? "";
  if (!pin) return false;
  try {
    await invoke<boolean>("sinaps_approval_pin_confirm", { approvalId, pin });
    return true;
  } catch (e) {
    // PIN dari versi lama hanya ada di frontend: daftarkan sekali ke backend (TOFU), lalu ulangi.
    if (String(e).includes("MCPM_PIN_NOT_SET") && (await verifyPin(pin))) {
      try {
        await invoke<boolean>("sinaps_mcpm_pin_sync", { pin, oldPin: null });
        await invoke<boolean>("sinaps_approval_pin_confirm", { approvalId, pin });
        return true;
      } catch (e2) {
        flash(pinGateErrorText(e2));
        return false;
      }
    }
    flash(pinGateErrorText(e));
    return false;
  }
}

export interface AdbKeyStatus {
  exists: boolean;
  fingerprint: string | null;
  error: string | null;
  locked: boolean;
  legacy: boolean;
}

/**
 * Gelombang I: kunci adb app ada di brankas PIN (Rust). Sebelum Kendalikan/ukur/agen adb, brankas
 * kunci adb harus dibuka dengan PIN (diperiksa backend). true = terbuka (atau sudah terbuka).
 */
export async function ensureAdbUnlocked(reason: string, flash: (msg: string) => void): Promise<boolean> {
  let st: AdbKeyStatus;
  try {
    st = await invoke<AdbKeyStatus>("sinaps_adb_key_status");
  } catch (e) {
    flash(String(e));
    return false;
  }
  if (!st.locked) return true;
  if (!hasPin()) {
    flash(t("Set a 6-digit PIN in Security first: the ADB key is kept in the PIN vault."));
    return false;
  }
  const pin = window.prompt(`${reason}\n${t("The ADB key is locked in the PIN vault. Enter your 6-digit PIN to unlock it.")}`) ?? "";
  if (!pin) return false;
  try {
    await invoke<AdbKeyStatus>("sinaps_adb_unlock", { pin });
    return true;
  } catch (e) {
    if (String(e).includes("MCPM_PIN_NOT_SET") && (await verifyPin(pin))) {
      try {
        await invoke<boolean>("sinaps_mcpm_pin_sync", { pin, oldPin: null });
        await invoke<AdbKeyStatus>("sinaps_adb_unlock", { pin });
        return true;
      } catch (e2) {
        flash(adbVaultErrorText(e2));
        return false;
      }
    }
    flash(adbVaultErrorText(e));
    return false;
  }
}

export function adbVaultErrorText(e: unknown): string {
  const msg = String(e);
  if (msg.includes("ADB_KEY_PIN_MISMATCH")) return t("The ADB key was locked with a different PIN. If you changed the PIN and the ADB key could not be re-locked, reset the ADB key in Devices.");
  if (msg.includes("ADB_KEY_MIGRATE")) return t("Moving the old ADB key into the PIN vault failed; the old key was kept. Try again.");
  return pinGateErrorText(e);
}
