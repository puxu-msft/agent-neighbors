import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// The double under test + the real fixture it replays. Spawned via process.execPath
// (runtime-agnostic, §11) — never a literal "node".
const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const FIXTURE = fileURLToPath(
  new URL("../fixtures/simple-turn.wire.out.jsonl", import.meta.url),
);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Env wiring for one run: marker/envdump/pidfile land in the temp dir. */
function envFor(extra: Record<string, string> = {}) {
  return {
    ...process.env,
    FAKE_CLAUDE_MARKER: path.join(dir, "marker"),
    FAKE_CLAUDE_ENVDUMP: path.join(dir, "envdump.json"),
    FAKE_CLAUDE_PIDFILE: path.join(dir, "pid"),
    FAKE_CLAUDE_FIXTURE: FIXTURE,
    ...extra,
  };
}

/** Collect all stdout bytes a spawned child emits until it exits. */
function collectStdout(child: ChildProcess): Buffer[] {
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (c: Buffer) => chunks.push(c));
  return chunks;
}

/** Poll until <file> exists (proves the child has started + registered handlers). */
async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${file}`);
}

describe("fake-claude.mjs — graceful path (stdin EOF)", () => {
  it("stdin 'end' writes marker 'graceful' and exits 0", async () => {
    const env = envFor({ FAKE_CLAUDE_TEST_SENTINEL: "sentinel-value" });
    const child = spawn(process.execPath, [FAKE], {
      stdio: ["pipe", "pipe", "inherit"],
      env,
    });
    const chunks = collectStdout(child);

    // The double replays out-frames on start; close stdin to signal graceful EOF.
    child.stdin!.end();
    const [code] = (await once(child, "exit")) as [number | null];

    // (1) graceful marker — NOT 'killed'
    const marker = fs.readFileSync(env.FAKE_CLAUDE_MARKER, "utf8").trim();
    expect(marker).toBe("graceful");
    expect(marker).not.toBe("killed");
    // (2) clean exit
    expect(code).toBe(0);
    // (3) replayed out-frames are byte-identical to the real recorded fixture
    const replayed = Buffer.concat(chunks);
    const fixtureBytes = fs.readFileSync(FIXTURE);
    expect(replayed.equals(fixtureBytes)).toBe(true);
    // (4) envdump written + parseable + carries the child's env (for §9.4 assertions)
    const dumped = JSON.parse(fs.readFileSync(env.FAKE_CLAUDE_ENVDUMP, "utf8"));
    expect(dumped.FAKE_CLAUDE_TEST_SENTINEL).toBe("sentinel-value");
    // (5) pidfile == the actual child pid (for OS-level liveness probes later)
    expect(child.pid).toBeDefined();
    const pid = Number(fs.readFileSync(env.FAKE_CLAUDE_PIDFILE, "utf8").trim());
    expect(pid).toBe(child.pid!);
  });
});

describe("fake-claude.mjs — kill path (SIGTERM/SIGINT)", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`${signal} writes marker 'killed' (never 'graceful') and exits 1`, async () => {
      const env = envFor();
      const child = spawn(process.execPath, [FAKE], {
        stdio: ["pipe", "pipe", "inherit"],
        env,
      });

      // Wait until the child is up (pidfile written ⇒ signal handlers registered),
      // then deliver the signal — stdin stays OPEN so no spurious EOF/graceful fires.
      await waitForFile(env.FAKE_CLAUDE_PIDFILE);
      child.kill(signal);
      const [code] = (await once(child, "exit")) as [number | null];

      // (1) killed marker — the crux: a SIGTERM must NOT leave a 'graceful' marker
      const marker = fs.readFileSync(env.FAKE_CLAUDE_MARKER, "utf8").trim();
      expect(marker).toBe("killed");
      expect(marker).not.toBe("graceful");
      // (2) non-zero exit distinguishes the kill path
      expect(code).toBe(1);
    });
  }
});
