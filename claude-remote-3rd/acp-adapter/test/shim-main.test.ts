import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveReal, sanitizeChildEnv } from "../src/shim/main.ts";

const BIN = fileURLToPath(new URL("../bin/claude-acp-shim", import.meta.url));
const FAKE = fileURLToPath(new URL("./support/fake-claude.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/simple-turn.wire.out.jsonl", import.meta.url));
const FIXTURE_BYTES = fs.readFileSync(FIXTURE);
const SHIM_DIR = fileURLToPath(new URL("../src/shim", import.meta.url));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "shim-main-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Spawn the built bin as a subprocess (layer 2 of the test→bin→child stack). */
function spawnBin(
  argv: string[],
  extraEnv: Record<string, string>,
  stderrMode: "pipe" | "inherit" = "pipe",
): ChildProcess {
  return spawn(process.execPath, [BIN, ...argv], {
    stdio: ["pipe", "pipe", stderrMode],
    env: { ...process.env, ...extraEnv },
  });
}

function collect(stream: Readable): { buf(): Buffer } {
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
  return { buf: () => Buffer.concat(chunks) };
}

async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${file}`);
}

/** Poll `kill(pid, 0)` until it throws ESRCH (the process is gone) — an OS-level death probe. */
async function waitForDead(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as { code?: string }).code === "ESRCH") return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`);
}

function markerEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    CLAUDE_ACP_SHIM_REAL_EXECUTABLE: process.execPath,
    FAKE_CLAUDE_FIXTURE: FIXTURE,
    FAKE_CLAUDE_MARKER: path.join(dir, "marker"),
    FAKE_CLAUDE_PIDFILE: path.join(dir, "pid"),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// resolveReal — Arch-10 precedence (pure, deterministic; not subject to a runtime's
// own CLI arg parsing, which consumes a bare `--` before the bin ever sees it).
// ---------------------------------------------------------------------------
describe("resolveReal — real-`claude` resolution precedence (Arch-10)", () => {
  it("CLAUDE_ACP_SHIM_REAL_EXECUTABLE wins and forwards ALL argv unchanged", () => {
    const argv = ["--output-format", "stream-json", "--verbose"];
    const r = resolveReal(argv, { CLAUDE_ACP_SHIM_REAL_EXECUTABLE: "/opt/claude" });
    expect(r.exe).toBe("/opt/claude");
    expect(r.args).toEqual(argv);
  });

  it("trailing `-- <real> [args]`: token after `--` is the binary; args forwarded", () => {
    const r = resolveReal(["--output-format", "stream-json", "--", "/bin/real", "x"], {});
    expect(r.exe).toBe("/bin/real");
    // SDK flags before `--` PLUS the real's own args after it, forwarded.
    expect(r.args).toEqual(["--output-format", "stream-json", "x"]);
  });

  it("no env, no `--`: PATH `claude`, ALL argv forwarded — `stream-json` is NOT the binary", () => {
    const argv = ["--output-format", "stream-json", "--input-format", "stream-json"];
    const r = resolveReal(argv, {});
    expect(r.exe).toBe("claude"); // never the first non-flag positional
    expect(r.args).toEqual(argv);
    expect(r.exe).not.toBe("stream-json");
  });
});

describe("sanitizeChildEnv — §9.4 child-env sanitize", () => {
  it("drops CLAUDE_CODE_EXECUTABLE, sets SHIM=off, keeps PATH/HOME/ANTHROPIC_API_KEY", () => {
    const child = sanitizeChildEnv({
      CLAUDE_CODE_EXECUTABLE: "/x/claude-acp-shim",
      CLAUDE_ACP_SHIM: "on",
      PATH: "/usr/bin",
      HOME: "/home/u",
      ANTHROPIC_API_KEY: "sk-test",
    });
    expect("CLAUDE_CODE_EXECUTABLE" in child).toBe(false);
    expect(child.CLAUDE_ACP_SHIM).toBe("off");
    expect(child.PATH).toBe("/usr/bin");
    expect(child.HOME).toBe("/home/u");
    expect(child.ANTHROPIC_API_KEY).toBe("sk-test");
  });
});

