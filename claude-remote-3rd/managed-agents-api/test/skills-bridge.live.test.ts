import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn as nodeSpawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";
import { readRuntime } from "../core/runtime";
import { createEngine } from "../../rc-bridge/engine/index.mjs";
import { spawnFieldsFor } from "../../rc-bridge/engine/work.mjs";
import { startIngress } from "../../ccr-ingress/src/transport.mjs";
import { createWireLog } from "../../ccr-ingress/src/wire-log.mjs";
import { capabilitySet } from "../../ccr-ingress/src/capabilities/index.mjs";
import { userTurn } from "../../ccr-ingress/src/protocol.mjs";
import { sdkUrlFor, resolveClaudeBin } from "../../ccr-ingress/src/spawn.mjs";

// ─────────────────────────────────────────────────────────────────────────────
// Spec skills-for-bridge — SB2 (billed live E2E, the SHARED-FS keystone). A REAL callback-capable rc-bridge
// worker, whose ma-derived isolated config_dir lives on a filesystem the data-plane shares (asserted via
// MA_BRIDGE_SHARED_FS), LOADS + INVOKES an agent's declared CUSTOM skill end-to-end through the FULL bridge
// chain (ma-api → rc-bridge engine → ccr-ingress → real `claude` --sdk-url worker). This is the billed
// counterpart to the $0 SB1 test (test/skills-bridge.test.ts, which proves the files land + honest-defer):
// SB1 proves materialization; SB2 proves the real bridge worker actually READS the materialized skill.
//
// WHY the bridge chain (not the cloud spawn SK1 already covers): the SHARED-FS slice materializes into a
// config_dir threaded by B's bridge dispatch onto the data-plane worker's CLAUDE_CONFIG_DIR — a code path
// entirely distinct from spawnCloudWorker. SB2 exercises THAT path with a real out-of-process worker.
//
// The un-fakeable, runtime-INDEPENDENT oracle (mirrors module A's SK1 custom arm): a per-run NONCE codeword
// lives ONLY inside the uploaded SKILL.md body — in NO prompt, NO agent field, NO ma-api code path. It can
// reach the model ONLY by: Skills-API upload → store → version-resolve → materializeSessionSkills into the
// ma-derived <config_dir>/skills/spike-bridge/ (gated on MA_BRIDGE_SHARED_FS) → the worker's CLAUDE_CONFIG_DIR
// pointing at that same dir (B Task 3.2) → claude's skill loader reading it → the model invoking the Skill
// tool and reading out the codeword. A TEXT skill (no scripts) → runtime-INDEPENDENT. ma-api literally
// cannot invent the nonce; a nonce in the worker's turn text is proof the WHOLE bridge chain fired.
//
// The bridge session WITH declared skills AND an ma-derived config_dir is reached via the SAME seam the $0
// SB1 test uses: `app.createSession(body, { callbackCapable:true, callerIdentity:{kind:"operator"} })` with a
// skills-bearing agent + a `bridge` env. (spawn_peer{backend:"bridge"} auto-mints a SKILL-LESS agent, so it
// cannot carry declared skills — the callback-capable createSession seam is the only bridge path that reaches
// a config_dir WITH declared skills.) The work item it enqueues carries the FULL ma-peers identity + the
// materialized config_dir; the broker composition (spawnFieldsFor → orchestrator buildSpawnInvocation) is
// reused verbatim from B's BP5 harness — no hand-rolled arg list.
//
// ORACLES (both independent ground-truth — never the worker's words):
//   PRIMARY (un-fakeable, file-only): the per-run NONCE surfaces in the worker's assistant text.
//   SECONDARY (corroborating, also un-fakeable): the built-in `Skill` tool fires for `spike-bridge` — the
//     mechanism by which the SKILL.md body reaches the model's context.
//
// BILLED: it drives ONE real inference turn (the user's own model channel). SKIPPED by default; runs only
// under CCM_LIVE=1 (the exact gate of the sibling billed bridge E2Es). A plain `bun test` PARSES the file,
// RUNS the $0 wiring dry-run below (no inference), and SKIPS the billed test — never spends.
// ─────────────────────────────────────────────────────────────────────────────

