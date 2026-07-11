// src/spawn.mjs — spawn 层:按逆向出的 worker spawn 契约拉一个真 `claude` worker,接到本 ingress。
//
// 契约逆自 ~/refs/claude-code-2.1.181/app.pretty.js L319539/L319988(见 E2E-spawn-contract.md,**契约权威在那页**)。
// 与邻居 olive-hawk orchestrator 的 spawnArgsFor 保持签名对称(两 workspace 各一份实现、需同步)。
//
// 唯一硬前置(findings/01):--sdk-url 的 host 必须 ∈ gHf 白名单(5 个 approved host), scheme wss/https + 自签 CA 受信(NODE_EXTRA_CA_CERTS)。旁路 = approved-host 经 /etc/hosts → 127.0.0.1。

import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const APPROVED_HOST = "claude-staging.fedstart.com"; // ∈ gHf;FedStart 端点,不撞真实用量

// 数据面 sdkUrl(worker 的 --sdk-url):wss://<host>:<port>/v2/session_ingress/ws/<sid> lsc() 会把 wss:→https: 并追加 /worker/events/stream。
export function sdkUrlFor({ host = APPROVED_HOST, port, sessionId }) {
  return `wss://${host}:${port}/v2/session_ingress/ws/${sessionId}`;
}

// worker spawn argv(逐字 L319539)。与 olive-hawk spawnArgsFor 对称。
//   mcpConfigPath  → 若设,追加 `--mcp-config <path>`(ma-peers 回调配置,Spec B §4.4)。
//   permissionMode → 若设,追加 `--permission-mode <mode>`(bridge peer 用 bypassPermissions;
//                    bypass 探针已定:让 peer 自带内置 + `mcp__ma-peers__*` 都无 gate 可调,§4.1a)。
// 两者均为 guarded 加法:不设时 argv 与今日字节一致(bare-bridge 契约,BP7)。
// 绝不加 `--allowedTools`/`--strict-mcp-config`——peer 是宽松的、非白名单受限(bypass 反转了早先 allowlist 方案)。
export function spawnArgsFor({ sessionId, sdkUrl, mcpConfigPath, permissionMode }) {
  const args = [
    "--print",
    "--sdk-url", sdkUrl,
    "--session-id", sessionId,
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--replay-user-messages",
  ];
  if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
  if (permissionMode) args.push("--permission-mode", permissionMode);
  return args;
}

