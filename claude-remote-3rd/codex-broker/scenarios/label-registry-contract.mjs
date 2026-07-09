/**
 * label-registry-contract — no-billing scenario for the durable label->thread
 * registry (per-sid files + in-memory Map authority) on the MCP face's manager
 * (src/mcp/manager.mjs). Drives a REAL CodexConnection over injected fake clients
 * and a REAL fs against a temp dataDir + fake sids, so every write/read/rename is
 * the production code path at $0.
 *
 * Concurrency model under test (design, 3 rounds of adversarial review):
 *   - each manager (= a session) writes ONLY its own `codex-thread-registry-<sid>.json`
 *     (single writer, no lock); the in-memory Map is authority, flushed whole via
 *     temp+rename atomic replace.
 *   - resume-by-label resolves: own sid first, else scan all sibling files
 *     (skipping entries past the age-cap); exactly-1 wins, multi = ambiguous error,
 *     0 = miss error; owner_sid narrows to one sid.
 *   - prune only ever mutates the OWN sid file (resume-miss on an own-sid label);
 *     a cross-sid stale entry is left for its owning session / age-cap.
 *
 * Run: bun scenarios/label-registry-contract.mjs
 */
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient, lastSent } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

// A connectFn that mints a fresh fake client per spawn. THREAD_START returns the
// full thread object (id + sessionId + path) so we can assert the registry
// captures all three fields; THREAD_RESUME is recorded (default {} response) so
// resume-by-label's resolved thread_id is observable via lastSent.
function fakeConnector({ rejectResume = new Set(), idPrefix = "thr" } = {}) {
  const clients = [];
  let threadSeq = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      pid: 2000 + clients.length,
      responses: {
        [METHOD.THREAD_START]: () => {
          const n = ++threadSeq;
          return { thread: { id: `${idPrefix}_${n}`, sessionId: `sess_${n}`, path: `/rollouts/${idPrefix}_${n}.jsonl` } };
        },
        [METHOD.THREAD_RESUME]: (p) => {
          if (rejectResume.has(p.threadId)) throw new Error(`invalid session id: ${p.threadId}`);
          return { thread: { id: p.threadId } };
        },
        [METHOD.TURN_START]: () => ({ turn: { id: "turn_x", status: "inProgress" } }),
        [METHOD.TURN_INTERRUPT]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

function mgr(dir, sid, extra = {}) {
  const { connectFn } = fakeConnector(extra.connector ?? {});
  return new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, dataDir: dir, sid, ...extra.opts });
}

