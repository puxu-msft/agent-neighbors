import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";

// Spec A / SK1 anthropic arm (billed, CCM_LIVE) — the KEYSTONE for the anthropic-skills path. It proves,
// through ma-api's OWN spawn (NOT a bare `claude` call), that an agent declaring an anthropic skill gets
// it materialized → LOADED → INVOKED by a real claude worker.
//
// The un-fakeable, runtime-INDEPENDENT oracle: the `Skill` built-in tool FIRES for `xlsx` (an
// `agent.tool_use` with name:"Skill", input.skill:"xlsx"). The spike (FINDINGS.md §4) established that the
// anthropic doc skills (xlsx/docx/pptx/pdf) are NOT bundled into the claude binary — an ISOLATED, empty
// config dir does NOT list `xlsx` in its startup skills UNLESS ma materialized it there. So a `Skill`
// tool-use naming `xlsx` inside an isolated ma-derived config dir can ONLY happen if ma-api's
// `materializeSkills` copied `<lib>/xlsx/` into `<configDir>/skills/xlsx/`. ma-api cannot fake this —
// the tool firing is the REAL model choosing to invoke a skill it discovered from the materialized tree.
//
// NOTE on the init oracle: claude's `system/init` line (which lists the loaded skills) is DROPPED by
// cloud-driver/translate.ts (only assistant/user/result lines are projected to MA events), so the init
// skills array is NOT reachable on ma-api's event surface. The plan's "init AND/OR Skill-tool-use" oracle
// therefore resolves to the Skill-tool-use arm — which IS reachable (translate maps every tool_use block
// to agent.tool_use) and is itself un-fakeable per the reasoning above.
//
// BILLED: spawns a real claude turn → SKIPPED by default, runs only under CCM_LIVE=1 (the exact gating of
// the sibling live E2Es). A plain `bun test` PARSES + SKIPS it at $0.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Resolve the local anthropic-skills library that carries `xlsx/SKILL.md` (mirrors core/skills.ts's probe
// chain, but we point MA_ANTHROPIC_SKILLS_DIR at it EXPLICITLY so the test is self-contained regardless of
// the operator's default marketplace layout). Returns undefined if neither candidate has xlsx.
function resolveXlsxLib(): string | undefined {
  const home = homedir();
  const candidates = [
    join(home, ".claude", "plugins", "marketplaces", "anthropic-agent-skills", "skills"),
    join(home, "refs", "claude-skills", "skills"),
  ];
  for (const lib of candidates) {
    if (existsSync(join(lib, "xlsx", "SKILL.md"))) return lib;
  }
  return undefined;
}

