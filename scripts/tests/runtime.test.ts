import assert from "node:assert/strict";
import { AGENT_CATALOG, customAgentPlan, runtimeCardHtml } from "../../src/sinaps/runtime.ts";

assert.equal(AGENT_CATALOG[0].id, "opencode");
assert.ok(AGENT_CATALOG[0].install.includes("opencode"));
assert.equal(customAgentPlan("Agent Saya", "npm:@scope/agent")?.kind, "npm");
assert.equal(customAgentPlan("Agent Saya", "https://example.com/agent-arm64.tar.gz")?.kind, "url");
assert.equal(customAgentPlan("", "npm:x"), null);
assert.equal(customAgentPlan("X", "rm -rf /"), null);
const html = runtimeCardHtml({ ready: false, agents: [], status: "", busy: false });
assert.ok(html.includes('data-act="runtime-install"'));
assert.ok(html.includes('data-act="runtime-custom-add"'));
console.log("runtime ok");
