import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";

// Spec skills-for-bridge (SB1/SB3/SB4) — materialize an agent's declared `skills` for a BRIDGE-backend worker
// via the SHARED `materializeSessionSkills` helper, gated on the operator posture switch MA_BRIDGE_SHARED_FS.
// A callback-capable bridge peer (§4.1a) gets an ISOLATED, ma-derived, id-keyed config_dir that the data-plane
// worker's CLAUDE_CONFIG_DIR points at (B Task 3.2). When the operator ASSERTS shared-fs, ma-api's synchronous
// materialize writes into <config_dir>/skills/<directory>/ — identical to cloud. When NOT asserted (default),
// materializing there would be invisible (a maybe-different mount) → we do NOT write; instead, iff the agent
// DECLARED ≥1 skill, we emit an honest `session.notice` (the ONLY producer that detects the not-shared case).
// An EMPTY-skills bridge session stays byte-equivalent (no dir, no notice) on BOTH paths.
//
// The config_dir + engine come from a callback-capable bridge create driven directly through the exported
// `app.createSession` engine fn with the TRUSTED sopts (the same seam spawn_peer uses), + a spy rc-bridge
// engine (no real out-of-process worker runs). Skills seeding mirrors module A's skills-spawn-wire harness.

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const jsonOf = (r: Response) => r.json() as Promise<any>;
const FAKE = ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`];

/** A spy rc-bridge engine: captures every enqueued work item (a bridge branch needs an injected engine). */
function spyEngine() {
  const items: Array<{ id: string; sessionId: string } & Record<string, unknown>> = [];
  return { enqueueWork: (w: any) => { items.push(w); return w.id; }, items };
}

const getEvents = async (app: ReturnType<typeof buildServer>, id: string) =>
  (await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${id}/events`, { headers: H })))).data;

/** The `skill`-category session.notice notes on the DURABLE event log, flattened to "<reason> <detail-json>". */
async function skillNotes(app: ReturnType<typeof buildServer>, id: string): Promise<string[]> {
  return (await getEvents(app, id))
    .filter((e: any) => e.type === "session.notice" && e.notice === "skill")
    .map((e: any) => `${e.reason}${e.detail ? " " + JSON.stringify(e.detail) : ""}`);
}

/** Seed a fake anthropic-skills library <lib>/<skill_id>/ (SKILL.md + a supporting file → whole-tree copy). */
function seedAnthropicLib(skillId: string, skillMd: string): string {
  const lib = mkdtempSync(join(tmpdir(), "ma-bskill-lib-"));
  const dir = join(lib, skillId);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillMd);
  writeFileSync(join(dir, "scripts", "helper.py"), "print('helper')\n");
  return lib;
}

async function uploadSkill(app: ReturnType<typeof buildServer>, files: { path: string; body: string }[]): Promise<any> {
  const form = new FormData();
  for (const f of files) form.append("files[]", new File([f.body], f.path));
  return jsonOf(await app.fetch(new Request("http://x/v1/skills", { method: "POST", body: form })));
}

async function mkAgent(app: ReturnType<typeof buildServer>, skills: unknown[]) {
  return jsonOf(await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8", skills }) })));
}
async function mkBridgeEnv(app: ReturnType<typeof buildServer>) {
  return jsonOf(await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: { type: "bridge" } }) })));
}
/** Mint a CALLBACK-CAPABLE bridge session (the only bridge path that gets an ma-derived config_dir, §4.1a):
 *  drive the exported createSession engine fn with the trusted sopts (mirrors spawn_peer's callbackCapable). */
async function mkBridgeSession(app: ReturnType<typeof buildServer>, skills: unknown[]) {
  const agent = await mkAgent(app, skills);
  const env = await mkBridgeEnv(app);
  const res = await app.createSession({ agent: agent.id, environment_id: env.id }, { callbackCapable: true, callerIdentity: { kind: "operator" } });
  if (!res.ok) throw new Error(`createSession failed: ${res.status} ${res.type} ${res.message}`);
  return res.session as any;
}
const configDirOf = (s: any) => JSON.parse(s.metadata["ma:runtime"]).config_dir as string;