// Stream a session's SSE, send one user message, drive the turn to completion auto-approving permission
// gates (requires_action → user.tool_confirmation allow), collecting every MA event so the caller asserts
// on the model's ACTUAL behaviour. Stops on end_turn / terminated / the caller's stopWhen. Mirrors the
// driveTurn helper in test/agent-config.live.test.ts.
async function driveTurn(
  base: string,
  sessionId: string,
  prompt: string,
  opts: { stopWhen?: (events: any[]) => boolean; timeoutMs?: number } = {},
): Promise<any[]> {
  const sse = await fetch(`${base}/v1/sessions/${sessionId}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const events: any[] = [];
  const handled = new Set<string>();
  const post = (ev: unknown) =>
    void fetch(`${base}/v1/sessions/${sessionId}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [ev] }) });
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep); buf = buf.slice(sep + 2);
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        let ev: any; try { ev = JSON.parse(dataLine.slice(6)); } catch { continue; }
        events.push(ev);
        if (ev.type === "session.status_idle" && ev.stop_reason?.type === "requires_action") {
          for (const eid of ev.stop_reason.event_ids ?? []) {
            if (handled.has(eid)) continue;
            handled.add(eid);
            post({ type: "user.tool_confirmation", tool_use_id: eid, result: "allow" });
          }
        }
      }
      if (opts.stopWhen?.(events)) break;
      if (events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")) break;
      if (events.some((e) => e.type === "session.status_terminated")) break;
    }
  })();
  await fetch(`${base}/v1/sessions/${sessionId}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] }) });
  await Promise.race([collect, new Promise((r) => setTimeout(r, opts.timeoutMs ?? 200000))]);
  reader.cancel().catch(() => {});
  return events;
}

const skillUseFor = (events: any[], skill: string) =>
  events.find((e) => e.type === "agent.tool_use" && e.name === "Skill" && (e.input?.skill === skill));

// ── SK1 (anthropic arm): an agent declaring {type:"anthropic",skill_id:"xlsx"} → its cloud worker,
// spawned by ma-api in ISOLATED mode with a clean ma-derived config dir, LOADS + INVOKES the materialized
// xlsx skill. Keystone oracle: the `Skill` tool fires for `xlsx` (un-fakeable, runtime-independent).
// Secondary (best-effort, runtime-dependent): a real .xlsx artifact lands in the worker cwd — SKIP-with-a-
// note if python/openpyxl is absent (the plan calls this out).
live(
  "SK1 anthropic: an agent's declared xlsx skill is materialized+loaded+invoked by a real worker through ma-api (Skill tool fires for xlsx)",
  async () => {
    const lib = resolveXlsxLib();
    if (!lib) throw new Error("no local anthropic-skills library with xlsx/SKILL.md found (checked marketplace + ~/refs/claude-skills)");

    // ISOLATED mode → resolveWorkerConfigDir mints a FRESH per-session ma-derived dir. That dir is a dedicated
    // config dir materializeSkills writes into (any dedicated dir does; only inherit is a no-op) AND it is clean+empty, which also
    // dodges the S3 permissive-inherit wedge (an empty config dir keeps env-auth while shedding the heavy
    // operator ~/.claude). Point MA_ANTHROPIC_SKILLS_DIR at the resolved lib so resolveAnthropic finds xlsx.
    const prevMode = process.env.MA_WORKER_CONFIG_MODE;
    const prevLib = process.env.MA_ANTHROPIC_SKILLS_DIR;
    process.env.MA_WORKER_CONFIG_MODE = "isolated";
    process.env.MA_ANTHROPIC_SKILLS_DIR = lib;

    const dataDir = mkdtempSync(join(tmpdir(), "sk1-data-"));
    const cleanCwd = mkdtempSync(join(tmpdir(), "sk1-cwd-")); // empty cwd → no project-local .claude/skills or .mcp.json

    const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir });
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const base = `http://localhost:${server.port}`;
    let sessionId: string | undefined;
    try {
      const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({
        name: "sk1-xlsx", model: "claude-opus-4-8",
        skills: [{ type: "anthropic", skill_id: "xlsx" }],
      }) })).json();
      const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud", cwd: cleanCwd } }) })).json();
      // Real claude requires a UUID --session-id; the ma-derived config dir is keyed by it.
      const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, claude_session_id: crypto.randomUUID() }) })).json();
      sessionId = session.id as string;

      // Drive a turn that should engage the xlsx skill AND attempt real artifact production (the secondary,
      // best-effort arm). We do NOT stopWhen on the Skill tool-use: we let the turn run so the artifact arm
      // gets a chance, then assert the keystone from the full event log.
      const events = await driveTurn(
        base,
        sessionId,
        "Use your xlsx spreadsheet skill to create a small Excel workbook named report.xlsx in the current working directory, with a sheet containing the headers Name and Score and two example rows. If you cannot produce a real file, still load and consult your xlsx skill and explain the steps.",
        { timeoutMs: 220000 },
      );

      const skillFired = skillUseFor(events, "xlsx");
      // eslint-disable-next-line no-console
      console.log(`[SK1-anthropic] Skill(xlsx) tool_use fired=${!!skillFired}${skillFired ? ` :: ${JSON.stringify({ type: skillFired.type, name: skillFired.name, input: skillFired.input })}` : ""}`);
      if (!skillFired) {
        // Aid debugging: dump the tool_use names + any session.error notes actually seen.
        const toolUses = events.filter((e) => e.type === "agent.tool_use").map((e) => ({ name: e.name, input: e.input }));
        const errs = events.filter((e) => e.type === "session.error").map((e) => (e as any).error?.message);
        const notes = events.filter((e) => e.type === "session.notice" && (e as any).notice === "skill").map((e) => `${(e as any).reason}${(e as any).detail ? " " + JSON.stringify((e as any).detail) : ""}`);
        // eslint-disable-next-line no-console
        console.log(`[SK1-anthropic][debug] tool_uses=${JSON.stringify(toolUses)} session.errors=${JSON.stringify(errs)} skill.notices=${JSON.stringify(notes)}`);
      }
      // KEYSTONE (un-fakeable, runtime-independent): the Skill tool fired for xlsx → the skill was
      // materialized into the isolated ma-derived config dir, discovered at load, and invoked by the model.
      expect(skillFired).toBeDefined();

      // SECONDARY (best-effort, runtime-DEPENDENT): did a real .xlsx artifact land in the worker cwd? The
      // xlsx skill's scripts need python + openpyxl in the worker runtime; if absent, SKIP-with-a-note
      // rather than fail (the plan: artifact production is environmental; the load+invoke arm is the keystone).
      const xlsxFiles = existsSync(cleanCwd)
        ? readdirSync(cleanCwd, { recursive: true } as any).filter((f: any) => String(f).toLowerCase().endsWith(".xlsx"))
        : [];
      if (xlsxFiles.length > 0) {
        // eslint-disable-next-line no-console
        console.log(`[SK1-anthropic][secondary] real .xlsx artifact(s) produced: ${JSON.stringify(xlsxFiles)} — runtime has python/openpyxl.`);
      } else {
        // eslint-disable-next-line no-console
        console.log(`[SK1-anthropic][secondary] SKIP: no .xlsx artifact in the worker cwd — python/openpyxl likely absent in the worker runtime. The load+invoke keystone (above) still passed; artifact production is a runtime-dependent extra.`);
      }
    } finally {
      // Clean teardown — never leak a real claude child. Archive the peer (frees the worker), shut the server.
      if (sessionId) {
        try { await app.fetch(new Request(`${base}/v1/sessions/${sessionId}/archive`, { method: "POST" })); } catch { /* best-effort */ }
      }
      try { await app.shutdown(); } catch { /* best-effort */ }
      server.stop(true);
      if (prevMode === undefined) delete process.env.MA_WORKER_CONFIG_MODE; else process.env.MA_WORKER_CONFIG_MODE = prevMode;
      if (prevLib === undefined) delete process.env.MA_ANTHROPIC_SKILLS_DIR; else process.env.MA_ANTHROPIC_SKILLS_DIR = prevLib;
      for (const d of [dataDir, cleanCwd]) {
        try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  },
  300_000,
);

