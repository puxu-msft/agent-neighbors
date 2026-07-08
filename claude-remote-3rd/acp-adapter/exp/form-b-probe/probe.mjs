// Form-B Phase 0 de-risk probe (D7 / design §6b) — KEPT under exp/ per repo PoC-retention.
//
// Validates the single most load-bearing architectural bet of the Form-B hybrid shim:
//   (1) the SDK calls options.spawnClaudeCodeProcess(o) with a resolved
//       { command, args, cwd, env, signal };
//   (2) a wrapped SpawnedProcess (PassThrough stdin/stdout piped to a REAL spawned child)
//       flows stream-json frames end-to-end;
//   (3) propagating stdin `.end()` triggers the CLI's GRACEFUL shutdown (child exits fast,
//       well under the SDK's ~2 s hard-kill grace) rather than a forced kill.
//
// It runs against a REAL (billed) `claude`: ONE short turn is enough. Do NOT loop many turns.
//
// Outputs (dumped next to this file / into ../test/fixtures on request):
//   - console log of every o.command / o.args, and every SpawnedProcess method the SDK touches
//   - frame count observed on the child's stdout (outTap)
//   - measured ms from stdin-EOF (inTap 'finish') to child 'exit' (the graceful-teardown timing)
//   - raw stream-json in/out captured for the fixture step
//
// Run:  node exp/form-b-probe/probe.mjs   (from acp-adapter/, so the local SDK resolves)
//       (bun exp/form-b-probe/probe.mjs also works — runtime-agnostic)

import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";

const HERE = dirname(fileURLToPath(import.meta.url));
const now = () => Number(process.hrtime.bigint() / 1000n) / 1000; // ms, high-res

// ---- observation state -------------------------------------------------------
const methodsExercised = new Set(); // which SpawnedProcess members the SDK actually touched
const spawnCalls = []; // every { command, args, cwd } handed to us
let framesOut = 0; // stream-json frames observed on the child's stdout
const inChunks = []; // raw bytes the SDK wrote to stdin  (→ fixture .in.jsonl)
const outChunks = []; // raw bytes the child wrote to stdout (→ fixture .out.jsonl)

let tStdinEnd = null; // ms when the SDK ended stdin (inTap 'finish')
let tChildExit = null; // ms when the real child fired 'exit'
let childExitInfo = null; // { code, signal }
let killCalls = []; // any kill(signal) the SDK issued (would indicate forced path)
let childRef = null;

function note(name) {
  methodsExercised.add(name);
}

// Count newline-delimited JSON frames in a Buffer (stream-json is NDJSON).
function countFrames(buf) {
  let n = 0;
  for (const b of buf) if (b === 0x0a) n++;
  return n;
}

const opts = {
  // The bet under test. Log the resolved opts, spawn a REAL child, wrap with taps.
  spawnClaudeCodeProcess(o) {
    spawnCalls.push({ command: o.command, args: o.args, cwd: o.cwd });
    console.log("[spawn] command =", JSON.stringify(o.command));
    console.log("[spawn] args    =", JSON.stringify(o.args));
    console.log("[spawn] cwd     =", JSON.stringify(o.cwd));
    console.log("[spawn] signal  =", o.signal instanceof AbortSignal ? "AbortSignal" : typeof o.signal);
    console.log("[spawn] env keys=", Object.keys(o.env ?? {}).length, "(has ANTHROPIC_API_KEY:", "ANTHROPIC_API_KEY" in (o.env ?? {}), ")");

    const child = spawn(o.command, o.args, {
      cwd: o.cwd,
      env: o.env,
      signal: o.signal,
      stdio: ["pipe", "pipe", "inherit"],
    });
    childRef = child;

    // stdin: SDK writes into inTap; inTap.pipe(child.stdin) forwards bytes AND propagates
    // .end() → child gets EOF on stdin. This is the graceful-shutdown trigger under test.
    const inTap = new PassThrough();
    inTap.on("data", (c) => inChunks.push(Buffer.from(c)));
    inTap.on("finish", () => {
      // The SDK called inTap.end(); pipe forwards EOF to the child's stdin now.
      if (tStdinEnd === null) {
        tStdinEnd = now();
        console.log(`[stdin] EOF at t=${tStdinEnd.toFixed(1)}ms — child should exit gracefully soon`);
      }
    });
    inTap.pipe(child.stdin);

    // stdout: child → outTap; count frames + capture raw for the fixture.
    const outTap = new PassThrough();
    child.stdout.pipe(outTap);
    outTap.on("data", (c) => {
      const buf = Buffer.from(c);
      outChunks.push(buf);
      framesOut += countFrames(buf);
    });

    child.on("exit", (code, signal) => {
      tChildExit = now();
      childExitInfo = { code, signal };
      const delta = tStdinEnd !== null ? (tChildExit - tStdinEnd).toFixed(1) : "n/a";
      console.log(`[exit] child exit code=${code} signal=${signal} at t=${tChildExit.toFixed(1)}ms — ${delta}ms after stdin EOF`);
    });

    // The wrapped SpawnedProcess. Every member logs so we learn what the SDK exercises.
    return {
      get stdin() {
        note("stdin");
        return inTap;
      },
      get stdout() {
        note("stdout");
        return outTap;
      },
      get killed() {
        note("killed");
        return child.killed;
      },
      get exitCode() {
        note("exitCode");
        return child.exitCode;
      },
      kill(sig) {
        note("kill");
        killCalls.push(sig);
        console.log(`[kill] SDK called kill(${JSON.stringify(sig)}) at t=${now().toFixed(1)}ms — FORCED path (unexpected if graceful worked)`);
        return child.kill(sig);
      },
      on(event, listener) {
        note(`on:${event}`);
        child.on(event, listener);
        return this;
      },
      once(event, listener) {
        note(`once:${event}`);
        child.once(event, listener);
        return this;
      },
      off(event, listener) {
        note(`off:${event}`);
        child.off(event, listener);
        return this;
      },
    };
  },
};

