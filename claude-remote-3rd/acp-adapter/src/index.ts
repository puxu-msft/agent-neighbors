#!/usr/bin/env bun
import { readConfig } from "./config.ts";
import { runStdio } from "./frontend/stdio.ts";
import { runServer } from "./frontend/server.ts";

// This file is the thin CLI dispatch shell: read the mode and hand off to a
// front-end. It only runs in the spawned process, so in-process coverage cannot
// see it — it is excluded from coverage and validated end-to-end by the stdio
// smoke test (test/smoke.test.ts). Keep testable logic in config.ts / the engine.

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

const cfg = readConfig();
if (cfg.mode === "server") {
  runServer(cfg);
} else {
  runStdio();
}
