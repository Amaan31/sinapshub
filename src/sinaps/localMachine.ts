// Sinaps Hub Gelombang H: "HP ini / PC ini" sebagai mesin + preset "Termux di HP ini".
// Fungsi murni pembuat HTML/teks supaya perubahan di hub.ts tetap kecil (pekerja lain juga menyentuh
// tab Perangkat). Perilaku (kunci sementara, log perintah, Hentikan, centang agen) memakai mekanisme
// Gelombang G yang sudah ada; di sini hanya tampilan & teks.
import { escapeHtml, t, tHtml } from "../i18n";

/** Port sshd bawaan Termux (paket openssh Termux). */
export const TERMUX_SSH_PORT = 8022;
/** Termux menerima nama user apa pun (patch auth.c openssh Termux memakai user saat ini). */
export const TERMUX_SSH_USER = "termux";
export const TERMUX_SSH_ADDR = `127.0.0.1:${TERMUX_SSH_PORT}`;

export interface TermuxStatus {
  termuxInstalled: boolean;
  termuxPermission: boolean;
  sent?: boolean;
}

/** Nama bawaan mesin lokal sesuai platform. */
export function localMachineName(platform: string): string {
  return platform === "android" || platform === "ios" ? t("This phone") : t("This PC");
}

/** Langkah salin untuk Termux. Kunci publik app disisipkan bila sudah ada (bukan kunci privat). */
export function termuxGuideText(publicKey: string): string {
  const key = publicKey.trim() || "<" + t("paste this app's public SSH key here") + ">";
  return [
    "# " + t("Run in Termux (one time):"),
    "pkg install -y openssh",
    "mkdir -p ~/.ssh && chmod 700 ~/.ssh",
    `echo '${key.replace(/'/g, "")}' >> ~/.ssh/authorized_keys`,
    "chmod 600 ~/.ssh/authorized_keys",
    "sshd",
    "# " + t("Optional, for the \"Start sshd in Termux\" button:"),
    "mkdir -p ~/.termux && echo 'allow-external-apps=true' >> ~/.termux/termux.properties",
    "termux-reload-settings",
    "# " + t("Ubuntu inside Termux (for CLIs such as OpenCode):"),
    "pkg install -y proot-distro && proot-distro install ubuntu",
  ].join("\n");
}

/** Ringkasan perbandingan opsi (a)/(b)/(c), ditampilkan di kartu. */
export function localOptionsHtml(): string {
  return `<details class="sx-muted"><summary>${tHtml("Which option? (comparison)")}</summary>
    <ul class="sx-list">
      <li><b>${tHtml("Built-in shell")}</b>: ${tHtml("works without installing anything, but only has basic Android commands (toybox: ls, cat, ps…). No apt, Python or Node. Runs inside this app's own folder.")}</li>
      <li><b>${tHtml("Termux")}</b>: ${tHtml("full Linux packages (pkg), and Ubuntu through proot-distro, so CLIs such as OpenCode can run. Needs Termux installed and its sshd on; the app connects over SSH to 127.0.0.1:8022 with its own SSH key.")}</li>
      <li><b>${tHtml("Ubuntu bundled in this app")}</b>: ${tHtml("not built. Android 10+ forbids running downloaded programs from app data (only from the app's own native library folder), proot is GPL-2.0 and would have to ship separately with its source, and an Ubuntu image adds hundreds of MB.")}</li>
    </ul></details>`;
}

/**
 * Kartu "HP ini sebagai mesin" di tab Perangkat.
 * `hasLocal`/`hasTermux` = sudah ada di daftar mesin. `termux` = status terakhir (Android saja).
 */