async function main() {
  console.log("=== Form-B spawnClaudeCodeProcess probe — REAL claude, one turn ===");
  const tStart = now();

  const q = query({
    prompt: "Say hi in exactly one word.",
    options: opts,
  });

  const msgTypes = [];
  let resultText = null;
  for await (const msg of q) {
    const t = msg.type === "system" ? `system:${msg.subtype}` : msg.type;
    msgTypes.push(t);
    if (msg.type === "result") {
      resultText = msg.result ?? msg.subtype;
    }
  }
  const tDone = now();

  // Give the child a beat to fire 'exit' if the generator returned first.
  if (tChildExit === null) {
    await new Promise((r) => setTimeout(r, 2500));
  }

  const gracefulMs = tStdinEnd !== null && tChildExit !== null ? tChildExit - tStdinEnd : null;

  console.log("\n=== SUMMARY ===");
  console.log("SDK message types :", msgTypes.join(", "));
  console.log("result            :", JSON.stringify(resultText));
  console.log("frames on outTap  :", framesOut);
  console.log("spawn calls       :", spawnCalls.length);
  console.log("stdin-EOF → exit  :", gracefulMs === null ? "NOT MEASURED" : `${gracefulMs.toFixed(1)}ms`);
  console.log("child exit        :", JSON.stringify(childExitInfo));
  console.log("kill() calls      :", killCalls.length ? JSON.stringify(killCalls) : "none (graceful — EOF sufficed)");
  console.log("methods exercised :", [...methodsExercised].sort().join(", "));
  console.log("total wall time   :", `${(tDone - tStart).toFixed(1)}ms`);
  const verdict =
    framesOut > 0 && resultText !== null && gracefulMs !== null && gracefulMs < 2000 && killCalls.length === 0
      ? "PASS — frames flowed, turn completed, child exited gracefully on stdin EOF (< 2s, no kill)"
      : "REVIEW — see numbers above";
  console.log("VERDICT           :", verdict);

  // ---- dump fixtures + a machine-readable result -----------------------------
  const fixturesDir = join(HERE, "..", "..", "test", "fixtures");
  mkdirSync(fixturesDir, { recursive: true });
  writeFileSync(join(fixturesDir, "shim-stream.in.jsonl"), Buffer.concat(inChunks));
  writeFileSync(join(fixturesDir, "shim-stream.out.jsonl"), Buffer.concat(outChunks));
  console.log(`\n[fixtures] wrote shim-stream.in.jsonl (${Buffer.concat(inChunks).length}B) + shim-stream.out.jsonl (${Buffer.concat(outChunks).length}B) to test/fixtures/`);

  writeFileSync(
    join(HERE, "probe-result.json"),
    JSON.stringify(
      {
        spawnCalls,
        framesOut,
        msgTypes,
        result: resultText,
        gracefulMs,
        childExitInfo,
        killCalls,
        methodsExercised: [...methodsExercised].sort(),
        verdict,
      },
      null,
      2,
    ),
  );
}

main().catch((e) => {
  console.error("PROBE FAILED:", e);
  try {
    childRef?.kill("SIGKILL");
  } catch {}
  process.exit(1);
});
