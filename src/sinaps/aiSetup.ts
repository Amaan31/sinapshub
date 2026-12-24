// Setup AI per AI (persona/ingatan/model) -> diinjeksikan nyata ke Master/API/CLI.
// Kunci profil: "muse:<uuid>", "api:<id>", "cli:<id>", "<provider>:<uuid>".
// ID anggota Master: "muse:<uuid>" dan "ext:<id>".
export interface AiSetup { persona: string; memory: string; model: string }

export function memberIdForSetupKey(key: string): string | null {
  const i = key.indexOf(":");
  if (i <= 0) return null;
  const kind = key.slice(0, i);
  const id = key.slice(i + 1);
  if (!id) return null;
  if (kind === "muse") return `muse:${id}`;
  if (kind === "api" || kind === "cli") return `ext:${id}`;
  return null;
}

export function collectAiSetups(storage: Pick<Storage, "length" | "key" | "getItem"> = localStorage): Record<string, AiSetup> {
  const out: Record<string, AiSetup> = {};
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (!k?.startsWith("sinaps.aiSetup.")) continue;
    const memberId = memberIdForSetupKey(k.slice("sinaps.aiSetup.".length));
    if (!memberId) continue;
    try {
      const v = JSON.parse(storage.getItem(k) ?? "{}");
      const setup = { persona: String(v.persona ?? "").slice(0, 4000), memory: String(v.memory ?? "").slice(0, 4000), model: String(v.model ?? "").slice(0, 120) };
      if (setup.persona || setup.memory || setup.model) out[memberId] = setup;
    } catch { /* abaikan setup rusak */ }
  }
  return out;
}