export function localMachineCardHtml(o: {
  platform: string;
  hasLocal: boolean;
  hasTermux: boolean;
  termux: TermuxStatus | null;
  status: string;
}): string {
  const android = o.platform === "android";
  const name = localMachineName(o.platform);
  const termuxLines = o.termux
    ? `<ul class="sx-list">
        <li>${tHtml("Termux")}: <b>${o.termux.termuxInstalled ? tHtml("installed") : tHtml("not installed")}</b></li>
        <li>${tHtml("Permission to run Termux commands")}: <b>${o.termux.termuxPermission ? tHtml("allowed") : tHtml("not allowed")}</b></li>
      </ul>`
    : "";
  const termuxBtns = android
    ? `<div class="sx-row">
        <button class="sx-btn" data-act="termux-status">${tHtml("Check Termux")}</button>
        ${o.termux?.termuxInstalled && !o.termux.termuxPermission ? `<button class="sx-btn" data-act="termux-perm">${tHtml("Allow running Termux commands")}</button>` : ""}
        ${o.termux?.termuxInstalled && o.termux.termuxPermission ? `<button class="sx-btn" data-act="termux-sshd">${tHtml("Start sshd in Termux")}</button>` : ""}
      </div>
      <p class="sx-muted">${tHtml("The Start sshd button only sends Termux the fixed command sshd (needs allow-external-apps=true in Termux). The app cannot see its result; check with Test SSH. Not tested on a real phone yet.")}</p>`
    : "";
  return `<p class="sx-muted">${tHtml("Use this device itself as a machine: a background terminal that AI agents can use with the same temporary lock, approval cards and command log as other machines.")}</p>
    <div class="sx-row">
      ${o.hasLocal ? `<span class="sx-tag ok">${tHtml("{0} is in the machine list", name)}</span>` : `<button class="sx-btn sx-primary" data-act="local-add">${tHtml("Add {0} as a machine", name)}</button>`}
      ${android ? (o.hasTermux ? `<span class="sx-tag ok">${tHtml("Termux preset added")}</span>` : `<button class="sx-btn" data-act="termux-add">${tHtml("Add the Termux on this phone preset")}</button>`) : ""}
    </div>
    <p class="sx-muted">${tHtml("The built-in shell only has basic commands; for Ubuntu and CLIs use Termux.")}</p>
    ${android
      ? `<p class="sx-muted">${tHtml("Termux preset: SSH to {0}, any user name works. Steps: install openssh in Termux, add this app's public key to ~/.ssh/authorized_keys, then run sshd.", TERMUX_SSH_ADDR)}</p>
         <div class="sx-row"><button class="sx-btn" data-act="termux-guide-copy">${tHtml("Copy Termux steps")}</button></div>
         ${termuxLines}${termuxBtns}`
      : ""}
    ${localOptionsHtml()}
    ${o.status ? `<div class="sx-muted">${escapeHtml(o.status)}</div>` : ""}`;
}

/** Bagian tombol untuk satu mesin lokal di daftar perangkat (pengganti blok SSH). */
export function localDeviceHtml(d: { id: string; agentAllowed?: boolean }, log: string | undefined): string {
  const id = escapeHtml(d.id);
  return `<div class="sx-muted">${tHtml("Local shell in this app's own folder (machines/local-home).")}</div>
    <div class="sx-row">
      <button class="sx-btn sx-primary" data-act="dev-local-terminal" data-id="${id}">${tHtml("Terminal")}</button>
      <button class="sx-btn" data-act="dev-exec-log" data-id="${id}">${tHtml("Command log")}</button>
      <button class="sx-btn sx-danger" data-act="dev-exec-stop" data-id="${id}">${tHtml("Stop agent command")}</button>
    </div>
    <label class="sx-check"><input type="checkbox" data-dev-agent="${id}" ${d.agentAllowed ? "checked" : ""}/> ${tHtml("Allow AI agents to run commands on this machine")}</label>
    <div class="sx-muted">${tHtml("Commands run as this app, without your secrets in the environment. Dangerous commands always need your approval card; every command is logged here.")}</div>
    ${log ? `<pre class="sx-ssh-log">${escapeHtml(log)}</pre>` : ""}`;
}