function regFile(dir, sid) {
  return join(dir, `codex-thread-registry-${sid}.json`);
}
function readReg(dir, sid) {
  return JSON.parse(readFileSync(regFile(dir, sid), "utf8"));
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
  try {
    // ---- 1. start(label=X) writes own-sid file with the full 3-field entry ----
    {
      const m = mgr(dir, "sidA");
      const r = await m.start({ label: "task-x" });
      const reg = readReg(dir, "sidA");
      check("start(label) writes own-sid registry file", !!reg["task-x"]);
      check("registry entry captures thread_id", reg["task-x"].thread_id === r.thread_id);
      check("registry entry captures session_id + rollout_path (3-field capture)",
        reg["task-x"].session_id === "sess_1" && reg["task-x"].rollout_path === "/rollouts/thr_1.jsonl");
      check("registry entry stamps updated_at", typeof reg["task-x"].updated_at === "number");
    }

    // ---- 2. resume-by-label hits own sid -> resolves the correct thread_id ----
    {
      const dir2 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        const m1 = mgr(dir2, "sidR");
        const started = await m1.start({ label: "resume-me" });
        // A fresh manager (new session/restart) sharing the SAME sid + dataDir
        // loads the registry from file in its constructor.
        const { connectFn, clients } = fakeConnector();
        const m2 = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, dataDir: dir2, sid: "sidR" });
        const r = await m2.resume({ label: "resume-me" });
        const sent = lastSent(clients[0], METHOD.THREAD_RESUME);
        check("resume-by-label issues thread/resume with the registry's thread_id",
          sent && sent.params.threadId === started.thread_id);
        check("resume-by-label attaches a handle labeled by the same label", r.handle === "resume-me" && m2.handles.has("resume-me"));
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    }

    // ---- 3. two sids write own files -> no cross-overwrite (no lost entries) ----
    {
      const dir3 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        const mA = mgr(dir3, "s1");
        const mB = mgr(dir3, "s2");
        await mA.start({ label: "only-A" });
        await mB.start({ label: "only-B" });
        // same label from both sids — each keeps its own thread_id, no overwrite
        const dupA = await mA.start({ label: "dup" });
        const dupB = await mB.start({ label: "dup" });
        const regA = readReg(dir3, "s1");
        const regB = readReg(dir3, "s2");
        check("sid s1 file holds its own labels only", !!regA["only-A"] && !!regA["dup"] && !regA["only-B"]);
        check("sid s2 file holds its own labels only", !!regB["only-B"] && !!regB["dup"] && !regB["only-A"]);
        check("same label across sids keeps each own thread_id (no overwrite / lost entry)",
          regA["dup"].thread_id === dupA.thread_id && regB["dup"].thread_id === dupB.thread_id);
      } finally {
        rmSync(dir3, { recursive: true, force: true });
      }
    }

    // ---- 4. same label -> DISTINCT threads across sids -> resume-by-label (no owner_sid) is ambiguous ----
    {
      const dir4 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        // Distinct id prefixes => a1 and a2 hold GENUINELY different threads under the
        // same label (not the same thread scattered — that case is scenario 4b).
        await (mgr(dir4, "a1", { connector: { idPrefix: "thrA" } })).start({ label: "amb" });
        await (mgr(dir4, "a2", { connector: { idPrefix: "thrB" } })).start({ label: "amb" });
        const m = mgr(dir4, "reader"); // own registry has no "amb"
        let msg = "";
        try { await m.resume({ label: "amb" }); } catch (e) { msg = String(e.message); }
        check("distinct-thread same label reports an ambiguity error (never silently crosses threads)",
          /ambiguous across 2 distinct threads/i.test(msg) && /owner_sid/.test(msg));
        // owner_sid disambiguates
        const { connectFn, clients } = fakeConnector();
        const m2 = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, dataDir: dir4, sid: "reader2" });
        const expected = readReg(dir4, "a1")["amb"].thread_id;
        await m2.resume({ label: "amb", owner_sid: "a1" });
        check("owner_sid narrows an ambiguous label to that sid's thread_id",
          lastSent(clients[0], METHOD.THREAD_RESUME).params.threadId === expected);
      } finally {
        rmSync(dir4, { recursive: true, force: true });
      }
    }

    // ---- 4b. SAME thread scattered across sids -> bare-label resume is NOT ambiguous ----
    // A successful cross-sid resume writes the label back into the resumer's OWN sid
    // (_registerLabel), so ONE thread's label lands in multiple sid files. Ambiguity
    // is judged by DISTINCT thread_id, not session count: all references to one thread
    // resolve cleanly (spec: same thread multi-reference is unambiguous). Without this
    // dedup a bare label would die "ambiguous" 2 hops after its first cross-sid resume.
    // (revert-red proof: swapping the `new Set(hits.map(...thread_id)).size > 1` guard
    // back to `hits.length > 1` reds the two checks below — a 2-hit same-thread label
    // wrongly reports ambiguity. Verified 2026-07-10.)
    {
      const dir4b = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        const started = await (mgr(dir4b, "origin")).start({ label: "shared" });
        // sid "hop" resumes by label -> resolves to origin's thread, then writes the
        // SAME thread_id back into its OWN file: now 2 files reference one thread.
        const { connectFn: cfHop } = fakeConnector();
        const hop = new McpCodexManager({ cwd: "/repo", connectFn: cfHop, authCheck: () => {}, dataDir: dir4b, sid: "hop" });
        await hop.resume({ label: "shared" });
        const regOrigin = readReg(dir4b, "origin");
        const regHop = readReg(dir4b, "hop");
        check("cross-sid resume writes the label back into the resumer's own file (same thread_id scattered)",
          regHop["shared"].thread_id === started.thread_id && regOrigin["shared"].thread_id === started.thread_id);
        // a THIRD session bare-label resumes: 2 hits, ONE distinct thread -> resolves,
        // no false ambiguity (this is exactly the "2 hops and bare label dies" bug).
        const { connectFn, clients } = fakeConnector();
        const reader = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, dataDir: dir4b, sid: "reader3" });
        let msg = "";
        let resolved = false;
        try { await reader.resume({ label: "shared" }); resolved = true; } catch (e) { msg = String(e.message); }
        check("same thread scattered across sids resolves without ambiguity (dedup by thread_id)",
          resolved && lastSent(clients[0], METHOD.THREAD_RESUME).params.threadId === started.thread_id);
        check("no false ambiguity error when all hits point at one thread", msg === "");
      } finally {
        rmSync(dir4b, { recursive: true, force: true });
      }
    }

    // ---- 5. miss (no such label) + owner_sid pointing at a nonexistent sid -> loud ----
    {
      const dir5 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        const m = mgr(dir5, "m1");
        await m.start({ label: "present" });
        let missMsg = "";
        try { await m.resume({ label: "absent" }); } catch (e) { missMsg = String(e.message); }
        check("resume-by-label miss reports no-thread-found", /no thread found for label "absent"/i.test(missMsg));
        let ownerMsg = "";
        try { await m.resume({ label: "present", owner_sid: "ghost-sid" }); } catch (e) { ownerMsg = String(e.message); }
        check("owner_sid pointing at a nonexistent sid fails loud", /no thread found/i.test(ownerMsg));
        let neither = "";
        try { await m.resume({}); } catch (e) { neither = String(e.message); }
        check("resume with neither thread_id nor label fails loud", /thread_id or label/i.test(neither));
      } finally {
        rmSync(dir5, { recursive: true, force: true });
      }
    }

    // ---- 6. atomicity: temp+rename leaves no .tmp residue; file is complete JSON ----
    {
      const dir6 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        const m = mgr(dir6, "atomic");
        await m.start({ label: "one" });
        await m.start({ label: "two" });
        await m.start({ label: "three" });
        const files = readdirSync(dir6);
        check("no .tmp residue after temp+rename replace", !files.some((f) => f.endsWith(".tmp")));
        const reg = readReg(dir6, "atomic"); // parses => complete, non-torn JSON
        check("registry file is complete after multiple upserts", !!reg.one && !!reg.two && !!reg.three);
      } finally {
        rmSync(dir6, { recursive: true, force: true });
      }
    }

    // ---- 7. prune: own-sid resume-miss deletes own entry; cross-sid miss leaves theirs ----
    // (revert-red proof: disabling the `resolved.ownLabel && prune` line in manager.mjs
    // reds ONLY "own-sid resume-miss prunes ... OWN file" — this test is non-vacuous.)
    {
      const dir7 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        // own-sid prune: seed via one manager, resume via a fresh same-sid manager
        // whose connector REJECTS the resume (stale rollout).
        const seed = mgr(dir7, "owner");
        const started = await seed.start({ label: "stale-own" });
        const { connectFn } = fakeConnector({ rejectResume: new Set([started.thread_id]) });
        const owner2 = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {}, dataDir: dir7, sid: "owner" });
        let failed = false;
        try { await owner2.resume({ label: "stale-own" }); } catch { failed = true; }
        check("own-sid resume-miss surfaces the failure loudly", failed);
        const regOwner = existsSync(regFile(dir7, "owner")) ? readReg(dir7, "owner") : {};
        check("own-sid resume-miss prunes the dead label from the OWN file", !regOwner["stale-own"]);

        // cross-sid: reader resolves a label living ONLY in sid "other"; resume
        // fails -> reader must NOT touch other's file (single-writer).
        const other = mgr(dir7, "other");
        const otherStarted = await other.start({ label: "stale-cross" });
        const { connectFn: cf2 } = fakeConnector({ rejectResume: new Set([otherStarted.thread_id]) });
        const reader = new McpCodexManager({ cwd: "/repo", connectFn: cf2, authCheck: () => {}, dataDir: dir7, sid: "reader" });
        let xfailed = false;
        try { await reader.resume({ label: "stale-cross" }); } catch { xfailed = true; }
        check("cross-sid resume-miss surfaces the failure loudly", xfailed);
        const regOther = readReg(dir7, "other");
        check("cross-sid resume-miss leaves the OTHER sid's file untouched (never a cross-writer)",
          !!regOther["stale-cross"] && regOther["stale-cross"].thread_id === otherStarted.thread_id);
      } finally {
        rmSync(dir7, { recursive: true, force: true });
      }
    }

    // ---- 8. age-cap: a stale sibling entry is skipped in the cross-sid scan ----
    {
      const dir8 = mkdtempSync(join(tmpdir(), "codex-label-registry-"));
      try {
        // an "old" session writes at clock 1000; a "fresh" one at clock 1e9. Distinct
        // id prefixes => genuinely different threads, so without the age-cap the scan
        // WOULD be ambiguous (2 distinct threads) — the age-cap is what disambiguates.
        const { connectFn: cfOld } = fakeConnector({ idPrefix: "thrOld" });
        const mOld = new McpCodexManager({ cwd: "/repo", connectFn: cfOld, authCheck: () => {}, dataDir: dir8, sid: "old", now: () => 1000 });
        await mOld.start({ label: "aged" });
        const { connectFn: cfFresh } = fakeConnector({ idPrefix: "thrFresh" });
        const mFresh = new McpCodexManager({ cwd: "/repo", connectFn: cfFresh, authCheck: () => {}, dataDir: dir8, sid: "fresh", now: () => 1_000_000_000 });
        const freshStarted = await mFresh.start({ label: "aged" });
        // scanning session: now=1e9, ageCap=1e6 -> old (age ~1e9) skipped, fresh kept.
        const { connectFn, clients } = fakeConnector();
        const scan = new McpCodexManager({
          cwd: "/repo", connectFn, authCheck: () => {}, dataDir: dir8, sid: "scan",
          now: () => 1_000_000_000, registryAgeCapMs: 1_000_000
        });
        await scan.resume({ label: "aged" }); // would be ambiguous if age-cap didn't skip the old one
        check("age-cap skips a stale sibling entry so the scan resolves unambiguously to the fresh one",
          lastSent(clients[0], METHOD.THREAD_RESUME).params.threadId === freshStarted.thread_id);
      } finally {
        rmSync(dir8, { recursive: true, force: true });
      }
    }

    console.log(failures === 0 ? "\nLABEL-REGISTRY-CONTRACT: PASS (real fs temp dir + fake sids, $0)" : `\nFAIL: ${failures} check(s)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