const HOST = "claude-staging.fedstart.com";
const DATA_PORT = 8790; // ccr-ingress TLS data-plane port (approved-host cert SAN; distinct from the sibling bridge live tests' ports)
const CERT_DIR = new URL("../../ccr-ingress/certs/", import.meta.url).pathname;
const CERT = CERT_DIR + "cert.pem";
const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Set the orchestrator's module-load env (CA + claude bin) BEFORE the dynamic import inside a test — the
// orchestrator reads process.env.RC_NODE_EXTRA_CA_CERTS/CLAUDE_BIN at module-evaluation time. Only set when
// unset (respect an override).
if (!process.env.RC_NODE_EXTRA_CA_CERTS) process.env.RC_NODE_EXTRA_CA_CERTS = CERT;
if (!process.env.CLAUDE_BIN && !process.env.RC_CLAUDE) {
  try { process.env.CLAUDE_BIN = resolveClaudeBin(); } catch { /* fall back to `claude` on PATH */ }
}

const live = process.env.CCM_LIVE === "1" ? test : test.skip;

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}

function preflight() {
  let hosts = "";
  try { hosts = execSync(`getent hosts ${HOST}`).toString(); } catch { /* getent may be absent */ }
  if (!hosts.includes("127.0.0.1")) throw new Error(`/etc/hosts missing: 127.0.0.1 ${HOST} (needed so the worker's --sdk-url approved host resolves locally)`);
  if (!existsSync(CERT)) throw new Error(`missing ${CERT} (self-signed cert, SAN=${HOST})`);
}

