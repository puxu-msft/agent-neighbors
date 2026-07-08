// src/spawn.test.mjs — spawn 契约单测(bun test)。
//
// 守 Spec B §4.4 的「guarded 加法」契约:
//   - 有 identity → 追加 5 个 S5 身份 env + 省略 intercom namespace 默认值(Q4/MINOR-10)。
//   - 有 mcpConfigPath/permissionMode → 追加 `--mcp-config`/`--permission-mode`,绝不 `--allowedTools`/`--strict-mcp-config`。
//   - 无这些新入参 → 与今日字节一致(bare-bridge 契约不变,BP7)。
//
// 独立 oracle:硬编码期望值,不与被测函数的重算结果自洽对比;不逐字 pin 模板文案。

import { test, expect, describe } from "bun:test";
import { spawnEnvFor, spawnArgsFor } from "./spawn.mjs";

// 计算 spawnEnvFor 在继承 process.env 之上「新增/覆写」的键(与 bare-bridge 字节不变对比的独立 oracle)。
function injectedEntries(env) {
  const out = {};
  for (const k of Object.keys(env)) {
    if (!(k in process.env) || process.env[k] !== env[k]) out[k] = env[k];
  }
  return out;
}

const BARE_ENV_ARGS = {
  caPath: "/ca.pem",
  token: "tok_x",
  epoch: 1,
  ingressBaseUrl: "https://claude-staging.fedstart.com:8788",
};

const IDENTITY = {
  remoteSessionId: "session_01KX",
  mcpUrl: "http://127.0.0.1:9099/mcp",
  workerToken: "wt_abc123",
  parent: "operator",
  spawnDepth: 2,
};

describe("spawnEnvFor — S5 identity env (guarded)", () => {
  test("WITH identity → the 5 identity vars present with correct values", () => {
    const env = spawnEnvFor({ ...BARE_ENV_ARGS, identity: IDENTITY });
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBe("session_01KX");
    expect(env.MA_MCP_URL).toBe("http://127.0.0.1:9099/mcp");
    expect(env.MA_MCP_WORKER_TOKEN).toBe("wt_abc123");
    expect(env.MA_PARENT_SESSION_ID).toBe("operator");
    expect(env.MA_MCP_SPAWN_DEPTH).toBe("2"); // String(spawnDepth)
  });

  test("WITHOUT identity → none of the 5 identity vars present", () => {
    const env = spawnEnvFor(BARE_ENV_ARGS);
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBeUndefined();
    expect(env.MA_MCP_URL).toBeUndefined();
    expect(env.MA_MCP_WORKER_TOKEN).toBeUndefined();
    expect(env.MA_PARENT_SESSION_ID).toBeUndefined();
    expect(env.MA_MCP_SPAWN_DEPTH).toBeUndefined();
  });
});

describe("spawnEnvFor — intercom namespace footgun (Q4 / MINOR-10)", () => {
  test("bridge peer (identity, no explicit namespace) → namespace OMITTED", () => {
    const env = spawnEnvFor({ ...BARE_ENV_ARGS, identity: IDENTITY });
    // 让 intercom 的 repo-anchor 默认命名空间生效(worker cwd = 项目)。
    expect("CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE" in env).toBe(false);
  });

  test("bare path (no identity) → keeps the ccr-poc-test isolation default (byte-unchanged)", () => {
    const env = spawnEnvFor(BARE_ENV_ARGS);
    expect(env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBe("ccr-poc-test");
  });

  test("explicit namespace always wins (even with an identity)", () => {
    const env = spawnEnvFor({ ...BARE_ENV_ARGS, identity: IDENTITY, namespace: "test-explicit" });
    expect(env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBe("test-explicit");
  });
});

describe("spawnEnvFor — bare-bridge byte-invariance (BP7)", () => {
  test("bare call injects EXACTLY today's env delta over process.env", () => {
    const env = spawnEnvFor(BARE_ENV_ARGS);
    // 独立硬编码 oracle:今日 bare-bridge 契约的完整注入集(键+值)。
    expect(injectedEntries(env)).toEqual({
      NODE_EXTRA_CA_CERTS: "/ca.pem",
      CLAUDE_CODE_ENVIRONMENT_KIND: "bridge",
      CLAUDE_CODE_USE_CCR_V2: "1",
      CLAUDE_CODE_WORKER_EPOCH: "1",
      CLAUDE_CODE_SESSION_ACCESS_TOKEN: "tok_x",
      CLAUDE_BRIDGE_OAUTH_TOKEN: "tok_x",
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "ccr-poc-test",
      SESSION_INGRESS_URL: "https://claude-staging.fedstart.com:8788",
    });
  });
});

describe("spawnArgsFor — mcp-config + permission-mode (guarded)", () => {
  const BARE_ARGS_INPUT = {
    sessionId: "sess_x",
    sdkUrl: "wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x",
  };

  test("WITH mcpConfigPath + permissionMode → argv appends both flags", () => {
    const argv = spawnArgsFor({
      ...BARE_ARGS_INPUT,
      mcpConfigPath: "/tmp/ma-peers.json",
      permissionMode: "bypassPermissions",
    });
    // --mcp-config <path> 成对相邻
    const mi = argv.indexOf("--mcp-config");
    expect(mi).toBeGreaterThanOrEqual(0);
    expect(argv[mi + 1]).toBe("/tmp/ma-peers.json");
    // --permission-mode <mode> 成对相邻
    const pi = argv.indexOf("--permission-mode");
    expect(pi).toBeGreaterThanOrEqual(0);
    expect(argv[pi + 1]).toBe("bypassPermissions");
    // 绝不加 allowlist/strict(bypass 探针已定:peer 是宽松的,不是白名单受限)
    expect(argv).not.toContain("--allowedTools");
    expect(argv).not.toContain("--strict-mcp-config");
  });

  test("WITHOUT the new inputs → byte-identical to today's bare argv", () => {
    const argv = spawnArgsFor(BARE_ARGS_INPUT);
    expect(argv).toEqual([
      "--print",
      "--sdk-url", "wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/sess_x",
      "--session-id", "sess_x",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--replay-user-messages",
    ]);
    expect(argv).not.toContain("--mcp-config");
    expect(argv).not.toContain("--permission-mode");
  });
});
