// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/_exit-on-disconnect.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * exitOnDisconnect — reap this stdio MCP server when the client (Claude Code)
 * disconnects, so no process (and no `codex app-server` CHILD) is left orphaned
 * under WSL `/init`.
 *
 * VENDORED from plugins/intercom/mcp/_exit-on-disconnect.mjs (codex-broker is
 * self-contained, not bound to intercom) with ONE deliberate adaptation: the
 * intercom original calls `process.exit(0)` SYNCHRONOUSLY because its stdio
 * server has no child to reap. This face DOES: `manager.teardown()` ->
 * `connection.close()` is ASYNC (SIGTERM->SIGKILL escalation on the app-server
 * child, bounded by ~5-7s). So `bye` is async and AWAITS teardown before exit;
 * a synchronous byte-copy would exit first and orphan the child (acceptance #5).
 *
 * ownership: stdio (client-owned) only — the client spawns us and we serve it
 * alone, so client-death = no one to serve = correct to exit. node: zero-dep.
 */
import process from "node:process";

export function exitOnDisconnect(transport, manager) {
  let exiting = false;
  const bye = async () => {
    if (exiting) return;
    exiting = true;
    try {
      await manager?.teardown?.(); // awaits connection.close() -> reaps the app-server child
    } catch {
      /* best-effort — we're exiting regardless */
    }
    try {
      process.exit(0);
    } catch {
      /* noop */
    }
  };
  // inbound stdin close/error = client disconnected (stdio transport peer). Three
  // events cover graceful end + sudden death.
  process.stdin.on("end", bye);
  process.stdin.on("close", bye);
  process.stdin.on("error", bye);
  // backstop: the SDK transport's own close (chain its prior onclose, then bye).
  if (transport && typeof transport === "object") {
    const prev = transport.onclose;
    transport.onclose = () => {
      try {
        prev?.();
      } catch {
        /* noop */
      }
      void bye();
    };
  }
  // Third backstop (P6): if the MCP host process itself is signalled (SIGTERM/SIGINT)
  // rather than stdin-closed — e.g. a graceful `kill` of the server — still reap the
  // app-server child before exiting, instead of overriding the signal's default
  // terminate and orphaning the child. (SIGKILL can't be caught — the pidfile sweep
  // handles that window.) `beforeExit` is a last-ditch when the loop drains. All are
  // idempotent via the `exiting` guard, and use `once` to avoid re-entry.
  process.once("SIGTERM", bye);
  process.once("SIGINT", bye);
  process.once("beforeExit", bye);
}
