import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { parseSkillRefs, MAX_SKILLS } from "../core/skills";

// Task 1.1 — the pure `parseSkillRefs` classifier + the max-20 agent-create validation in the SHARED
// `mintAgent` path (reused by BOTH the /v1/agents route AND the MCP create_agent/spawn_peer tools).
// The oracles are BEHAVIORAL: parseSkillRefs classifies real ref shapes (never a self-consistent
// encode↔decode), and SK8 drives an over-cap create through both real faces asserting the 400/tool-error.

const H = { "content-type": "application/json" };

// ─────────────────────────── parseSkillRefs (pure classification) ───────────────────────────

test("parseSkillRefs classifies anthropic refs (needs a string skill_id)", () => {
  const r = parseSkillRefs([{ type: "anthropic", skill_id: "xlsx" }]);
  expect(r.anthropic).toEqual([{ skill_id: "xlsx" }]);
  expect(r.custom).toEqual([]);
  expect(r.invalid).toEqual([]);
});

test("parseSkillRefs classifies custom refs and passes an opaque version STRING through verbatim", () => {
  const opaque = "1759178010641129"; // an epoch-timestamp version id, NOT a plain integer (spec §2)
  const r = parseSkillRefs([
    { type: "custom", skill_id: "skill_abc123", version: "latest" },
    { type: "custom", skill_id: "skill_def456", version: opaque },
    { type: "custom", skill_id: "skill_ghi789" }, // version optional
  ]);
  expect(r.custom).toEqual([
    { skill_id: "skill_abc123", version: "latest" },
    { skill_id: "skill_def456", version: opaque },
    { skill_id: "skill_ghi789" },
  ]);
  expect(r.anthropic).toEqual([]);
  expect(r.invalid).toEqual([]);
});

test("parseSkillRefs routes malformed / junk entries to `invalid` and NEVER throws", () => {
  const junk: unknown[] = [
    null,
    "a-string",
    42,
    ["not", "an", "object"],
    { type: "weird" }, // unknown type
    { type: "anthropic" }, // missing skill_id
    { type: "anthropic", skill_id: 123 }, // non-string skill_id
    { type: "anthropic", skill_id: "" }, // empty skill_id
    { type: "custom", skill_id: 999 }, // non-string skill_id
    { type: "custom", skill_id: "ok", version: 5 }, // non-string version → malformed
    { skill_id: "no-type" }, // missing type
  ];
  const r = parseSkillRefs(junk);
  expect(r.anthropic).toEqual([]);
  expect(r.custom).toEqual([]);
  expect(r.invalid.length).toBe(junk.length); // every junk element surfaced, none swallowed
});

test("parseSkillRefs preserves declared order across a mixed array and tolerates junk inline", () => {
  const r = parseSkillRefs([
    { type: "anthropic", skill_id: "xlsx" },
    null,
    { type: "custom", skill_id: "skill_x", version: "latest" },
    { type: "bogus" },
    { type: "anthropic", skill_id: "pdf" },
  ]);
  expect(r.anthropic).toEqual([{ skill_id: "xlsx" }, { skill_id: "pdf" }]);
  expect(r.custom).toEqual([{ skill_id: "skill_x", version: "latest" }]);
  expect(r.invalid.length).toBe(2);
});

test("parseSkillRefs on an empty array yields three empty buckets", () => {
  expect(parseSkillRefs([])).toEqual({ anthropic: [], custom: [], invalid: [] });
});

test("MAX_SKILLS is the SDK's documented cap of 20", () => {
  expect(MAX_SKILLS).toBe(20);
});

// ─────────────────────────── SK8 — max-20 rejection via BOTH faces ───────────────────────────

const mkSkills = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "anthropic", skill_id: `s${i}` }));

test("SK8 (/v1/agents route): >20 skills → 400 invalid_request_error; exactly 20 → ok", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  const over = await fetch(new Request("http://x/v1/agents", {
    method: "POST", headers: H,
    body: JSON.stringify({ name: "a", model: "m", skills: mkSkills(21) }),
  }));
  expect(over.status).toBe(400);
  const errBody = await over.json() as any;
  expect(errBody?.error?.type ?? errBody?.type).toBe("invalid_request_error");

  const at = await fetch(new Request("http://x/v1/agents", {
    method: "POST", headers: H,
    body: JSON.stringify({ name: "a", model: "m", skills: mkSkills(20) }),
  }));
  expect(at.status).toBe(200);
  const ok = await at.json() as any;
  expect(ok.skills.length).toBe(20);
});

// The MCP create_agent tool is the OTHER caller of the shared mintAgent path. A route-only check would let
// an MCP peer declaring 25 skills bypass it (review J2) — so this drives the real /mcp face and asserts the
// tool surfaces the rejection (its handler try/catch returns a `[create_agent failed] …` text), while a
// ≤20 create still returns a real agent object.
const ENV_KEYS = ["MA_MCP_TOKEN", "MA_BIND"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function connect(base: string) {
  delete process.env.MA_MCP_TOKEN; // permissive tokenless-loopback default (operator caller)
  delete process.env.MA_BIND;
  const client = new Client({ name: "sk8", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return client;
}

test("SK8 (MCP create_agent tool): >20 skills is rejected by the shared mint path; ≤20 mints", async () => {
  delete process.env.MA_MCP_TOKEN;
  delete process.env.MA_BIND;
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "sk8-mcp" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const client = await connect(base);

    const over = (await client.callTool({ name: "create_agent", arguments: { name: "a", skills: mkSkills(21) } })) as any;
    const overText = over.content[0].text as string;
    expect(overText).toContain("create_agent failed");
    expect(overText).toContain("20"); // the honest cap surfaces in the tool error
    // It must NOT have minted an agent (no JSON id payload).
    expect(overText).not.toContain('"id"');

    const okRes = (await client.callTool({ name: "create_agent", arguments: { name: "a", skills: mkSkills(20) } })) as any;
    const okPayload = JSON.parse(okRes.content[0].text as string);
    expect(okPayload.agent.skills.length).toBe(20);

    await client.close();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);
