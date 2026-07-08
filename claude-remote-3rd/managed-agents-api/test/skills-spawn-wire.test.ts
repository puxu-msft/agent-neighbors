import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";

// Spec A / ADR-040 Task 1.3 — `materializeSkills` wired into `spawnCloudWorker` (the SINGLE seam covering
// create + BOTH reawaken spawn paths). Server-level tests: drive the real create/reawaken handlers through
// the fake claude and observe (a) the materialized filesystem under the ma-derived <configDir>/skills/<dir>/
// and (b) the honest-defer `session.notice` notes on the DURABLE event log. `emit` archives but does NOT fan
// out at create-time (no subscribers yet), so notes are asserted via GET events, never a live SSE push.
// (The materialize UNIT — resolver/writer/collision/bound/sanitize — is covered in skills-materialize.test.ts;
// this file proves the WIRING: all three spawn paths, the note shape, refs.invalid surfacing.)

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const jsonOf = (r: Response) => r.json() as Promise<any>;
const FAKE = ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`];

const getSession = async (app: ReturnType<typeof buildServer>, id: string) => jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${id}`, { headers: H })));
const getEvents = async (app: ReturnType<typeof buildServer>, id: string) => (await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${id}/events`, { headers: H })))).data;
const rtOf = (s: any) => JSON.parse(s.metadata["ma:runtime"]);

// The `skill`-category session.notice notes emitted by the materialize wire (see spawnCloudWorker).
// Skills notes are INFORMATIONAL (the session lives) → a ma-specific session.notice, NOT session.error.
// Flatten each to a "<reason> <detail-json>" string so the substring assertions below stay stable.
async function skillNotes(app: ReturnType<typeof buildServer>, id: string): Promise<string[]> {
  return (await getEvents(app, id))
    .filter((e: any) => e.type === "session.notice" && e.notice === "skill")
    .map((e: any) => `${e.reason}${e.detail ? " " + JSON.stringify(e.detail) : ""}`);
}

// Seed a fake anthropic-skills library: <lib>/<skill_id>/SKILL.md (+ a supporting file, proving the WHOLE
// tree copies). Returns the lib dir for MA_ANTHROPIC_SKILLS_DIR.
function seedAnthropicLib(skillId: string, skillMd: string): string {
  const lib = mkdtempSync(join(tmpdir(), "ma-skill-lib-"));
  const dir = join(lib, skillId);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillMd);
  writeFileSync(join(dir, "scripts", "helper.py"), "print('helper')\n");
  return lib;
}

async function mkAgentEnv(app: ReturnType<typeof buildServer>, agentBody: Record<string, unknown>, envConfig: Record<string, unknown>) {
  const agent = await jsonOf(await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8", ...agentBody }) })));
  const env = await jsonOf(await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: envConfig }) })));
  return { agent, env };
}
async function mkSession(app: ReturnType<typeof buildServer>, agentBody: Record<string, unknown>, body: Record<string, unknown> = {}, envConfig: Record<string, unknown> = { type: "cloud" }) {
  const { agent, env } = await mkAgentEnv(app, agentBody, envConfig);
  return await jsonOf(await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, ...body }) })));
}
const post = (app: ReturnType<typeof buildServer>, id: string, text: string) =>
  app.fetch(new Request(`http://x/v1/sessions/${id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text }] }] }) }));

// ── SK2 (keystone): create MATERIALIZES + reawaken RE-MATERIALIZES (a create-only wire FAILS this) ──
test("SK2: create writes <configDir>/skills/<id>/ (whole tree); purge + reawaken RE-materializes it", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated"; // → a ma-derived per-session configDir
  process.env.MA_IDLE_MS = "150";
  const lib = seedAnthropicLib("xlsx", "---\nname: xlsx\ndescription: Make spreadsheets\n---\n# xlsx\n");
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "sk2", dataDir: mkdtempSync(join(tmpdir(), "sk2-")) });
    const session = await mkSession(app, { skills: [{ type: "anthropic", skill_id: "xlsx" }] }, { claude_session_id: "SK2SESS" });
    expect(session.status).toBe("idle");

    const configDir = rtOf(session).config_dir as string;
    expect(typeof configDir).toBe("string");
    const skillMd = join(configDir, "skills", "xlsx", "SKILL.md");
    const helper = join(configDir, "skills", "xlsx", "scripts", "helper.py");
    expect(existsSync(skillMd)).toBe(true); // create materialized the WHOLE tree
    expect(readFileSync(skillMd, "utf8")).toContain("name: xlsx");
    expect(existsSync(helper)).toBe(true); // supporting file copied too (not just SKILL.md)

    // Purge the skills dir, then drive hibernate → inbound → reawaken. A create-only wire leaves it gone.
    rmSync(join(configDir, "skills"), { recursive: true, force: true });
    expect(existsSync(skillMd)).toBe(false);

    await new Promise((r) => setTimeout(r, 400)); // idle past 150ms → hibernate
    expect(rtOf(await getSession(app, session.id)).hibernated).toBe(true);
    const p = await post(app, session.id, "wake"); // reawaken via --resume
    expect(p.status).toBe(200);

    // The reawaken spawn (top of spawnCloudWorker) must re-materialize the purged skill.
    const t0 = Date.now();
    while (!existsSync(skillMd) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(skillMd)).toBe(true); // RE-materialized on reawaken (SK2 keystone)
    expect(existsSync(helper)).toBe(true);
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
    delete process.env.MA_IDLE_MS;
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── SK5: inherit mode → NO write + a not-materialized note (reason "inherit") ──
test("SK5 inherit: no dedicated dir + a skills-not-materialized note on the archived event log", async () => {
  const lib = seedAnthropicLib("xlsx", "---\nname: xlsx\ndescription: x\n---\n# xlsx\n");
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  // no MA_WORKER_CONFIG_MODE → inherit (configDir undefined)
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "sk5i", dataDir: mkdtempSync(join(tmpdir(), "sk5i-")) });
    const session = await mkSession(app, { skills: [{ type: "anthropic", skill_id: "xlsx" }] }, { claude_session_id: "SK5ISESS" });
    expect(rtOf(session).config_dir).toBeNull(); // inherit → no dedicated dir

    const notes = await skillNotes(app, session.id);
    expect(notes.some((m) => m.includes("skills-not-materialized") && m.includes("inherit"))).toBe(true);
    await app.shutdown();
  } finally {
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── SK5 (W3 un-defers): operator-supplied config_dir (≠ the ma-derived path) NOW materializes there ──
test("SK5 operator config_dir: agent skills ARE materialized there + an ma-managed manifest lists them", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  const lib = seedAnthropicLib("xlsx", "---\nname: xlsx\ndescription: x\n---\n# xlsx\n");
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  const operatorDir = mkdtempSync(join(tmpdir(), "sk5-op-"));
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "sk5o", dataDir: mkdtempSync(join(tmpdir(), "sk5o-")) });
    const session = await mkSession(app, { skills: [{ type: "anthropic", skill_id: "xlsx" }] }, { claude_session_id: "SK5OSESS" }, { type: "cloud", config_dir: operatorDir });
    expect(rtOf(session).config_dir).toBe(operatorDir); // operator's dir, NOT the ma-derived path

    // W3: materialized INTO the operator dir now (was skipped + noted pre-W3), leak-free via the manifest.
    expect(existsSync(join(operatorDir, "skills", "xlsx", "SKILL.md"))).toBe(true);
    expect(JSON.parse(readFileSync(join(operatorDir, "skills", ".ma-managed.json"), "utf8"))).toEqual(["xlsx"]);
    // no not-materialized skip note anymore
    const notes = await skillNotes(app, session.id);
    expect(notes.some((m) => m.includes("skills-not-materialized"))).toBe(false);
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── W3 safety: two CONCURRENTLY-live sessions sharing ONE operator config_dir — B's spawn must NOT delete
//    A's LIVE skill (the destructive hazard the coarse `sharedByLivePeer` share-gate closes). ──
test("W3 concurrent-live: session B into agent A's SAME operator config_dir keeps A's live skill (share-gate) + writes B's", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  // one lib carrying BOTH skills (A wants skillP, B wants skillQ)
  const lib = seedAnthropicLib("skillP", "---\nname: skillP\ndescription: x\n---\n# skillP\n");
  { const dir = join(lib, "skillQ"); mkdirSync(join(dir, "scripts"), { recursive: true }); writeFileSync(join(dir, "SKILL.md"), "---\nname: skillQ\ndescription: x\n---\n# skillQ\n"); writeFileSync(join(dir, "scripts", "helper.py"), "print('q')\n"); }
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  const operatorDir = mkdtempSync(join(tmpdir(), "w3conc-op-"));
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "w3conc", dataDir: mkdtempSync(join(tmpdir(), "w3conc-")) });
    // session A → skillP into operatorDir; A stays LIVE (idle, default idle window)
    const a = await mkSession(app, { skills: [{ type: "anthropic", skill_id: "skillP" }] }, { claude_session_id: "W3CONCA" }, { type: "cloud", config_dir: operatorDir });
    expect(a.status).toBe("idle");
    expect(existsSync(join(operatorDir, "skills", "skillP", "SKILL.md"))).toBe(true); // A materialized skillP + manifest [skillP]

    // session B → skillQ into the SAME operatorDir WHILE A is still live. Pre-W3-fix this would rm skillP.
    const b = await mkSession(app, { skills: [{ type: "anthropic", skill_id: "skillQ" }] }, { claude_session_id: "W3CONCB" }, { type: "cloud", config_dir: operatorDir });
    expect(b.status).toBe("idle");

    expect(existsSync(join(operatorDir, "skills", "skillP", "SKILL.md"))).toBe(true); // A's LIVE skill SURVIVES (share-gate)
    expect(existsSync(join(operatorDir, "skills", "skillQ", "SKILL.md"))).toBe(true); // B's skill materialized
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── W3 safety (custom "latest" version drift): the destructive crack the COARSE share-gate closes. A peer's
//    live dir can't be re-derived from its current skills (its "latest" may have drifted to a NEW directory
//    after it materialized the OLD one) — so while a live peer shares the dir, NO prior dir is swept. ──
test("W3 concurrent-live custom-latest drift: B into A's SAME operator config_dir keeps A's live OLD-version dir", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  const operatorDir = mkdtempSync(join(tmpdir(), "w3drift-op-"));
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "w3drift", dataDir: mkdtempSync(join(tmpdir(), "w3drift-")) });
    // V1 of a custom skill → directory "docwriter" (latest → V1)
    const skill = await uploadSkill(app, [{ path: "docwriter/SKILL.md", body: "---\nname: docwriter\ndescription: d\n---\n# V1\n" }]);
    expect(skill.id).toBeTruthy();

    // session A references the custom skill @ latest (=V1) into operatorDir; A stays LIVE, loading "docwriter"
    const a = await mkSession(app, { skills: [{ type: "custom", skill_id: skill.id, version: "latest" }] }, { claude_session_id: "W3DRIFTA" }, { type: "cloud", config_dir: operatorDir });
    expect(a.status).toBe("idle");
    expect(existsSync(join(operatorDir, "skills", "docwriter", "SKILL.md"))).toBe(true); // A materialized V1's dir

    // Upload V2 with a DIFFERENT directory "doc-writer" → the skill's latest drifts to V2. A's LIVE dir stays "docwriter".
    const form = new FormData();
    form.append("files[]", new File(["---\nname: doc-writer\ndescription: d\n---\n# V2\n"], "doc-writer/SKILL.md"));
    const v2 = await jsonOf(await app.fetch(new Request(`http://x/v1/skills/${skill.id}/versions`, { method: "POST", body: form })));
    expect(v2.version ?? v2.id ?? v2).toBeTruthy();

    // session B references the SAME custom skill @ latest (=V2 → "doc-writer") into the SAME operatorDir while A is live.
    // A NAIVE re-resolution of A's "latest" would now yield "doc-writer" → the OLD "docwriter" would be swept (A's
    // live dir DELETED). The coarse share-gate skips the sweep entirely while A shares the dir → "docwriter" survives.
    const b = await mkSession(app, { skills: [{ type: "custom", skill_id: skill.id, version: "latest" }] }, { claude_session_id: "W3DRIFTB" }, { type: "cloud", config_dir: operatorDir });
    expect(b.status).toBe("idle");

    expect(existsSync(join(operatorDir, "skills", "docwriter", "SKILL.md"))).toBe(true);  // A's LIVE old-version dir SURVIVES
    expect(existsSync(join(operatorDir, "skills", "doc-writer", "SKILL.md"))).toBe(true); // B's new-version dir materialized
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
  }
});

