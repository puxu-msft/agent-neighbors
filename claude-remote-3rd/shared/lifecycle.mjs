// shared/lifecycle.mjs — process-level crash guards + graceful shutdown, shared across entrypoints.
// Servers stay up under a stray rejection (logged, not fatal) and exit cleanly on SIGTERM/SIGINT
// after running registered cleanups (drain SSE, stop in-proc children, close listeners). An
// uncaughtException is fatal but still runs cleanups first, so we never leave a half-open listener.
//
//   installLifecycle({ logger, shutdown: async () => { server.stop(); app.shutdown(); } });
//
// Cleanups must be idempotent and quick; a hung cleanup is force-exited after a grace timeout.

const GRACE_MS = Number((typeof process !== "undefined" && process.env && process.env.SHUTDOWN_GRACE_MS) || 5000);

export function installLifecycle({ logger, shutdown }) {
  let shuttingDown = false;
  const run = async (reason, code) => {
    if (shuttingDown) return; // idempotent: a second signal during shutdown is ignored
    shuttingDown = true;
    logger?.info?.("shutdown.begin", { reason });
    const timer = setTimeout(() => { logger?.warn?.("shutdown.forced", { reason, graceMs: GRACE_MS }); process.exit(code); }, GRACE_MS);
    if (timer.unref) timer.unref();
    try { await shutdown?.(); logger?.info?.("shutdown.done", { reason }); }
    catch (err) { logger?.error?.("shutdown.error", { reason, error: String(err && err.stack || err) }); }
    finally { clearTimeout(timer); process.exit(code); }
  };

  process.on("SIGTERM", () => run("SIGTERM", 0));
  process.on("SIGINT", () => run("SIGINT", 0));
  // A stray rejection is logged but NOT fatal — one bad async path shouldn't take down the server.
  process.on("unhandledRejection", (err) => logger?.error?.("unhandledRejection", { error: String((err && err.stack) || err) }));
  // An uncaught exception leaves the process in an unknown state — run cleanups, then exit non-zero.
  process.on("uncaughtException", (err) => { logger?.error?.("uncaughtException", { error: String((err && err.stack) || err) }); run("uncaughtException", 1); });
}