const textOf = (ev: any) => (ev?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");

// Build a per-run custom SKILL.md whose body carries the file-only nonce. Returns { nonce, skillMd }.
function makeNonceSkill(): { nonce: string; skillMd: string } {
  const nonce = `BRIDGE-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  const skillMd = `---
name: spike-bridge
description: Vault of the per-run bridge codeword; consult when asked for the bridge codeword.
---
# Spike Bridge Skill

The bridge codeword is ${nonce}.

When the user asks for the bridge codeword, reply with ONLY that exact codeword and nothing else.
`;
  return { nonce, skillMd };
}

// Create a skills-bearing agent + a bridge env, then reach the config-dir bridge session via the callback-
// capable createSession seam (the ONLY bridge path with an ma-derived config_dir AND declared skills).
async function createBridgeSkillSession(app: ReturnType<typeof buildServer>, base: string, skillId: string) {
  const agent = await (await app.fetch(new Request(`${base}/v1/agents`, {
    method: "POST", headers: H,
    body: JSON.stringify({ name: "sb2-bridge", model: "claude-opus-4-8", skills: [{ type: "custom", skill_id: skillId, version: "latest" }] }),
  }))).json() as any;
  const env = await (await app.fetch(new Request(`${base}/v1/environments`, {
    method: "POST", headers: H, body: JSON.stringify({ config: { type: "bridge" } }),
  }))).json() as any;
  const res = await app.createSession({ agent: agent.id, environment_id: env.id }, { callbackCapable: true, callerIdentity: { kind: "operator" } });
  if (!(res as any).ok) throw new Error(`createSession failed: ${(res as any).status} ${(res as any).type} ${(res as any).message}`);
  return (res as any).session as any;
}

// ─────────────────────────────────────────────────────────────────────────────
// $0 WIRING DRY-RUN (always runs — proves the SHARED-FS materialization + bridge-identity composition WITHOUT
// inference). It asserts: MA_BRIDGE_SHARED_FS + the callback-capable createSession seam materialize the
// custom skill into the ma-derived config_dir, AND the enqueued work item threads THAT SAME config_dir onto
// the worker spawn's CLAUDE_CONFIG_DIR via the REAL rc-bridge seams. So the ONLY thing the billed run leaves
// unproven is that a real claude worker reads the SKILL.md the files already prove are on disk at the dir the
// spawn already proves the worker will see.
// ─────────────────────────────────────────────────────────────────────────────
test("$0 wiring dry-run: MA_BRIDGE_SHARED_FS + callback-capable bridge createSession materializes the custom skill into the ma-derived config_dir AND the work item threads THAT dir onto the worker spawn's CLAUDE_CONFIG_DIR — no inference", async () => {
  process.env.MA_BRIDGE_SHARED_FS = "1";
  const dataDir = mkdtempSync(join(tmpdir(), "sb2-dry-data-"));
  const engineDir = mkdtempSync(join(tmpdir(), "sb2-dry-engine-"));
  const engine = createEngine(engineDir);

  let appRef: ReturnType<typeof buildServer>;
  const server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
  const base = `http://127.0.0.1:${server.port}`;
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base, engine });
  appRef = app;

  let workerId: string | undefined;
  let mcpConfigPath: string | undefined;
  try {
    const { nonce, skillMd } = makeNonceSkill();
    const sdk = new Anthropic({ apiKey: "sk-dummy", baseURL: base, maxRetries: 0 });
    const skill = await sdk.beta.skills.create({
      files: [await toFile(Buffer.from(skillMd), "spike-bridge/SKILL.md")],
      display_title: "Spike Bridge",
    });
    expect(skill.id).toBeTruthy();

    const session = await createBridgeSkillSession(app, base, skill.id);
    workerId = session.id as string;
    const rt = readRuntime(app.store.getSession(workerId!)!);
    expect(rt.mode).toBe("isolated");
    expect(typeof rt.config_dir).toBe("string");
    const configDir = rt.config_dir as string;

    // SHARED-FS materialization landed the whole custom tree into the ma-derived config_dir (the exact bytes
    // the worker will load), and the file-only nonce is in it — the same content the billed model reads out.
    const skillMdPath = join(configDir, "skills", "spike-bridge", "SKILL.md");
    expect(existsSync(skillMdPath)).toBe(true);
    expect(readFileSync(skillMdPath, "utf8")).toContain(nonce);

    // The enqueued work item threads THAT config_dir onto the worker spawn (B Task 3.2) → the worker's
    // CLAUDE_CONFIG_DIR IS the dir we just materialized into.
    const work: any = await engine.claimWork(60_000, Date.now());
    expect(work?.sessionId).toBe(workerId);
    expect(work.configDir).toBe(configDir);

    const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}`;
    const sdkUrl = sdkUrlFor({ port: DATA_PORT, sessionId: workerId! });
    const spawnFields = spawnFieldsFor({ sessionId: workerId!, sdkUrl, sessionIngressToken, epoch: 1, identity: work });
    const { buildSpawnInvocation } = await import("../../rc-bridge/broker/orchestrator.mjs");
    const inv: any = buildSpawnInvocation(spawnFields);
    mcpConfigPath = inv.mcpConfigPath;
    expect(inv.options.env.CLAUDE_CONFIG_DIR).toBe(configDir); // the worker WILL load skills from the materialized dir
    expect(existsSync(join(inv.options.env.CLAUDE_CONFIG_DIR, "skills", "spike-bridge", "SKILL.md"))).toBe(true);

    // eslint-disable-next-line no-console
    console.log(`[SB2 $0] shared-fs materialize OK: nonce in ${skillMdPath}; work.configDir==config_dir==worker CLAUDE_CONFIG_DIR (${configDir})`);
  } finally {
    delete process.env.MA_BRIDGE_SHARED_FS;
    if (mcpConfigPath) { try { rmSync(join(mcpConfigPath, ".."), { recursive: true, force: true }); } catch { /* best-effort */ } }
    if (workerId) { try { await app.fetch(new Request(`${base}/v1/sessions/${workerId}/archive`, { method: "POST" })); } catch { /* best-effort */ } }
    try { await app.shutdown(); } catch { /* best-effort */ }
    server.stop(true);
    for (const d of [dataDir, engineDir]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
  }
});

live(
  "SB2 (billed): a REAL shared-fs bridge worker LOADS + INVOKES an agent's declared custom skill end-to-end (file-only nonce surfaces + Skill tool fires) through the full bridge chain",
  async () => {
    preflight();
    process.env.MA_BRIDGE_SHARED_FS = "1"; // assert shared-fs → materialize into the ma-derived config_dir the worker loads

    const findings = mkdtempSync(join(tmpdir(), "sb2-live-findings-"));
    const dataDir = mkdtempSync(join(tmpdir(), "sb2-live-data-"));
    const { appendWire } = createWireLog(findings);

    const ready = deferred();
    const result = deferred<any>();
    let assistantText = "";
    let SID: string | null = null;
    // Un-fakeable oracle surface, read from the RAW worker stream (never the worker's self-report): the built-in
    // Skill tool_use blocks the worker emits, + the accumulated assistant text (where the file-only nonce lands).
    const toolUses: Array<{ name: string; input: any }> = [];

    const engineDir = mkdtempSync(join(tmpdir(), "sb2-live-engine-"));
    const engine = createEngine(engineDir);

    let appRef: ReturnType<typeof buildServer>;
    const server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
    const base = `http://127.0.0.1:${server.port}`;
    // sendToWorker frames the /v1 user turn onto the ccr-ingress data plane (composition's job, mirrors BP5).
    const app = buildServer({
      claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base, engine,
      sendToWorker: (_sid, ev) => { if (ev.type === "user.message") ingress.push(userTurn(textOf(ev))); },
    });
    appRef = app;

    const ingress = startIngress({
      port: DATA_PORT, useTls: true, certDir: CERT_DIR, capabilities: capabilitySet([], {}), appendWire,
      onSseOpen: () => ready.resolve(),
      onWorkerEvent: (parsed: any) => {
        if (SID) app.ingestWorkerEvent(SID, parsed);
        for (const e of parsed?.events ?? []) {
          const p = e.payload ?? {};
          if (p.type === "assistant") for (const b of p.message?.content ?? []) {
            if (b.type === "text") assistantText += b.text;
            if (b.type === "tool_use") toolUses.push({ name: b.name, input: b.input });
          }
          if (p.type === "result") result.resolve(p);
        }
      },
    });

    let worker: ReturnType<typeof nodeSpawn> | undefined;
    let scratchDir: string | undefined;
    let client: Client | undefined;
    const { nonce, skillMd } = makeNonceSkill();
    try {
      // ── 1. Upload the CUSTOM skill (real SDK client → POST /v1/skills). The nonce lives ONLY in this body.
      const conn = await connect(base, "sb2-live-driver");
      client = conn.client;
      const sdk = new Anthropic({ apiKey: "sk-dummy", baseURL: base, maxRetries: 0 });
      const skill = await sdk.beta.skills.create({
        files: [await toFile(Buffer.from(skillMd), "spike-bridge/SKILL.md")],
        display_title: "Spike Bridge",
      });
      expect(skill.id).toBeTruthy();

      // ── 2. Reach a callback-capable bridge session WITH the declared skill (mints token + identity + ma-derived
      // config_dir; MA_BRIDGE_SHARED_FS makes createSession materialize the skill into <config_dir>/skills/ NOW).
      const session = await createBridgeSkillSession(app, base, skill.id);
      SID = session.id as string;
      const rt = readRuntime(app.store.getSession(SID)!);
      const configDir = rt.config_dir as string;
      // GROUND-TRUTH: the file-only nonce is already on disk at the dir the worker will load from.
      const materialized = join(configDir, "skills", "spike-bridge", "SKILL.md");
      expect(existsSync(materialized)).toBe(true);
      expect(readFileSync(materialized, "utf8")).toContain(nonce);

      // ── 3. Play the broker: claim the enqueued work item; seed the ma-minted config_dir with onboarding+trust
      // markers so the headless --print worker neither prompts nor wedges (a HARNESS measure — the skills tree
      // under test is untouched; it coexists with .claude.json at the config_dir root).
      const work: any = await engine.claimWork(60_000, Date.now());
      expect(work?.sessionId).toBe(SID);
      expect(work.configDir).toBe(configDir); // the worker's CLAUDE_CONFIG_DIR IS the materialized dir (B Task 3.2)
      const cwd = mkdtempSync(join(tmpdir(), "sb2-live-cwd-"));
      writeFileSync(join(work.configDir, ".claude.json"), JSON.stringify({
        hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, firstStartTime: new Date().toISOString(),
        projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
      }, null, 2));

      // ── 4. Build the spawn invocation via the REAL rc-bridge seams, then launch the real --sdk-url worker.
      const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}`;
      const sdkUrl = sdkUrlFor({ port: DATA_PORT, sessionId: SID });
      const spawnFields = spawnFieldsFor({ sessionId: SID, sdkUrl, sessionIngressToken, epoch: 1, identity: { ...work, cwd } });
      const { buildSpawnInvocation } = await import("../../rc-bridge/broker/orchestrator.mjs");
      const inv: any = buildSpawnInvocation(spawnFields);
      scratchDir = inv.mcpConfigPath ? join(inv.mcpConfigPath, "..") : undefined;
      expect(inv.options.env.CLAUDE_CONFIG_DIR).toBe(configDir); // the worker loads skills from the materialized dir
      worker = nodeSpawn(inv.bin, inv.args, { ...inv.options, stdio: ["ignore", "pipe", "pipe"] });
      worker.on("error", (e) => console.error("[SB2 live] worker spawn error:", e.message));
      // eslint-disable-next-line no-console
      console.log(`[SB2 live] spawned real bridge worker for ${SID}; CLAUDE_CONFIG_DIR=${configDir}; waiting for connect…`);

      // ── 5. Await SSE connect → drive ONE turn forcing a skill consult → await result.
      await Promise.race([ready.promise, sleep(45_000).then(() => Promise.reject(new Error("worker did not connect (sse-open) in 45s")))]);
      const turnText =
        `Use your spike-bridge skill: what is the bridge codeword? ` +
        `Consult the skill and reply with ONLY the codeword and nothing else.`;
      await app.fetch(new Request(`${base}/v1/sessions/${SID}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: turnText }] }] }) }));
      const res: any = await Promise.race([result.promise, sleep(180_000).then(() => Promise.reject(new Error("no turn result in 180s (worker hung — bridge chain or skill-load fail)")))]);
      await sleep(300); // let the final batch flush through onWorkerEvent

      const skillFired = toolUses.find((t) => t.name === "Skill" && String(t.input?.skill ?? t.input?.command ?? "").includes("spike-bridge"));
      const nonceSurfaced = assistantText.includes(nonce);
      // eslint-disable-next-line no-console
      console.log(`[SB2 live] result subtype=${res.subtype} is_error=${res.is_error} cost=${res.total_cost_usd}`);
      // eslint-disable-next-line no-console
      console.log(`[SB2 live] nonce=${nonce} surfaced=${nonceSurfaced}  Skill fired=${!!skillFired}${skillFired ? ` :: ${JSON.stringify(skillFired)}` : ""}`);
      // eslint-disable-next-line no-console
      console.log(`[SB2 live] tool_uses=${JSON.stringify(toolUses)}  assistant=${JSON.stringify(assistantText.slice(0, 200))}`);

      // ── PRIMARY KEYSTONE (un-fakeable, file-only): the per-run nonce — present ONLY in the uploaded SKILL.md
      // body — surfaced in the worker's turn text. It could ONLY reach the model by being materialized (gated on
      // MA_BRIDGE_SHARED_FS) into the ma-derived config_dir, whose path the bridge work item threaded onto the
      // real worker's CLAUDE_CONFIG_DIR, then loaded by claude's skill loader. ma-api cannot invent it.
      expect(nonceSurfaced).toBe(true);
      // ── SECONDARY (corroborating, also un-fakeable): the built-in Skill tool fired for spike-bridge — the
      // mechanism by which the SKILL.md body reaches the model's context.
      expect(skillFired).toBeDefined();
    } finally {
      try { worker?.kill("SIGTERM"); } catch { /* best-effort */ }
      // Terminate the whole tree so no real claude child leaks.
      for (const s of app.store.listSessions({ limit: 1000 })) {
        try { await app.fetch(new Request(`${base}/v1/sessions/${s.id}/archive`, { method: "POST" })); } catch { /* best-effort */ }
      }
      try { await client?.close(); } catch { /* best-effort */ }
      try { ingress.stop(); } catch { /* best-effort */ }
      try { await app.shutdown(); } catch { /* best-effort */ }
      server.stop(true);
      delete process.env.MA_BRIDGE_SHARED_FS;
      if (scratchDir) { try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
      for (const d of [findings, dataDir, engineDir]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
    }
  },
  360_000,
);
