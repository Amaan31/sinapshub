// Sinaps Hub Gelombang L: status sesi Muse di kartu akun (cek sesi, bangunkan VM, keepalive).
// Pemeriksaan berjalan di WebView akun itu sendiri (lihat src-tauri/src/sinaps_session_check.rs).
// Modul murni (tanpa impor i18n) supaya bisa dites di Node; penerjemah `t` dikirim pemanggil.
export type Tr = (key: string) => string;

function escapeHtml(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export interface SessionStatus {
  state: string;
  checkedAtMs: number;
  vmState?: string | null;
  woke?: boolean;
  renewedAtMs?: number | null;
  detail?: string | null;
  trigger?: string;
}

export interface SessionAccountEntry {
  last?: SessionStatus | null;
  lastKeepaliveS?: number | null;
  lastOk?: boolean | null;
  keepalive: boolean;
}

export interface SessionStore {
  accounts: Record<string, SessionAccountEntry>;
}

/** Kunci akun sama dengan Rust `account_ref`. */
export function sessionKey(providerId: string, uuid: string): string {
  return `${providerId}:${uuid}`;
}

/** Teks status sesi (sudah diterjemahkan). */
export function sessionStateText(st: SessionStatus | null | undefined, t: Tr): string {
  if (!st) return t("Not checked yet");
  switch (st.state) {
    case "ok":
      return t("Signed in");
    case "loggedOut":
      return t("Signed out");
    case "denied":
      return t("Access denied");
    case "noWorkspace":
      return st.detail ? `${t("No workspace yet")} (${st.detail})` : t("No workspace yet");
    case "unconfirmed":
      return t("Not confirmed (the page did not answer as expected)");
    case "notOpen":
      return t("Waiting for the account to be open");
    case "notMusePage":
      return t("The account is not on a Muse page right now");
    default:
      return st.detail ? `${t("Check failed")}: ${detailText(st.detail, t)}` : t("Check failed");
  }
}

function detailText(d: string, t: Tr): string {
  if (d === "SESSION_CHECK_TIMEOUT") return t("the page did not answer in time");
  if (d === "SESSION_EVAL_FAILED") return t("could not run the check in the account page");
  return d;
}

/** Teks status VM. */
export function vmStateText(st: SessionStatus | null | undefined, t: Tr): string {
  if (!st || st.state !== "ok") return "-";
  const vm = (st.vmState ?? "").toUpperCase();
  let base: string;
  if (vm === "RUNNING") base = t("Awake");
  else if (vm === "STOPPED" || vm === "SUSPENDED" || vm === "HIBERNATED") base = t("Asleep");
  else if (vm === "STARTING" || vm === "RESUMING" || vm === "PROVISIONING") base = t("Waking up");
  else if (vm === "DISABLED") base = t("Disabled by Muse");
  else base = vm ? vm : t("unknown");
  if (st.detail === "VM_NOT_RUNNING_YET") base = `${base} (${t("not awake yet, try again")})`;
  else if (st.woke) base = `${base} (${t("woken by this check")})`;
  return base;
}

export function sessionDot(st: SessionStatus | null | undefined): "ok" | "bad" | "off" {
  if (!st) return "off";
  if (st.state === "ok") return "ok";
  if (st.state === "loggedOut" || st.state === "denied" || st.state === "error") return "bad";
  return "off";
}

/** Bagian kartu akun Muse. `busy` = sedang dicek. `fmt` memformat waktu. */
export function sessionCardHtml(
  providerId: string,
  key: string,
  entry: SessionAccountEntry | undefined,
  busy: boolean,
  fmt: (ms: number | null | undefined) => string,
  t: Tr
): string {
  const tHtml = (key: string) => escapeHtml(t(key));
  if (providerId !== "muse") return "";
  const st = entry?.last ?? null;
  const on = entry ? entry.keepalive : true;
  const k = escapeHtml(key);
  const renewed = entry?.lastKeepaliveS ? entry.lastKeepaliveS * 1000 : null;
  return `<div class="sx-session" data-session="${k}">
    <dl class="sx-kv">
      <dt>${tHtml("Muse session")}</dt><dd><span class="sx-dot ${sessionDot(st)}"></span> ${escapeHtml(sessionStateText(st, t))}</dd>
      <dt>${tHtml("VM")}</dt><dd>${escapeHtml(vmStateText(st, t))}</dd>
      <dt>${tHtml("Last checked")}</dt><dd>${escapeHtml(st ? fmt(st.checkedAtMs) : "-")}</dd>
      <dt>${tHtml("Last renewed")}</dt><dd>${escapeHtml(renewed ? fmt(renewed) : "-")}</dd>
    </dl>
    <div class="sx-row">
      <button class="sx-btn" data-act="session-check" data-key="${k}" ${busy ? "disabled" : ""}>${busy ? tHtml("Checking…") : tHtml("Check session")}</button>
      <button class="sx-btn" data-act="session-wake" data-key="${k}" ${busy ? "disabled" : ""}>${tHtml("Wake VM")}</button>
    </div>
    <label class="sx-check"><input type="checkbox" data-session-keepalive="${k}" ${on ? "checked" : ""}/> <span>${tHtml("Keep the session alive (renew the cookie automatically)")}</span></label>
  </div>`;
}
