# PoC — MCP server instance sharing across main session ↔ Task subagent

> **问题(review §5 平台前提):** 主会话与 Task 工具派生的 subagent 是否共享**同一个 session 级 stdio MCP server 进程实例**(从而共享该进程内存里的状态,如 codex-subagent 的 `handleId→handle` Map)?
>
> 这是 `codex-driver` 上下文隔离面的**唯一硬分叉**:
> - **共享 →** driver-agent 可跨多次派发续同一 codex 线程(`handleId` 传进去即续),§5 几乎零成本可建。
> - **不共享(每 subagent 各自 spawn 独立 server)→** 跨派发续线程不成立,§5 需重新设计。
>
> 源码无法自证,必须经 Claude Code harness 实测。本 PoC 用一个零成本探针直接测该属性(进程身份 + 内存 Map 连续性),不依赖 codex 认证/计费。

## 探针 / Probe

[`server.mjs`](server.mjs) — 一个零依赖(deps 向上解析到仓库根 node_modules)stdio MCP server:
- 启动时 mint 随机 `instanceId` + 记 `pid`,持有一个进程内 `Map`,并向 [`instances.log`](instances.log) 追加一行 `{instanceId,pid,startedAt}`(spawn 进程数的外部审计)。
- 工具:`probe_whoami`(报本进程 instanceId/pid/uptime/storeSize)、`probe_set{key,value}`(写内存 Map)、`probe_get{key}`(读内存 Map,带 reader 的 instanceId/pid)。

已注册到**本地作用域**(`~/.claude.json` 本项目段,非共享 `.mcp.json` → **peers 不受影响**);探针工具已在 `.claude/settings.local.json` 预授权。

## 判据 / Judgment

主会话 `probe_set(k, v)` 后,派 subagent 调 `probe_whoami` + `probe_get(k)`:

| 观测 | 结论 |
|---|---|
| subagent 的 `instanceId`+`pid` == 主会话的,**且** `probe_get` 命中主会话写入的值 | **SHARED** — 同一 server 进程 + 同一内存 Map → §5 可建(持久 handle 续 steer 成立) |
| `instanceId`/`pid` 不同,**或** `probe_get` 未命中 | **SEPARATE** — 每 subagent 自 spawn 独立 server → 跨派发 handle 不连续 → §5 需重设计 |

`instances.log` 的行数是旁证:若整个 PoC 期间只有 1 行 → 全程一个 server 进程;若 subagent 触发新增行 → 每 subagent 各自 spawn。

## 运行协议 / Protocol(⚠️ 需先重载会话)

MCP server 只在会话启动时装载。探针是本会话启动**之后**才注册的,故当前会话尚无 `mcp__shared-instance-probe__*` 工具。

1. **重载本会话**(`/mcp` reconnect,或退出重进 `claude -c` / 重开)让探针装载。
2. 重载后主会话执行:`probe_whoami`(记 instanceId_main/pid_main)→ `probe_set(key="premise", value="main-<时间戳>")`。
3. 派一个 subagent(general-purpose),指令它:调 `probe_whoami` + `probe_get(key="premise")`,原样回传两个 JSON。
4. (加测反向)subagent 再 `probe_set(key="from-sub", value="sub-<ts>")`;主会话事后 `probe_get(key="from-sub")` 验双向。
5. 比对 instanceId/pid/命中,查 `instances.log` 行数,按判据下结论,填「结论」节。

## 结论 / Result

**SHARED — 平台前提成立。** 主会话与 Task 派生的 subagent **共享同一个 session 级 stdio MCP server 进程实例及其内存 Map**。经 headless `claude -p`(探针注册在本地作用域,子会话启动即装载)跑「主上下文 `probe_set` → 派 general-purpose subagent `probe_whoami`+`probe_get`」,**两次独立运行一致**:

| 证据 | run #1 | run #2 |
|---|---|---|
| main vs subagent 的 `instanceId` | 同(`d9667552…`) | 同(`92c96b85…`) |
| main vs subagent 的 `pid` | 同(1057109) | 同(1063889) |
| subagent `probe_get("premise")` | `found:true, value:"MAIN-WROTE-THIS-42"` | 同 |
| subagent whoami `storeSize` | 1(主写入可见) | 1 |
| `instances.log` 行数(#server 进程) | **1** | **1** |

三重独立佐证互锁,排除模型伪造:①同 instanceId+pid(进程身份);②内存 Map 连续(subagent 读到主写入、storeSize 0→1);③客观 oracle——整会话只 spawn 1 个 server 进程(instances.log 1 行)。反向(subagent 写、主读)无需再测:同 pid/instanceId 即同一个 Map 对象,双向平凡成立。

**对 §5 的含义:** `codex-driver` 上下文隔离面**可建、且如 review 所料近乎零成本**——driver subagent 与主会话共享会话级的 `handleId→handle` Map,故一次派发里 `codex_start` 开的 handle 会跨派发存活,第二次派发把 `handleId` 传进去即续同一 codex 线程(粗粒度再 steer)。

**关于 review 前提 #2**(标准 Task 工具是一次性请求→应答、无法向运行中的 subagent 注入新指令):本 PoC 未专测,但这是既有 harness 行为,review 已据此给出两条回退(靠持久 handle 重新派发 / 换双向消息的 agent-team 形态)。前提 #1 既已 YES,回退 1(持久 handle 续派发)现成可用。

> 单会话内共享,不同 `claude` 会话之间不共享(run #1/#2 的 instanceId/pid 各不相同)——与既有「CC 给 stdio MCP server 是 per-session spawn」结论一致,本 PoC 补齐了「同会话内主↔Task 子代理」这一格。

## 清理 / Teardown

结论落定后:`claude mcp remove shared-instance-probe --scope local`,并从 `.claude/settings.local.json` 移除三条探针权限。探针代码 + 本结论文档保留(PoC 留档,不丢弃)。
