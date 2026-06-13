# Neighbors 真机验收清单

单元/集成测试与 CI 覆盖了运行时逻辑，但**插件的安装、命令/skill 的加载与自动触发、以及插件 MCP 工具的真实 id** 只能在真机 Claude Code 中验收。本清单用于一次性确认这些集成点，并消解两个已知保留项。

## 0. 前置

- `.claude/neighbors/` 与 `~/.claude/sessions/` 须在 Linux 原生文件系统（WSL 勿放 `/mnt/c`）。
- 运行时零依赖（MCP 已打包为 `mcp/neighbors-server.bundle.mjs`），无需 `npm install`。

## 1. 安装

```
/plugin marketplace add /home/xp/src/neighbors
/plugin install neighbors@neighbors-marketplace
```
然后**新开会话**让 hooks 与 MCP 生效。

## 2. MCP 服务器就绪

- [ ] 新会话中能看到 neighbors MCP 工具（`neighbors_send/list/status/read`）。
- [ ] SessionStart 注入了身份：上下文出现"你是邻居 **<别名>**"。

## 3. 验收保留项 1 —— 真实工具 id（更新 allowed-tools）

skill `skills/neighbors-coordination/SKILL.md` 的 `allowed-tools` 目前是证据导向猜测 `mcp__plugin_neighbors_neighbors__*`。

- [ ] 实际调用一次 `neighbors_list`，从权限提示或 `/context`/工具列表中记下**真实工具 id**。
- [ ] 若真实 id ≠ `mcp__plugin_neighbors_neighbors__neighbors_*`，把 SKILL.md 的 `allowed-tools` 改为真实 id（四个工具）。改后该 skill 调用免权限提示；不改也只是首次每工具一次提示，不影响功能。
- [ ] 设 `CONTINUATION_CAP=N` 后，在钩子内 `env | grep CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP` 确认 env 名与大小写（折叠行为未文档化）；若实际 env 名不同，相应调整 `scripts/lib/config.mjs`。

## 4. 验收保留项 2 —— 命令与 skill 加载/触发

- [ ] 输入 `/neighbors:neighbors` 能出现该命令；`/neighbors:neighbors list` 能驱动 Claude 调 `neighbors_list` 并呈现邻居。
- [ ] `neighbors-coordination` skill 在"多会话协作"信号下自动加载（见 §5），独立任务下不加载。

## 5. 两会话端到端

在**同一仓库**开两个会话 A、B（同终端不同标签或多终端）：

- [ ] `neighbors_list` 在 A 中能看到 B（及其状态），反之亦然。
- [ ] A `neighbors_send` 私信 B → B 在**干活过程中**自动收到注入（无需用户转述）。
- [ ] A 广播 → B 收到；A 不收到自己的广播。
- [ ] B 回信 A → A 若"想停下"，Stop 钩子 block 续跑并注入 B 的消息。
- [ ] 双方无新消息后各自自然停止（收敛，不 ping-pong）。
- [ ] 关闭 B 的进程 → 稍后 A `neighbors_list` 不再显示 B（pid 验活下线）。

## 6. GC 与安全（可选抽查）

- [ ] 多轮广播后，`.claude/neighbors/broadcast/` 中全员已读的旧消息在下次 SessionStart 后被清理（未读保留）。
- [ ] 私信投递后从 `inbox/<别名>/new/` 移入 `cur/`。

## 7. 回归

- [ ] CI（GitHub Actions）在 push/PR 上跑 `npm ci + npm test + bundle 一致性 + npm audit` 全绿。

---

发现与预期不符时：回到对应模块（hooks=`scripts/`、工具=`mcp/`、作用域/发现=`scripts/lib/{paths,sessions}.mjs`），按 `docs/superpowers/specs/2026-06-12-neighbors-design.md` 核对。
