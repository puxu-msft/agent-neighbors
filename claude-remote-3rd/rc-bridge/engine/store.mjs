// store.mjs — file-backed JSON persistence for engine state. Durable backend behind
// a plain object the engine mutates; save() flushes. Preliminary-mature: survives
// restart (ADR-013), not built for scale.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const EMPTY = () => ({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] } });

function loadState(file) {
  if (!existsSync(file)) return EMPTY();
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { renameSync(file, `${file}.corrupt`); return EMPTY(); } // corrupt file: set aside, start fresh
}

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "engine-state.json");
  const state = loadState(file);
  // Atomic write: temp+rename so a crash mid-write keeps the prior state intact.
  const save = () => { const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(state)); renameSync(tmp, file); };
  return { state, save, file };
}