// ── SB1: MA_BRIDGE_SHARED_FS on + declared (anthropic + custom) skills → materialized into the bridge's dir ──
test("SB1: shared-fs bridge worker materializes anthropic + custom skills into <config_dir>/skills/<dir>/", async () => {
  process.env.MA_BRIDGE_SHARED_FS = "1";
  const lib = seedAnthropicLib("xlsx", "---\nname: xlsx\ndescription: Make spreadsheets\n---\n# xlsx\n");
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  try {
    const engine = spyEngine();
    const app = buildServer({ claudeArgv: FAKE, salt: "sb1", dataDir: mkdtempSync(join(tmpdir(), "sb1-")), engine: engine as any });
    const skill = await uploadSkill(app, [
      { path: "mynotes/SKILL.md", body: "---\nname: mynotes\ndescription: d\n---\n# CUSTOM-BODY\n" },
      { path: "mynotes/scripts/run.sh", body: "echo CUSTOM-SCRIPT\n" },
    ]);
    expect(skill.id).toBeTruthy();

    const session = await mkBridgeSession(app, [
      { type: "anthropic", skill_id: "xlsx" },
      { type: "custom", skill_id: skill.id, version: "latest" },
    ]);
    const configDir = configDirOf(session);
    expect(typeof configDir).toBe("string");
    expect(existsSync(configDir)).toBe(true);

    // anthropic arm — whole tree copied (SKILL.md + supporting file).
    const xlsxMd = join(configDir, "skills", "xlsx", "SKILL.md");
    expect(existsSync(xlsxMd)).toBe(true);
    expect(readFileSync(xlsxMd, "utf8")).toContain("name: xlsx");
    expect(existsSync(join(configDir, "skills", "xlsx", "scripts", "helper.py"))).toBe(true);

    // custom arm — the stored version's whole tree materialized from the Skills store (makeCustomResolver wired).
    const notesMd = join(configDir, "skills", "mynotes", "SKILL.md");
    expect(existsSync(notesMd)).toBe(true);
    expect(readFileSync(notesMd, "utf8")).toContain("CUSTOM-BODY");
    expect(readFileSync(join(configDir, "skills", "mynotes", "scripts", "run.sh"), "utf8")).toContain("CUSTOM-SCRIPT");

    expect(await skillNotes(app, session.id)).toEqual([]); // clean materialize → no defer/unresolved note
    // the bridge work item WAS enqueued (materialize is pure-additive, before enqueueWork, non-blocking).
    expect(engine.items.length).toBe(1);
    await app.shutdown();
  } finally {
    delete process.env.MA_BRIDGE_SHARED_FS;
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── SB1 (empty-skills gate): shared-fs on but EMPTY skills → no skills dir, no note (byte-equivalent) ──
test("SB1 empty: shared-fs on + EMPTY skills → no skills dir, no note", async () => {
  process.env.MA_BRIDGE_SHARED_FS = "1";
  try {
    const engine = spyEngine();
    const app = buildServer({ claudeArgv: FAKE, salt: "sb1e", dataDir: mkdtempSync(join(tmpdir(), "sb1e-")), engine: engine as any });
    const session = await mkBridgeSession(app, []);
    const configDir = configDirOf(session);
    expect(existsSync(join(configDir, "skills"))).toBe(false); // no skills dir at all
    expect(await skillNotes(app, session.id)).toEqual([]);     // no note
    await app.shutdown();
  } finally {
    delete process.env.MA_BRIDGE_SHARED_FS;
  }
});

// ── SB3 (honest-defer oracle): shared-fs OFF (default) + declared skills → NO materialization + a notice ──
test("SB3: shared-fs OFF + declared skills → NO materialization + a bridge-not-materialized session.notice", async () => {
  delete process.env.MA_BRIDGE_SHARED_FS; // default OFF
  const lib = seedAnthropicLib("xlsx", "---\nname: xlsx\ndescription: x\n---\n# xlsx\n");
  process.env.MA_ANTHROPIC_SKILLS_DIR = lib;
  try {
    const engine = spyEngine();
    const app = buildServer({ claudeArgv: FAKE, salt: "sb3", dataDir: mkdtempSync(join(tmpdir(), "sb3-")), engine: engine as any });
    const session = await mkBridgeSession(app, [{ type: "anthropic", skill_id: "xlsx" }]);
    const configDir = configDirOf(session);

    expect(existsSync(join(configDir, "skills"))).toBe(false); // NOT materialized (maybe-invisible dir)
    const notes = await skillNotes(app, session.id);
    expect(notes.some((m) => m.includes("bridge-skills-not-materialized") && m.includes("MA_BRIDGE_SHARED_FS"))).toBe(true);
    expect(engine.items.length).toBe(1); // spawn still proceeds
    await app.shutdown();
  } finally {
    delete process.env.MA_ANTHROPIC_SKILLS_DIR;
  }
});

// ── SB3 (empty-skills gate — prove the honest-defer is gated on declared-skills, NOT spurious): OFF + EMPTY
//    skills → NO notice (byte-equivalent to today's silent bridge spawn — mirrors materializeSkills declared===0) ──
test("SB3 empty gate: shared-fs OFF + EMPTY skills → NO notice (byte-equivalent, no spurious defer)", async () => {
  delete process.env.MA_BRIDGE_SHARED_FS; // default OFF
  try {
    const engine = spyEngine();
    const app = buildServer({ claudeArgv: FAKE, salt: "sb3e", dataDir: mkdtempSync(join(tmpdir(), "sb3e-")), engine: engine as any });
    const session = await mkBridgeSession(app, []);
    expect(await skillNotes(app, session.id)).toEqual([]); // NO notice — empty skills stays silent
    expect(engine.items.length).toBe(1);
    await app.shutdown();
  } finally {
    /* MA_BRIDGE_SHARED_FS already unset */
  }
});
