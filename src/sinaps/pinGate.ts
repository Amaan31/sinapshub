// Sinaps Hub Gelombang I: PIN untuk kartu persetujuan perintah mesin berbahaya diperiksa di backend.
// Frontend hanya meminta PIN lalu mengirimnya ke `sinaps_approval_pin_confirm`; backend yang memutuskan
// (salah 5x → terkunci 60 detik, tahan restart) dan mengikat PIN ke kartu + mesin + perintah persis.
//
// Gelombang V (laporan Amaan 17 Des 2026): prompt PIN dulu `window.prompt` — tampil plaintext dan
// keyboard huruf. Sekarang dialog sendiri: masked, keyboard angka. Brankas yang sudah terbuka tidak
// meminta PIN lagi untuk kunci ADB (PIN sesi dipakai diam-diam), dan catatan PIN backend yang beda
// dari PIN brankas diperbaiki otomatis alih-alih ditolak menyesatkan sebagai "PIN salah".
import { invoke } from "./invoke-i18n";
import { escapeHtml, t, tHtml } from "../i18n";
import { hasPin, vaultSessionPin, verifyPin } from "./store";
import { adbUnlockAction, adbUnlockErrorKind } from "./pinGateLogic";

export function pinGateErrorText(e: unknown): string {
  const msg = String(e);
  if (msg.includes("MCPM_PIN_LOCKED")) return t("Too many wrong PINs. Wait a minute and try again.");
  if (msg.includes("MCPM_PIN_WRONG")) return t("Wrong PIN");
  if (msg.includes("MCPM_PIN_NOT_SET")) return t("Set a 6-digit PIN in Security first.");
  if (msg.includes("PIN_GATE_UNKNOWN")) return t("This approval card has already ended.");
  return msg;
}

/**
 * Dialog PIN masked dengan keyboard angka (pengganti window.prompt yang plaintext).
 * null = dibatalkan. `label` menjelaskan PIN apa yang diminta (mis. PIN brankas yang sama).
 */
export function promptPin(reason: string, label?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const el = document.createElement("div");
    el.className = "sx-pin-overlay";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.innerHTML = `
      <form class="sx-pin-card">
        <div class="sx-pin-reason">${escapeHtml(reason)}</div>
        <label class="sx-pin-label" for="sx-pin-input">${escapeHtml(label ?? t("Enter your 6-digit PIN"))}</label>
        <input id="sx-pin-input" class="sx-input sx-pin-input" type="password" inputmode="numeric"
          autocomplete="current-password" pattern="[0-9]*" maxlength="6" aria-label="${tHtml("6-digit PIN")}"/>
        <div class="sx-row sx-end">
          <button type="button" class="sx-btn" data-pin="cancel">${tHtml("Cancel")}</button>
          <button type="submit" class="sx-btn sx-primary" data-pin="ok">${tHtml("Unlock")}</button>
        </div>
      </form>`;
    document.body.appendChild(el);
    const input = el.querySelector<HTMLInputElement>(".sx-pin-input");
    const done = (value: string | null) => {
      el.remove();
      document.removeEventListener("keydown", onKey);
      resolve(value);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") done(null);
    };
    document.addEventListener("keydown", onKey);
    el.addEventListener("click", (ev) => {
      if (ev.target === el) done(null);
      const b = (ev.target as HTMLElement).closest<HTMLElement>("[data-pin]");
      if (b?.dataset.pin === "cancel") done(null);
    });
    el.querySelector("form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      done(input?.value ?? "");
    });
    input?.focus();
  });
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
  const pin = (await promptPin(summary.slice(0, 300))) ?? "";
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
 * Buka kunci ADB dengan PIN yang sudah terbukti benar untuk brankas frontend (PIN sesi saat
 * brankas terbuka, atau PIN ketikan yang lolos verifyPin). Backend belum punya catatan → TOFU.
 * Backend menolak PIN yang terbukti benar = catatan backend beda (sinkron lama gagal diam-diam)
 * → perbaiki catatan backend ke PIN brankas, lalu ulangi. Kunci ADB yang dibungkus PIN lain
 * tetap gagal sebagai ADB_KEY_PIN_MISMATCH dan tidak disentuh.
 */
