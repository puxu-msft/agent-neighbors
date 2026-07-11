import { test, expect } from "bun:test";
import { b64urlJson, workSecretFor, spawnFieldsFor } from "./work.mjs";

test("workSecretFor encodes the exact field order (bytes are load-bearing)", () => {
  const secret = workSecretFor({ sessionIngressToken: "tok", apiBaseUrl: "http://x" });
  const decoded = JSON.parse(Buffer.from(secret, "base64url").toString("utf8"));
  expect(Object.keys(decoded)).toEqual(["version", "session_ingress_token", "api_base_url", "use_code_sessions"]);
  expect(decoded).toEqual({ version: 1, session_ingress_token: "tok", api_base_url: "http://x", use_code_sessions: true });
});

test("spawnFieldsFor emits the exact bridge worker contract keys (bare item — no identity)", () => {
  const f = spawnFieldsFor({ sessionId: "s", sdkUrl: "wss://u", sessionIngressToken: "t", epoch: 1 });
  expect(f).toEqual({ sessionId: "s", sdkUrl: "wss://u", session_ingress_token: "t", workerEpoch: 1, useCcrV2: true });
});

test("spawnFieldsFor spreads the FULL ma-peers identity payload when the work item carries it (no truncation)", () => {
  // The canonical 9 identity fields ma-api rides on a bridge-peer work item (spec §4.3).
  const identity = {
    callbackCapable: true,
    mcpUrl: "https://mcp.example/ma-peers",
    parent: "sess_parent",
    treeId: "tree_1",
    depth: 2,
    cwd: "/work/peer",
    configDir: "/cfg/isolated",
    permissionMode: "bypassPermissions",
    mcpConfig: { mcpServers: { "ma-peers": {} } },
  };
  // `identity` source is the whole work item (carries id/sessionId too) — those must NOT leak into spawn.
  const f = spawnFieldsFor({
    sessionId: "s",
    sdkUrl: "wss://u",
    sessionIngressToken: "t",
    epoch: 1,
    identity: { id: "work_1", sessionId: "s", ...identity },
  });
  expect(f).toEqual({ sessionId: "s", sdkUrl: "wss://u", session_ingress_token: "t", workerEpoch: 1, useCcrV2: true, ...identity });
});
