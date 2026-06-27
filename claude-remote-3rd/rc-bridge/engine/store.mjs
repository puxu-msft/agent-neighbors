// store.mjs — file-backed JSON persistence for engine state. Durable backend behind
// a plain object the engine mutates; save() flushes. Preliminary-mature: survives
// restart (ADR-013), not built for scale.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const EMPTY = () => ({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] } });

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "engine-state.json");
  const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : EMPTY();
  const save = () => writeFileSync(file, JSON.stringify(state));
  return { state, save, file };
}