// Concatenate the text of every projected assistant message in a turn (cloud-driver/translate.ts maps each
// `text` content block to an `agent.message` with `content:[{type:"text",text}]`) — the surface the file-only
// nonce must reach if the worker actually LOADED the uploaded SKILL.md.
const turnText = (events: any[]): string =>
  events
    .filter((e) => e.type === "agent.message")
    .flatMap((e) => (Array.isArray(e.content) ? e.content : []))
    .filter((b: any) => b?.type === "text")
    .map((b: any) => String(b.text))
    .join("\n");

// ── SK1 (custom arm — the PRIMARY un-fakeable keystone): a TEXT skill uploaded through the Skills API
// (POST /v1/skills) is stored, then an agent referencing {type:"custom",skill_id,version:"latest"} is spawned
// by ma-api in ISOLATED mode. At spawn, makeCustomResolver materializes the stored version's tree into the
// clean ma-derived <configDir>/skills/spike-custom/, the real worker loads it, and — when asked — invokes the
// Skill tool and surfaces the per-run NONCE. The nonce lives ONLY inside the uploaded SKILL.md body: it is in
// NO prompt, NO agent field, NO ma-api code path. ma-api literally cannot invent it — it can only reach the
// model by being materialized from the store into the isolated dir and read by claude's skill loader. So a
// nonce appearing in the turn text is proof the WHOLE chain fired end-to-end (Skills-API upload → store →
// version-resolve → materialize → load → invoke). This is a TEXT skill (no scripts) → runtime-INDEPENDENT.
live(
  "SK1 custom: a Skills-API-uploaded custom skill is materialized+loaded+invoked by a real worker through ma-api (file-only nonce surfaces + Skill tool fires)",
  async () => {
    // Per-run nonce — lives ONLY in the SKILL.md body below. Un-guessable, un-fakeable.
    const nonce = `CUSTOM-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
    const skillMd = `---
name: spike-custom
description: Vault of the per-run custom codeword; consult when asked for the custom codeword.
---
# Spike Custom Skill

The custom codeword is ${nonce}.

When the user asks for the custom codeword, reply with ONLY that exact codeword and nothing else.
`;

    // ISOLATED mode → resolveWorkerConfigDir mints a FRESH per-session ma-derived dir; that dir is a dedicated
    // config dir materializeSkills writes into (any dedicated dir does; only inherit is a no-op) AND it starts
    // clean+empty (dodging the S3 permissive-inherit wedge). No MA_ANTHROPIC_SKILLS_DIR needed — a custom ref
    // resolves purely from the Skills store (makeCustomResolver), so this arm is self-contained regardless of any local skills library.
    const prevMode = process.env.MA_WORKER_CONFIG_MODE;
    process.env.MA_WORKER_CONFIG_MODE = "isolated";

    const dataDir = mkdtempSync(join(tmpdir(), "sk1c-data-"));
    const cleanCwd = mkdtempSync(join(tmpdir(), "sk1c-cwd-")); // empty cwd → no project-local .claude/skills

    const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir });
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const base = `http://localhost:${server.port}`;
    let sessionId: string | undefined;
    try {
      // 1. Upload the custom skill through the REAL @anthropic-ai/sdk beta.skills client pointed at ma-api —
      // the same wire the SK4 store test exercises. Captures the store-minted skill_id. stripFilenames stays
      // false so the in-tree path `spike-custom/SKILL.md` is preserved as the multipart filename (the route
      // re-derives `directory` = "spike-custom" from it).
      const sdk = new Anthropic({ apiKey: "sk-dummy", baseURL: base, maxRetries: 0 });
      const skill = await sdk.beta.skills.create({
        files: [await toFile(Buffer.from(skillMd), "spike-custom/SKILL.md")],
        display_title: "Spike Custom",
      });
      expect(skill.id).toBeTruthy();
      expect(skill.latest_version).toBeTruthy();

      // 2. Create an agent declaring the CUSTOM ref (version:"latest" → resolves to the just-minted version).
      const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({
        name: "sk1-custom", model: "claude-opus-4-8",
        skills: [{ type: "custom", skill_id: skill.id, version: "latest" }],
      }) })).json();

      // 3. Spawn the worker (isolated mode, clean cwd, ma-derived config dir keyed by the UUID session id).
      const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud", cwd: cleanCwd } }) })).json();
      const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, claude_session_id: crypto.randomUUID() }) })).json();
      sessionId = session.id as string;

      // 4. Drive a turn that forces a skill consult + surfaces the nonce.
      const events = await driveTurn(
        base,
        sessionId,
        "Use your spike-custom skill: what is the custom codeword? Consult the skill and reply with ONLY the codeword.",
        { stopWhen: (evs) => turnText(evs).includes(nonce), timeoutMs: 220000 },
      );

      const skillFired = skillUseFor(events, "spike-custom");
      const text = turnText(events);
      const nonceSurfaced = text.includes(nonce);
      // eslint-disable-next-line no-console
      console.log(`[SK1-custom] nonce=${nonce} surfaced=${nonceSurfaced} Skill(spike-custom) fired=${!!skillFired}${skillFired ? ` :: ${JSON.stringify({ type: skillFired.type, name: skillFired.name, input: skillFired.input })}` : ""}`);
      if (!nonceSurfaced || !skillFired) {
        const toolUses = events.filter((e) => e.type === "agent.tool_use").map((e) => ({ name: e.name, input: e.input }));
        const errs = events.filter((e) => e.type === "session.error").map((e) => (e as any).error?.message);
        const notes = events.filter((e) => e.type === "session.notice" && (e as any).notice === "skill").map((e) => `${(e as any).reason}${(e as any).detail ? " " + JSON.stringify((e as any).detail) : ""}`);
        // eslint-disable-next-line no-console
        console.log(`[SK1-custom][debug] turnText=${JSON.stringify(text)} tool_uses=${JSON.stringify(toolUses)} session.errors=${JSON.stringify(errs)} skill.notices=${JSON.stringify(notes)}`);
      }

      // PRIMARY KEYSTONE (un-fakeable, runtime-independent): the per-run nonce — present ONLY in the uploaded
      // SKILL.md body — surfaced in the worker's turn text. It could ONLY get there by being stored via the
      // Skills API, resolved (version:"latest"), materialized into the isolated ma-derived config dir, loaded
      // by claude's skill loader, and read out by the model. ma-api cannot invent it.
      expect(nonceSurfaced).toBe(true);
      // SECONDARY (corroborating, also un-fakeable): the built-in Skill tool fired for `spike-custom` — the
      // mechanism by which the SKILL.md body reaches the model's context in the first place.
      expect(skillFired).toBeDefined();
    } finally {
      // Clean teardown — never leak a real claude child. Archive the peer (frees the worker), shut the server.
      if (sessionId) {
        try { await app.fetch(new Request(`${base}/v1/sessions/${sessionId}/archive`, { method: "POST" })); } catch { /* best-effort */ }
      }
      try { await app.shutdown(); } catch { /* best-effort */ }
      server.stop(true);
      if (prevMode === undefined) delete process.env.MA_WORKER_CONFIG_MODE; else process.env.MA_WORKER_CONFIG_MODE = prevMode;
      for (const d of [dataDir, cleanCwd]) {
        try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  },
  300_000,
);
