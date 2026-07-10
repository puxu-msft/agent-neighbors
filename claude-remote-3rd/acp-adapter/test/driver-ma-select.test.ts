import { test, expect } from "bun:test";
import { backendFromEnv } from "../src/driver/config.ts";
import { createManagedAgentsDriver } from "../src/driver/managed-agents.ts";

test("backendFromEnv defaults to local", () => {
  expect(backendFromEnv({}).kind).toBe("local");
  expect(backendFromEnv({ CLAUDE_ACP_BACKEND: "something-else" }).kind).toBe("local");
});

test("backendFromEnv reads managed-agents config from env", () => {
  const cfg = backendFromEnv({
    CLAUDE_ACP_BACKEND: "managed-agents",
    CLAUDE_ACP_MA_BASE_URL: "http://localhost:8787",
    CLAUDE_ACP_API_KEY: "sk-x",
    CLAUDE_ACP_BETA: "beta-2",
  });
  expect(cfg).toEqual({
    kind: "managed-agents",
    maBaseUrl: "http://localhost:8787",
    apiKey: "sk-x",
    beta: "beta-2",
  });
});

test("createManagedAgentsDriver requires a base URL", () => {
  expect(() => createManagedAgentsDriver({ kind: "managed-agents" })).toThrow(/base URL/);
});

test("fork is not supported on the managed-agents backend", () => {
  const driver = createManagedAgentsDriver({
    kind: "managed-agents",
    maBaseUrl: "http://localhost:1",
  });
  expect(() => driver.forkSession("s", { dir: "/c" })).toThrow(/fork is not supported/);
});
