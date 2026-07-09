# scenarios/ — 手动真机冒烟门（billed，NOT CI）

> **大部分确定性、免费的 E2E 覆盖已迁入 `test/`（`bun test`）**：主 stdio-agent 路径见 **Gate A `test/smoke.test.ts`**（分阶段：免费确定性 boot/turn/tool/cancel/shim-on + 一个 `RC_E2E_BILL=1` 的真 claude 尾），Managed-Agents Form C 见 **Gate B `test/ma-e2e.test.ts`**（免费全栈集成 + billed 真 claude 尾），二者用确定性 oracle `test/support/fake-claude-query.mjs`。**本目录现只留：billed 的真·模型决策门 + fixture-capture 工具。** 已退役并被上述两门吸收的旧脚本（`dc-smoke.ts`/`shim-e2e.mjs`/`steer-de-gate.ts`/`ma-e2e.mjs`）见 git 历史。

这里的每个脚本都是**手动运行**的真机冒烟门：驱动真实的 `claude`（Agent SDK）或真实后端，验证某条链路在真线路上确实工作。它们**花钱、起真子进程、不进 CI**——单元/集成/E2E 测试在 `test/` 下（`bun test`）。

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
| `websearch-smoke.ts` | 内置 `web_search` MCP 工具在真线路注册 + 被调用 + 结果到达帧（拆分断言；provider 从被封 IP 允许为空）。真·模型决策(模型是否调用工具)需真 claude,故留 billed。 |
| `enrichment-smoke.ts` | **fixture-capture 工具**(非常跑门):`is_error` → ``` 围栏的真线路捕获(已产出 `test/fixtures/is-error.sdk.jsonl`);`web_search_result → resource_link` 因不 provision Anthropic SERVER 工具而 dormant。需要重采样 fixture 时跑。 |
| `steer-poc*.ts` | 早期 steering PoC(见各脚本头注);steering 的门已迁入 Gate A `test/smoke.test.ts` stage 3(真 claude,接受 steered/FIFO 双分支)。 |

**已退役(被吸收,见 git 历史)**:`dc-smoke.ts`→Gate A(cancel 的**适配器接线**确定性 stage 2 + 真 turn/usage/reconcile stage 3);`shim-e2e.mjs`→Gate A shim-on stage 2(确定性;tap 是与 claude 无关的字节流,另有 shim-decode/shim-tap 单测字节级覆盖);`ma-e2e.mjs`→Gate B `test/ma-e2e.test.ts`(确定性 stage 1 + billed stage 2);`steer-de-gate.ts`→Gate A steering stage 3(分支 A)。

> **诚实说明——退役时未 billed 重跑的三个 real-claude n=1 证明**(适配器逻辑均已确定性覆盖,残余低风险,见 [`../docs/deferred-backlog.md`](../docs/deferred-backlog.md)):① dc-smoke 的**真 claude 兑现 `interrupt()`**(Gate A cancel 只证适配器接线,非真 claude 交付);② tap **在真 claude 流上**(Gate A shim-on 用 fake;字节流与 claude 无关且有单测);③ steer-de-gate **分支 B 的真·原子 FIFO 行为**(`test/consumer.test.ts` 覆盖的是 consumer 的交织/结算**逻辑**——turn-2 在 turn-1 结算**后**推入,非原子回合中途;billed steering 接受 FIFO 分支但不专门驱动非工具原子情形)。这三者是「适配器逻辑已确定性证」而非「真 claude 行为仍被 billed 门证」——刻意不加回低价值 billed 测试,如需可从 backlog 提取。