async function unlockAdbWithProvenPin(pin: string): Promise<void> {
  try {
    await invoke<AdbKeyStatus>("sinaps_adb_unlock", { pin });
    return;
  } catch (e) {
    const kind = adbUnlockErrorKind(String(e));
    if (kind === "not-set") {
      await invoke<boolean>("sinaps_mcpm_pin_sync", { pin, oldPin: null });
    } else if (kind === "wrong") {
      await invoke<boolean>("sinaps_mcpm_pin_repair", { pin });
    } else {
      throw e;
    }
  }
  await invoke<AdbKeyStatus>("sinaps_adb_unlock", { pin });
}

/**
 * Gelombang I: kunci adb app ada di brankas PIN (Rust). Sebelum Kendalikan/ukur/agen adb, brankas
 * kunci adb harus dibuka. Gelombang V: bila brankas frontend sudah terbuka, PIN sesi membuka kunci
 * ADB diam-diam — tidak ada prompt kedua dalam sesi yang sama. Prompt hanya bila brankas terkunci.
 * true = terbuka (atau sudah terbuka).
 */
export async function ensureAdbUnlocked(reason: string, flash: (msg: string) => void): Promise<boolean> {
  let st: AdbKeyStatus;
  try {
    st = await invoke<AdbKeyStatus>("sinaps_adb_key_status");
  } catch (e) {
    flash(String(e));
    return false;
  }
  const action = adbUnlockAction({ locked: st.locked, vaultUnlocked: vaultSessionPin() !== null, hasPin: hasPin() });
  if (action === "already") return true;
  if (action === "no-pin") {
    flash(t("Set a 6-digit PIN in Security first: the ADB key is kept in the PIN vault."));
    return false;
  }
  if (action === "session") {
    try {
      await unlockAdbWithProvenPin(vaultSessionPin() as string);
      return true;
    } catch (e) {
      flash(adbVaultErrorText(e));
      return false;
    }
  }
  const pin =
    (await promptPin(reason, t("The ADB key is locked in the PIN vault. Enter the same 6-digit vault PIN to unlock it."))) ?? "";
  if (!pin) return false;
  // Periksa ke catatan brankas dulu: PIN yang salah berhenti di sini tanpa membakar jatah
  // salah-5x backend, dan PIN yang benar tapi ditolak backend berarti catatan backend beda.
  if (!(await verifyPin(pin))) {
    flash(t("Wrong PIN. This is the same PIN that opens the vault in Security."));
    return false;
  }
  try {
    await unlockAdbWithProvenPin(pin);
    return true;
  } catch (e) {
    flash(adbVaultErrorText(e));
    return false;
  }
}

export function adbVaultErrorText(e: unknown): string {
  const msg = String(e);
  switch (adbUnlockErrorKind(msg)) {
    case "key-mismatch":
      return t("The ADB key was locked with a different PIN than the vault PIN. The key itself was not changed. To recover, reset the ADB key in Devices; every device will ask you to allow the new key again. Nothing else is deleted.");
    case "key-damaged":
      return t("The saved ADB key cannot be opened (damaged, or the app's secret key file changed). Reset the ADB key in Devices; every device will ask you to allow the new key again. Nothing else is deleted.");
    case "wrong":
      return t("The backend PIN record does not match the vault PIN and could not be repaired. Change the PIN in Security to re-sync it, then try again.");
    default:
      break;
  }
  if (msg.includes("ADB_KEY_MIGRATE")) return t("Moving the old ADB key into the PIN vault failed; the old key was kept. Try again.");
  return pinGateErrorText(e);
}