// ── SK6: empty skills → no skills dir, no note-of-substance (byte-equivalent spawn) ──
test("SK6: an agent with EMPTY skills spawns with no skills dir and no note", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "sk6", dataDir: mkdtempSync(join(tmpdir(), "sk6-")) });
    const session = await mkSession(app, { skills: [] }, { claude_session_id: "SK6SESS" });
    expect(session.status).toBe("idle");

    const configDir = rtOf(session).config_dir as string;
    expect(existsSync(join(configDir, "skills"))).toBe(false); // no skills dir at all
    expect(await skillNotes(app, session.id)).toEqual([]); // no skills note emitted
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
  }
});

// ── SK3 (through the wire): an unresolvable ref surfaces a note + does NOT block spawn; a valid sibling lands ──
test("an unresolvable anthropic ref emits skill-unresolved through the wire; spawn proceeds + valid siblings land", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  const lib = seedAnthropicLib("xlsx", "---\nname: xlsx\ndescription: x\n---\n# xlsx\n");
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "sk3", dataDir: mkdtempSync(join(tmpdir(), "sk3-")) });
    const session = await mkSession(app, { skills: [{ type: "anthropic", skill_id: "xlsx" }, { type: "anthropic", skill_id: "no-such-skill" }] }, { claude_session_id: "SK3SESS" });
    expect(session.status).toBe("idle"); // spawn NOT blocked by the bad ref

    const configDir = rtOf(session).config_dir as string;
    expect(existsSync(join(configDir, "skills", "xlsx", "SKILL.md"))).toBe(true); // valid sibling landed
    expect(existsSync(join(configDir, "skills", "no-such-skill"))).toBe(false); // no faked dir
    const notes = await skillNotes(app, session.id);
    expect(notes.some((m) => m.includes("skill-unresolved"))).toBe(true);
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── refs.invalid surfaced at the wire site (never swallowed) — a malformed entry → a skill-invalid-ref note ──
test("a malformed skills entry surfaces a skill-invalid-ref note through the wire (never silently dropped)", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "skinv", dataDir: mkdtempSync(join(tmpdir(), "skinv-")) });
    // A junk entry (unknown type) is tolerated into refs.invalid by parseSkillRefs; the wire must surface it.
    const session = await mkSession(app, { skills: [{ type: "bogus", skill_id: "x" }] }, { claude_session_id: "SKINVSESS" });
    expect(session.status).toBe("idle");
    const notes = await skillNotes(app, session.id);
    expect(notes.some((m) => m.includes("skill-invalid-ref") && m.includes("\"count\":1"))).toBe(true);
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
  }
});

