// Agent runtime di perangkat ini: Alpine Linux lewat proot, binary per AI
// dipasang sekali ketuk dari katalog, atau binary sendiri pilihan pengguna.
const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
type Translate = (source: string) => string;

export interface CatalogAgent {
  id: string;
  name: string;
  hint: string;
  install: string;
  run: string;
}

export const AGENT_CATALOG: CatalogAgent[] = [
  {
    id: "opencode",
    name: "OpenCode",
    hint: "Agent coding open source",
    install: "opencode",
    run: "opencode",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    hint: "Agent coding Anthropic (npm)",
    install: "claude-code",
    run: "claude-code",
  },
  {
    id: "codex",
    name: "Codex",
    hint: "Agent coding OpenAI (npm)",
    install: "codex",
    run: "codex",
  },
];

export const INSTALL_STAGES = ["download-alpine", "extract", "deps", "download-agent", "verify", "done"] as const;
export function stageLabel(stage: string, t: Translate): string {
  switch (stage) {
    case "download-alpine": return t("Downloading Linux environment");
    case "extract": return t("Extracting");
    case "deps": return t("Installing dependencies");
    case "download-agent": return t("Downloading agent");
    case "verify": return t("Verifying");
    case "done": return t("Installed");
    case "error": return t("Install failed");
    default: return t("Installing");
  }
}

export interface CustomAgentPlan {
  name: string;
  kind: "npm" | "pip" | "apk" | "url";
  spec: string;
}

/** Tebak cara pasang binary sendiri dari satu isian: npm:pkg, pip:pkg, apk:pkg, atau URL https. */
export function customAgentPlan(name: string, spec: string): CustomAgentPlan | null {
  const n = name.trim();
  const s = spec.trim();
  if (!n || !s || n.length > 40) return null;
  const m = s.match(/^(npm|pip|apk):([A-Za-z0-9@][A-Za-z0-9@._/-]*)$/);
  if (m) return { name: n, kind: m[1] as CustomAgentPlan["kind"], spec: m[2] };
  try {
    const u = new URL(s);
    if (u.protocol === "https:") return { name: n, kind: "url", spec: s };
  } catch { /* bukan URL */ }
  return null;
}

export interface RuntimeState {
  ready: boolean;
  agents: string[];
  status: string;
  busy: boolean;
  stage?: string;
  percent?: number | null;
  detail?: string;
}

export function runtimeCardHtml(o: RuntimeState, tHtml: Translate = (s) => s): string {
  const rows = AGENT_CATALOG.map((a) => {
    const installed = o.agents.includes(a.id);
    return `<div class="sx-dev">
      <div class="sx-note-t">${escapeHtml(a.name)} <span class="sx-tag ${installed ? "ok" : ""}">${installed ? tHtml("Installed") : tHtml("Not installed yet")}</span></div>
      <p class="sx-muted">${escapeHtml(a.hint)}</p>
      <div class="sx-row">
        ${installed
          ? `<button class="sx-btn sx-primary" data-act="runtime-run" data-id="${a.id}" ${o.busy ? "disabled" : ""}>${tHtml("Run")}</button>`
          : `<button class="sx-btn sx-primary" data-act="runtime-install" data-id="${a.id}" ${o.busy ? "disabled" : ""}>${tHtml("Install")}</button>`}
      </div>
    </div>`;
  }).join("");
  const custom = o.agents.filter((id) => !AGENT_CATALOG.some((a) => a.id === id));
  return `<p class="sx-muted">${tHtml("Agents work on this device itself, in a small Linux environment inside the app. Pick an agent, tap Install, and the app handles the download and setup. Skills can come online from your memory server or be installed offline in the app.")}</p>
    <p>${o.ready ? `<span class="sx-tag ok">${tHtml("Linux environment ready")}</span>` : `<span class="sx-tag">${tHtml("Linux environment downloads on first install (about 4 MB)")}</span>`}</p>
    ${rows}
    ${custom.map((id) => `<div class="sx-dev"><div class="sx-note-t">${escapeHtml(id)} <span class="sx-tag ok">${tHtml("Installed")}</span></div>
      <div class="sx-row"><button class="sx-btn sx-primary" data-act="runtime-run" data-id="${escapeHtml(id)}" ${o.busy ? "disabled" : ""}>${tHtml("Run")}</button></div></div>`).join("")}
    <div class="sx-dev">
      <div class="sx-note-t">${tHtml("Add your own agent")}</div>
      <p class="sx-muted">${tHtml("Paste a package or link and the app installs it for you: npm:package, pip:package, apk:package, or an https link to an arm64 binary. Only add agents from sources you trust; they run on this device.")}</p>
      <div class="sx-row">
        <input id="runtime-custom-name" class="sx-input" maxlength="40" placeholder="${tHtml("Agent name")}"/>
        <input id="runtime-custom-spec" class="sx-input" maxlength="300" placeholder="npm:package"/>
        <button class="sx-btn" data-act="runtime-custom-add" ${o.busy ? "disabled" : ""}>${tHtml("Install")}</button>
      </div>
    </div>
    ${o.busy || o.stage === "error" || o.stage === "done" ? `<div class="sx-dev" role="status" aria-live="polite">
      <div class="sx-note-t">${escapeHtml(stageLabel(o.stage ?? "", tHtml))}${o.percent != null && o.busy ? ` · ${o.percent}%` : ""}</div>
      ${o.detail ? `<p class="sx-muted">${escapeHtml(o.detail)}</p>` : ""}
      ${o.busy ? `<div class="sx-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" ${o.percent != null ? `aria-valuenow="${o.percent}"` : ""}><i style="width:${o.percent != null ? o.percent : 40}%" class="${o.percent != null ? "" : "indeterminate"}"></i></div>
      <p class="sx-muted">${INSTALL_STAGES.slice(0, -1).map((st) => `${INSTALL_STAGES.indexOf(st as never) < INSTALL_STAGES.indexOf((o.stage ?? "") as never) ? "✓" : INSTALL_STAGES.indexOf(st as never) === INSTALL_STAGES.indexOf((o.stage ?? "") as never) ? "●" : "○"} ${escapeHtml(stageLabel(st, tHtml))}`).join(" · ")}</p>` : ""}
    </div>` : ""}
    ${o.status ? `<div class="sx-pre">${escapeHtml(o.status)}</div>` : ""}`;
}