// ---------------------------------------------------------------------------
// Subprocess integration (test → built bin → fake-claude). REAL_EXECUTABLE mode is
// used to pin the child without a bare `--` (the runtime's CLI eats that token).
// ---------------------------------------------------------------------------
describe("runStandalone (via bin) — byte-exact passthrough + secure JSONL", () => {
  it("forwards the child's out bytes VERBATIM to stdout and records every frame", async () => {
    const out = path.join(dir, "tap.jsonl");
    const child = spawnBin([FAKE], markerEnv({ CLAUDE_ACP_SHIM_OUT: out }));
    const stdout = collect(child.stdout!);

    child.stdin!.end(); // close SDK-side stdin → graceful child self-close
    const [code] = (await once(child, "exit")) as [number | null];
    expect(code).toBe(0);

    // (1) INDEPENDENT ORACLE: the bytes on stdout equal the recorded fixture exactly.
    expect(stdout.buf().equals(FIXTURE_BYTES)).toBe(true);
    // (2) the JSONL sink captured one record per out-frame (frameTypes in order).
    const lines = fs.readFileSync(out, "utf8").trim().split("\n");
    const recs = lines.map((l) => JSON.parse(l));
    const fixtureTypes = FIXTURE_BYTES.toString("utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l).type as string);
    expect(recs.map((r) => r.frameType)).toEqual(fixtureTypes);
    expect(recs.every((r) => r.dir === "out")).toBe(true);
    // metadata-only by default: no content-bearing `raw`.
    expect(recs.every((r) => !("raw" in r))).toBe(true);
  });
});

describe("runStandalone (via bin) — §9.4 child-env sanitize (envdump oracle)", () => {
  it("child env has no CLAUDE_CODE_EXECUTABLE, SHIM=off, keeps PATH + ANTHROPIC_API_KEY", async () => {
    const envdump = path.join(dir, "env.json");
    const child = spawnBin(
      [FAKE],
      markerEnv({
        CLAUDE_CODE_EXECUTABLE: "/should/be/stripped",
        ANTHROPIC_API_KEY: "sk-sentinel-123",
        FAKE_CLAUDE_ENVDUMP: envdump,
      }),
    );
    collect(child.stdout!);
    child.stdin!.end();
    await once(child, "exit");

    const dumped = JSON.parse(fs.readFileSync(envdump, "utf8"));
    expect("CLAUDE_CODE_EXECUTABLE" in dumped).toBe(false); // stripped (no shim recursion)
    expect(dumped.CLAUDE_ACP_SHIM).toBe("off");
    expect(typeof dumped.PATH).toBe("string"); // PATH preserved
    expect(dumped.ANTHROPIC_API_KEY).toBe("sk-sentinel-123"); // creds preserved
  });
});

describe("runStandalone (via bin) — CAPTURE warning (F7)", () => {
  it("CAPTURE=frames writes a loud warning to STDERR (not stdout)", async () => {
    const out = path.join(dir, "tap.jsonl");
    const child = spawnBin(
      [FAKE],
      markerEnv({ CLAUDE_ACP_SHIM_CAPTURE: "frames", CLAUDE_ACP_SHIM_OUT: out }),
    );
    const stdout = collect(child.stdout!);
    const stderr = collect(child.stderr!);
    child.stdin!.end();
    await once(child, "exit");

    const err = stderr.buf().toString("utf8");
    expect(err).toContain("WARNING");
    expect(err).toContain("CLAUDE_ACP_SHIM_CAPTURE=frames");
    // the warning must NOT pollute the byte-exact wire on stdout.
    expect(stdout.buf().equals(FIXTURE_BYTES)).toBe(true);
    // capture on → records now carry raw content.
    const recs = fs
      .readFileSync(out, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(recs.every((r) => "raw" in r)).toBe(true);
  });
});

describe("runStandalone (via bin) — PATH resolution forwards SDK argv unchanged (Arch-10)", () => {
  it("picks PATH `claude` and passes `--output-format stream-json …` through verbatim", async () => {
    // A fake `claude` on a temp PATH that dumps its received argv and exits.
    const argvDump = path.join(dir, "claude-argv.json");
    const bindir = path.join(dir, "bin");
    fs.mkdirSync(bindir);
    const claudeScript = path.join(bindir, "claude");
    fs.writeFileSync(
      claudeScript,
      `#!/usr/bin/env node\n` +
        `require('fs').writeFileSync(process.env.CLAUDE_ARGV_DUMP, JSON.stringify(process.argv.slice(2)));\n` +
        `process.exit(0);\n`,
      { mode: 0o755 },
    );

    const sdkArgv = ["--output-format", "stream-json", "--input-format", "stream-json"];
    const child = spawnBin([...sdkArgv], {
      // no REAL_EXECUTABLE, no `--` → PATH resolution; temp bindir first on PATH.
      PATH: `${bindir}${path.delimiter}${process.env.PATH ?? ""}`,
      CLAUDE_ARGV_DUMP: argvDump,
    });
    collect(child.stdout!);
    child.stdin!.end();
    await once(child, "exit");

    await waitForFile(argvDump);
    const received = JSON.parse(fs.readFileSync(argvDump, "utf8"));
    // the temp `claude` ran (not `stream-json`) and got the SDK argv unchanged.
    expect(received).toEqual(sdkArgv);
  });
});

// ---------------------------------------------------------------------------
// Orphan-reaping (§9.5, plan-review T4) — the host bin is a SEPARATE subprocess so the
// signal lands on IT; we probe the GRANDCHILD (fake-claude) at the OS level via its pidfile.
// ---------------------------------------------------------------------------
describe("runStandalone (via bin) — orphan reaping (§9.5)", () => {
  it("SIGTERM: host forwards → child dies (killed marker, OS-level ESRCH)", async () => {
    const marker = path.join(dir, "marker");
    const pidfile = path.join(dir, "pid");
    const child = spawnBin([FAKE], markerEnv());
    collect(child.stdout!);

    await waitForFile(pidfile); // fake-claude up + signal handlers registered
    const childPid = Number(fs.readFileSync(pidfile, "utf8").trim());

    child.kill("SIGTERM"); // signal the HOST bin
    await once(child, "exit");

    await waitForDead(childPid); // grandchild really died (not just detached)
    expect(fs.readFileSync(marker, "utf8").trim()).toBe("killed");
  });

  it("SIGKILL: host dies with no cleanup → child self-closes on stdin EOF (graceful)", async () => {
    const marker = path.join(dir, "marker");
    const pidfile = path.join(dir, "pid");
    // Keep the host's stdin OPEN: the ONLY EOF the child can get is from the host's death.
    const child = spawnBin([FAKE], markerEnv());
    collect(child.stdout!);

    await waitForFile(pidfile);
    const childPid = Number(fs.readFileSync(pidfile, "utf8").trim());

    child.kill("SIGKILL"); // host gets no cleanup chance
    await once(child, "exit");

    await waitForDead(childPid); // child observed stdin EOF and exited on its own
    expect(fs.readFileSync(marker, "utf8").trim()).toBe("graceful");
  });
});

// ---------------------------------------------------------------------------
// D3 fence (F7) — structural (Method C): the pure shim core must not pull in a network/otel
// exporter. Content-free by construction includes dependency-free of telemetry egress.
// ---------------------------------------------------------------------------
describe("D3 fence — src/shim/* imports no http/otel exporter", () => {
  it("no shim source imports node:http(s) or an @opentelemetry exporter", () => {
    const files = fs.readdirSync(SHIM_DIR).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    const forbidden = /from\s+["']node:https?["']|@opentelemetry|otlp|exporter/i;
    for (const f of files) {
      const src = fs.readFileSync(path.join(SHIM_DIR, f), "utf8");
      const offending = src.split("\n").filter((l) => /^\s*import\b/.test(l) && forbidden.test(l));
      expect({ file: f, offending }).toEqual({ file: f, offending: [] });
    }
  });
});
