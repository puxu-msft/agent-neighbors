# scenarios/ — 手动真机冒烟门（billed，NOT CI）

这里的每个脚本都是**手动运行**的真机冒烟门：驱动真实的 `claude`（Agent SDK）或真实后端，验证某条链路在真线路上确实工作。它们**花钱、起真子进程、不进 CI**——单元/集成测试在 `test/` 下（`bun test`）。

跑法（隔离配置目录 + cwd，避免污染真实会话库）：

```sh
# 隔离目录需要凭证才能鉴权；把默认凭证复制进去
ISO=/tmp/<gate>-cfg; mkdir -p "$ISO"; cp ~/.claude/.credentials.json "$ISO/"
CLAUDE_CONFIG_DIR="$ISO" <GATE_ENV=…> timeout 240 bun scenarios/<gate>.ts
rm -rf "$ISO"   # 用完即删——里面有凭证副本
```

## 写/跑真机门的纪律（踩过的坑）

这些是反复咬人的陷阱，写新门前先读：

- **权限桩必须回传 `updatedInput`。** in-process MCP 工具（`mcp__*`，如 `createSdkMcpServer` 注册的工具）在权限审批层就要求 allow 分支回传 `updatedInput`（镜像真适配器 `src/reducer/permission.ts:129` 的 `{ behavior:"allow", updatedInput: toolInput }`）。**一个裸的 `{ behavior:"allow" }` 会让 MCP 工具在执行前被拒**，助手会自述"failing at the permission-approval layer before any search runs"。桩要写成：

  ```ts
  const allow = (async (_toolName, input) => ({ behavior: "allow", updatedInput: input })) as unknown as ResolvePermission;
  ```

  （`enrichment-smoke.ts` 的 `allow` 仍是裸 `{behavior:"allow"}`——它的 turn A 驱动的是 SERVER 工具 WebSearch 可能不受影响，但若改测 MCP 工具会同样被拒。）

- **断言 tool_result，别只断言 tool_call 帧。** `tool_call` 帧在模型**发起调用尝试**时就发出——即使工具随后被权限层拒或执行失败，帧照样在。**只验"帧出现"是假绿陷阱**：会把"工具根本没执行"误判成"跑通了"。要读 `tool_call_update` 的 `is_error` + content 文本，确认工具真的**执行**并返回了结果。（战例：`websearch-smoke.ts` 首跑 acceptance-1 帧为 `true` 但每次调用都被权限层拒，工具从未执行——补了 `updatedInput` 才真跑。）

- **拆分断言：接线 vs provider 尽力而为。** 把"接线正确"（工具注册 + 被调用 + 结果到达帧）与"provider 真返回内容"（如真有搜索结果）拆成两条独立断言。前者是硬验收、对受限环境鲁棒；后者是尽力而为、允许失败。否则门从受限/被封 IP 跑就不可证伪。

- **失败路径也要读到清晰错误。** 门不仅要在 happy path 绿，还要在失败/封锁路径确认 `is_error` 文本清晰到达帧终端（证明 error 围栏工作、非静默空）——这顺带在真线路上验证了 fail-loud 设计。

- **受限 IP / 慢 provider 下防假超时。** 若工具依赖的外部服务从本机被封/限流（如 DuckDuckGo 常封数据中心 IP），给工具设**短超时** + prompt 加"失败别重试、直接报错并停"，否则模型会反复重试、整个回合超出 `timeout` 墙钟（看起来像挂起，实为重试循环）。

## 现有门一览

| 脚本 | 验证 |
|---|---|
| `websearch-smoke.ts` | 内置 `web_search` MCP 工具在真线路注册 + 被调用 + 结果到达帧（拆分断言；provider 从被封 IP 允许为空） |
| `enrichment-smoke.ts` | `is_error` → ``` 围栏（真线路已验）；`web_search_result → resource_link` 因不 provision Anthropic SERVER 工具而 dormant |
| `dist-copy-run-e2e.mjs` | **copy-and-run 真机证明**：build → 把 `dist/claude-acp.js` 拷到 repo 树外裸 `/tmp` → 用 COPIED bundle 驱动真 claude 跑完整一轮到 `end_turn`，**不设 `CLAUDE_CODE_EXECUTABLE`**（证 bun 经全局缓存/auto-install 自解析 claude、bundle 不 stranded）。补 `test/dist-smoke.test.ts`（后者只用 stub 证 override 接线、无真推理）。`RC_E2E_BILL=1` |
| `dc-smoke.ts` / `steer-*.ts` / `ma-e2e.mjs` | 见各脚本头注 |