// ── Task 2.3 (through the wire): a custom ref materializes the stored version's tree from the Skills store ──
// Upload a skill via /v1/skills into THIS server's store, reference it from an agent, spawn, and observe the
// version's tree land at the ma-derived <configDir>/skills/<directory>/ — proving `resolveCustom` is wired
// (makeCustomResolver(store.skills)) end-to-end, not just unit-tested.
async function uploadSkill(app: ReturnType<typeof buildServer>, files: { path: string; body: string }[]): Promise<any> {
  const form = new FormData();
  for (const f of files) form.append("files[]", new File([f.body], f.path));
  return jsonOf(await app.fetch(new Request("http://x/v1/skills", { method: "POST", body: form })));
}

test("SK-custom: an agent referencing a stored custom skill → spawn materializes the version's WHOLE tree", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "skcust", dataDir: mkdtempSync(join(tmpdir(), "skcust-")) });
    const skill = await uploadSkill(app, [
      { path: "mynotes/SKILL.md", body: "---\nname: mynotes\ndescription: d\n---\n# CUSTOM-BODY\n" },
      { path: "mynotes/scripts/run.sh", body: "echo CUSTOM-SCRIPT\n" }, // supporting file → whole-tree copy
    ]);
    expect(skill.id).toBeTruthy();

    const session = await mkSession(app, { skills: [{ type: "custom", skill_id: skill.id, version: "latest" }] }, { claude_session_id: "SKCUSTSESS" });
    expect(session.status).toBe("idle");

    const configDir = rtOf(session).config_dir as string;
    const skillMd = join(configDir, "skills", "mynotes", "SKILL.md");
    expect(existsSync(skillMd)).toBe(true); // the stored version's tree materialized
    expect(readFileSync(skillMd, "utf8")).toContain("CUSTOM-BODY");
    expect(readFileSync(join(configDir, "skills", "mynotes", "scripts", "run.sh"), "utf8")).toContain("CUSTOM-SCRIPT");
    expect(await skillNotes(app, session.id)).toEqual([]); // clean — no defer/unresolved note
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
  }
});

test("SK-custom: an unknown custom skill_id emits skill-unresolved through the wire; spawn proceeds, nothing faked", async () => {
  process.env.MA_WORKER_CONFIG_MODE = "isolated";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "skcustx", dataDir: mkdtempSync(join(tmpdir(), "skcustx-")) });
    const session = await mkSession(app, { skills: [{ type: "custom", skill_id: "skill_ghost", version: "latest" }] }, { claude_session_id: "SKCUSTXSESS" });
    expect(session.status).toBe("idle"); // spawn NOT blocked by the store miss

    const configDir = rtOf(session).config_dir as string;
    expect(existsSync(join(configDir, "skills"))).toBe(false); // nothing materialized, no faked dir
    const notes = await skillNotes(app, session.id);
    expect(notes.some((m) => m.includes("skill-unresolved"))).toBe(true);
    await app.shutdown();
  } finally {
    delete process.env.MA_WORKER_CONFIG_MODE;
  }
});
