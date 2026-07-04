#!/usr/bin/env bun
/**
 * codex-broker CLI entry.
 *
 *   bun src/bin.mjs [--alias <name>] [--cwd <path>]
 *
 * Fail-fast prechecks (plan risk #2, #5, L3):
 *   - codex auth is present (else turn/start fails opaquely later)
 *   - intercom namespace is aligned (INTERCOM_PROJECT_DIR / cwd / explicit ns),
 *     else the Codex peer lands in a different keyspace than the Claude peers
 *     and messages silently never arrive.
 */
import process from "node:process";
import { spawnSync } from "node:child_process";

import { createLogger } from "../../shared/log.mjs";
import { installLifecycle } from "../../shared/lifecycle.mjs";
import { IntercomBus } from "./bus/intercom.mjs";
import { CodexBroker } from "./broker.mjs";

function parseArgs(argv) {
  const opts = { alias: "codex", cwd: process.cwd(), mode: "subagent", maxThreads: 8, reconnect: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--alias") opts.alias = argv[++i];
    else if (a === "--cwd") opts.cwd = argv[++i];
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--max-threads") opts.maxThreads = parseInt(argv[++i], 10) || 8;
    else if (a === "--reconnect") opts.reconnect = true;
    else if (a === "--max-reconnect-attempts") opts.maxReconnectAttempts = parseInt(argv[++i], 10) || 3;
    else if (a === "--help" || a === "-h") opts.help = true;
  }
  return opts;
}

function precheckAuth(logger) {
  const res = spawnSync("codex", ["login", "status"], { encoding: "utf8" });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  if (res.status !== 0 || /not logged in|no credentials/i.test(out)) {
    logger.error("codex is not authenticated — run `codex login` first", { detail: out.trim() });
    return false;
  }
  logger.info("codex auth ok", { detail: out.trim().split("\n")[0] });
  return true;
}

function precheckNamespace(cwd, logger) {
  // intercom derives its keyspace from an explicit ns, or INTERCOM_PROJECT_DIR,
  // or cwd's repo root-commit. Require one of them to be set intentionally so
  // the operator can't accidentally land in the wrong namespace.
  const explicit = process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE;
  const projectDir = process.env.INTERCOM_PROJECT_DIR;
  if (explicit) {
    logger.info("intercom namespace: explicit", { ns: explicit });
    return true;
  }
  if (projectDir) {
    logger.info("intercom namespace: INTERCOM_PROJECT_DIR", { dir: projectDir });
    return true;
  }
  // fall back to cwd but warn loudly — it must be the same repo as the peers.
  logger.warn(
    "intercom namespace derived from cwd (no explicit ns / INTERCOM_PROJECT_DIR). " +
      "Ensure this is the SAME repo the Claude peers run in, or set " +
      "CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE.",
    { cwd }
  );
  return true;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const logger = createLogger("codex-broker");

  if (opts.help) {
    console.log("Usage: bun src/bin.mjs [--alias <name>] [--cwd <path>] [--mode subagent|peer] [--max-threads <n>] [--reconnect] [--max-reconnect-attempts <n>]");
    process.exit(0);
  }

  if (!precheckAuth(logger)) process.exit(1);
  precheckNamespace(opts.cwd, logger);

  const bus = new IntercomBus({ alias: opts.alias, logger });
  const broker = new CodexBroker({
    bus,
    cwd: opts.cwd,
    logger,
    mode: opts.mode,
    maxThreads: opts.maxThreads,
    reconnect: opts.reconnect,
    maxReconnectAttempts: opts.maxReconnectAttempts
  });

  installLifecycle({ logger, shutdown: () => broker.shutdown() });

  await broker.start();
  logger.info("codex-broker running", { alias: opts.alias, cwd: opts.cwd, mode: opts.mode, reconnect: opts.reconnect });
}

main().catch((error) => {
  console.error("codex-broker failed to start:", error);
  process.exit(1);
});
