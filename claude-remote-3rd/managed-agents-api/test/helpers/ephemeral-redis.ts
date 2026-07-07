// test/helpers/ephemeral-redis.ts — a shared, process-memoized ephemeral redis-server for the redis-mode
// suites. Extracted from S5 P5's inline pattern (test/s5-meshjoin.live.test.ts) so the SSE-redis suites and
// the send_and_wait-redis E2E all run against ONE real redis whenever a `redis-server` binary is present —
// instead of skipping on an absent EXTERNAL redis. GRACEFUL: no binary → returns null → callers skip.
//
// The FIRST call in a test process boots one save-less/appendonly-off redis-server on a random free port,
// waits until it answers PING, points the shared client at it (sets process.env.REDIS_URL — the connection
// target, NOT the MA_REDIS_URL enable gate; see the boot body — + __resetClient() so getRedisClient()
// reconnects there), and registers a watchdog that reaps the server when this process dies (bun test does
// not fire process 'exit'). Subsequent calls return the SAME memoized instance. One shared ephemeral redis
// per process is fine: the suites SALT-prefix their keys, so they never collide.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { __resetClient } from "../../../shared/redis/conn.mjs";

// Known install locations first (fast, no shell), then a PATH lookup fallback.
const REDIS_SERVER_CANDIDATES = [
  "/home/linuxbrew/.linuxbrew/bin/redis-server",
  "/usr/bin/redis-server",
  "/usr/local/bin/redis-server",
];

/** The `redis-server` binary path, or null when none is installed (callers then skip). */
export function findRedisBin(): string | null {
  for (const p of REDIS_SERVER_CANDIDATES) if (existsSync(p)) return p;
  try {
    return execFileSync("bash", ["-lc", "command -v redis-server || true"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Module memoization: `undefined` = not yet attempted; `{ url }` = booted; `null` = no binary (skip).
let instance: { url: string } | null | undefined;
let booting: Promise<{ url: string } | null> | undefined;

/**
 * Boot (once per process) an ephemeral redis-server and target the shared client at it. Returns the
 * instance `{ url }`, or null when `redis-server` is absent. Concurrent first-callers share one boot.
 */
export async function ensureEphemeralRedis(): Promise<{ url: string } | null> {
  if (instance !== undefined) return instance;
  if (booting) return booting;
  booting = (async () => {
    const bin = findRedisBin();
    if (!bin) {
      instance = null; // no binary — every caller skips
      return null;
    }
    const dir = mkdtempSync(join(tmpdir(), "ma-ephemeral-redis-"));
    // A wide random port range keeps cross-process clashes rare; a clash is harmless anyway (SALT-isolated).
    const port = 20000 + Math.floor(Math.random() * 25000);
    const proc = Bun.spawn([bin, "--port", String(port), "--save", "", "--appendonly", "no", "--dir", dir], {
      stdout: "ignore",
      stderr: "ignore",
    });
    // Never let the redis child hold the test process alive — else bun test can't exit naturally and
    // hard-terminates, bypassing the `exit` handler below (→ a leaked redis-server). unref'd, bun exits
    // cleanly, the `exit` handler fires, and the child is reaped.
    (proc as { unref?: () => void }).unref?.();
    const url = `redis://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try {
        const c = new (Bun as any).RedisClient(url);
        await c.connect();
        await c.send("PING", []);
        c.close();
        ready = true;
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!ready) {
      try { proc.kill(); } catch { /* best-effort */ }
      throw new Error(`ephemeral redis on ${port} never became ready`);
    }
    // Point the shared conn.mjs client at the ephemeral redis via REDIS_URL — the CONNECTION TARGET, which
    // redisUrl() prefers over MA_REDIS_URL. We deliberately do NOT set MA_REDIS_URL: that is the *enable
    // gate* (maRedisEnabled() === "MA_REDIS_URL" in process.env), and this whole test suite runs in ONE
    // shared bun process — setting it would silently flip EVERY other test's default into redis mode
    // (breaking the no-redis suites: sse-reconnect's durable-log backfill, config-tools' local SSE fanout,
    // …). The redis suites all pass `buildServer({ redisEnabled: true })` explicitly, so they force redis
    // mode without needing the env gate; REDIS_URL alone is inert for a no-redis server (it only calls
    // redisUrl() when it actually connects). __resetClient() drops any cached singleton so the next
    // getRedisClient() connects here.
    process.env.REDIS_URL = url;
    __resetClient();
    // Reap the child at true process teardown. The bun test runner does NOT fire `process.on("exit")` /
    // `beforeExit` (empirically verified), so those hooks alone would leak the redis-server. The RELIABLE
    // backstop is a detached watchdog that polls THIS process's pid and kills redis once it's gone — it
    // fires no matter how bun exits. The JS-side handlers are kept as a best-effort fast path (harmless,
    // and they cover a plain `node`/`bun run` host that DOES fire them).
    const kill = () => { try { proc.kill(); } catch { /* best-effort */ } };
    process.on("exit", kill);
    process.on("SIGINT", () => { kill(); process.exit(130); });
    process.on("SIGTERM", () => { kill(); process.exit(143); });
    const watchdog = Bun.spawn(
      ["bash", "-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done; kill ${proc.pid} 2>/dev/null || true`],
      { stdout: "ignore", stderr: "ignore" },
    );
    (watchdog as { unref?: () => void }).unref?.(); // never hold the test process alive on the watchdog
    instance = { url };
    return instance;
  })();
  try {
    return await booting;
  } finally {
    booting = undefined;
  }
}