// worker spawn env(逐字 l1.sh/inject.sh 实证集)。
//   caPath           → NODE_EXTRA_CA_CERTS(信任自签 TLS)
//   token            → CLAUDE_CODE_SESSION_ACCESS_TOKEN(我 ingress no-op,任意值)
//   epoch            → CLAUDE_CODE_WORKER_EPOCH(我 register 回的 worker_epoch=1)
//   ingressBaseUrl   → SESSION_INGRESS_URL(https://host:port)
//   fakeInferenceUrl → 若设,ANTHROPIC_BASE_URL 指向它(推理桩,零计费;E2E 不设=真连模型上游)
//   configDir/namespace → 隔离:临时 CLAUDE_CONFIG_DIR + 测试 namespace,不污染真实环境
//   identity         → 若设(透传身份 ADR-040:{remoteSessionId,mcpUrl,parent}),追加身份 env(MA_MCP_SESSION
//                      = worker 自己的 ma id,非机密),让 bridge worker 成为一等 peer(透传 id + ma-peers 回调)。
//                      guarded 加法:不设时 env 与今日字节一致(bare-bridge 契约,BP7)。
//
// intercom namespace 决策(review MINOR-10 / Q4 footgun 修复):
//   - 显式 `namespace` 入参永远优先。
//   - 有 identity(=真 bridge peer)时 OMIT namespace,让 intercom 的 repo-anchor 默认生效
//     (worker cwd = 项目 → 命名空间正确且跨 peer 共享;硬编默认会误入错误 mesh)。
//   - 无 identity 的 legacy bare-bridge/e2e 路径(driver.mjs 等不传 identity/namespace)
//     KEEP `ccr-poc-test` 测试隔离默认 → 与今日字节一致(BP7 字节不变 + 保住 e2e 的 ns 隔离)。
//     (完整移除默认会破坏 ccr-ingress e2e 的 intercom 隔离,超出本任务范围——故采用「有 identity 才省略」的守卫式。)
export function spawnEnvFor({ caPath, token = "poc-token", epoch = 1, ingressBaseUrl, fakeInferenceUrl, configDir, namespace, identity }) {
  const env = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: caPath,
    CLAUDE_CODE_ENVIRONMENT_KIND: "bridge",
    CLAUDE_CODE_USE_CCR_V2: "1",
    CLAUDE_CODE_WORKER_EPOCH: String(epoch),
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: token,
    CLAUDE_BRIDGE_OAUTH_TOKEN: token, // lazy accessor,零消费者(findings),无害保留对齐实证
  };
  const ns = namespace ?? (identity ? undefined : "ccr-poc-test");
  if (ns) env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = ns;
  if (ingressBaseUrl) env.SESSION_INGRESS_URL = ingressBaseUrl;
  if (fakeInferenceUrl) env.ANTHROPIC_BASE_URL = fakeInferenceUrl;
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  if (identity) {
    // Transparent-id: the callback credential is the worker's OWN ma id (remoteSessionId), presented as the
    // non-secret MA_MCP_SESSION env (was MA_MCP_WORKER_TOKEN). Depth is server-derived at the callback
    // chokepoint — the retired MA_MCP_SPAWN_DEPTH child env is no longer injected.
    const { remoteSessionId, mcpUrl, parent } = identity;
    env.CLAUDE_CODE_REMOTE_SESSION_ID = remoteSessionId;
    env.MA_MCP_URL = mcpUrl;
    env.MA_MCP_SESSION = remoteSessionId;
    env.MA_PARENT_SESSION_ID = parent;
  }
  return env;
}

// 解析 claude 二进制路径(VSCode 扩展自带 native-binary,取最新版)。可经 CLAUDE_BIN 覆盖。
export function resolveClaudeBin(override = process.env.CLAUDE_BIN) {
  if (override) return override;
  const extRoot = join(homedir(), ".vscode-server", "extensions");
  let candidates = [];
  try {
    candidates = readdirSync(extRoot)
      .filter((d) => /^anthropic\.claude-code-.*-linux-x64$/.test(d))
      .map((d) => join(extRoot, d, "resources", "native-binary", "claude"));
  } catch {}
  // 取 mtime 最新的存在项
  let best = null, bestMtime = -1;
  for (const c of candidates) {
    try {
      const m = statSync(c).mtimeMs;
      if (m > bestMtime) { best = c; bestMtime = m; }
    } catch {}
  }
  if (!best) throw new Error("找不到 claude 二进制;设 CLAUDE_BIN 指定路径");
  return best;
}

// spawn 真 worker。返回 node child_process(stdout/stderr 为 pipe)。
//   { claudeBin?, sessionId, sdkUrl, caPath, token?, epoch?, ingressBaseUrl?, fakeInferenceUrl?, cwd, configDir?,
//     namespace?, identity?, mcpConfigPath?, permissionMode? }
// 新增可选入参(identity/mcpConfigPath/permissionMode/namespace)全部 guarded 穿线到共享 builders——
// 不设时与今日签名/输出向后兼容(bare-bridge 契约,BP7)。
export function spawnWorker({ claudeBin, sessionId, sdkUrl, caPath, token, epoch, ingressBaseUrl, fakeInferenceUrl, cwd, configDir, namespace, identity, mcpConfigPath, permissionMode }) {
  const bin = claudeBin || resolveClaudeBin();
  const args = spawnArgsFor({ sessionId, sdkUrl, mcpConfigPath, permissionMode });
  const env = spawnEnvFor({ caPath, token, epoch, ingressBaseUrl, fakeInferenceUrl, configDir, namespace, identity });
  return spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
}
