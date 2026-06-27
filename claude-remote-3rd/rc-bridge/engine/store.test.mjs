import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "./store.mjs";

test("store persists to disk and a fresh instance reloads it (survives restart)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-store-"));

  const a = createStore(dir);
  a.state.environments["env_1"] = { id: "env_1", secret: "s" };
  a.save();

  const b = createStore(dir); // "restart": new instance, same dir
  expect(b.state.environments["env_1"]?.secret).toBe("s");
});

test("a fresh store on an empty dir starts with the canonical empty shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "rcb-store-"));
  const s = createStore(dir);
  expect(s.state).toEqual({ environments: {}, sessions: {}, queue: { queued: [], claimed: [] } });
});
