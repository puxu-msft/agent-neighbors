# Intercom 真机验收清单

单元/集成测试与 CI 覆盖了运行时逻辑，但**插件的安装、命令/skill 的加载与自动触发、以及插件 MCP 工具的真实 id** 只能在真机 Claude Code 中验收。本清单用于一次性确认这些集成点，并消解两个已知保留项。

## 0. 前置

- `~/.claude/sessions/` 须在 Linux 原生文件系统（WSL 勿放 `/mnt/c`）——pid 语义（`process.kill` 验活）依赖之；域数据在 Redis。
- 无 bundle：运行时依赖（`@modelcontextprotocol/sdk`、`zod`、`redis`）由 SessionStart 钩子 `ensure-deps` 预热 + MCP bootstrap 主动确保装进 `${CLAUDE_PLUGIN_DATA}/node_modules`（只装一次）。钩子零第三方（`ulid` 已 vendor、`redis` 懒加载），拷贝即跑。

## 1. 安装

```
/plugin marketplace add /home/xp/src/neighbors
/plugin install intercom@intercom-marketplace
```
然后**新开会话**让 hooks 与 MCP 生效。

## 2. MCP 服务器就绪

- [x] **已真机验证（更名前的旧工具名）**：新会话中 intercom MCP 工具可用（当时为 `neighbors_send/list/status/read`）。**注**：工具已更名（`read`→`query`）、现为 9 工具集（`send/list/status/query/lock` + 4 房间工具 `list_rooms/list_room_members/manage_room/update_room_members`；原 `lock_list` 已并入 `list` 的「活动资源锁」区块）、MCP server `neighbors`→`chat`，新名需重装后复验（见 §3）。
- [x] **已真机验证**：SessionStart 注入身份（出现"你是同伴 **violet-crane**"），`intercom:intercom-coordination` skill 自动加载。
- [x] **顺带验证 pid 活性发现**：磁盘存在一个已死会话 `indigo-fox` 的残留 `.self`/inbox/status，但 `list` 仅显示在线的 `violet-crane`——死会话被正确排除（残留元数据即 §12 延后清理项）。

## 3. 验收保留项 1 —— 真实工具 id（更名后需复验）

skill `skills/intercom-coordination/SKILL.md` 的 `allowed-tools` 现为 9 工具集 `mcp__plugin_intercom_chat__{send,list,status,query,lock,list_rooms,list_room_members,manage_room,update_room_members}`（去 leaf 前缀 + MCP server 改 `chat` 后；原 `lock_list` 已并入 `list`）。

- [x] **历史真机验证（2026-06-13，会话 violet-crane，更名前）**：彼时真实 id = `mcp__plugin_intercom_neighbors__neighbors_{list,send,status,read}`，**证实 id 结构 = `mcp__plugin_<插件名>_<.mcp.json server key>__<registerTool 名>`**。
- [ ] **更名后需复验**：现 server key=`chat`、registerTool 名去前缀（`read`→`query`、新增锁/房间工具）→ 按上述结构推导新 id = `mcp__plugin_intercom_chat__{send,list,status,query,lock,list_rooms,list_room_members,manage_room,update_room_members}`（9 工具，原 `lock_list` 已并入 `list`），已据此更新 `allowed-tools`。重装后真机确认实际 id 与之一致（结构确定，风险低）。
- [ ] 设 `CONTINUATION_CAP=N` 后，在钩子内 `env | grep CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP` 确认 env 名与大小写（折叠行为未文档化）；若实际 env 名不同，相应调整 `lib/config.mjs`。（注：本会话的 Bash 子进程未携带该 env，需在 intercom 钩子内确认。）

## 4. 验收保留项 2 —— 命令与 skill 加载/触发

- [ ] 输入 `/intercom:intercom` 能出现该命令；`/intercom:intercom list` 能驱动 Claude 调 `list` 并呈现同伴。
- [ ] `intercom-coordination` skill 在"多会话协作"信号下自动加载（见 §5），独立任务下不加载。

## 5. 两会话端到端

在**同一仓库**开两个会话 A、B（同终端不同标签或多终端）：

- [ ] `list` 在 A 中能看到 B（及其状态），反之亦然。
- [ ] A `send` 私信 B → B 在**干活过程中**自动收到注入（无需用户转述）。
- [ ] A 广播 → B 收到；A 不收到自己的广播。（广播=项目室 `__project__`，走房间流 `room:__project__:z`）
- [ ] B 回信 A → A 若"想停下"，Stop 钩子 block 续跑并注入 B 的消息。
- [ ] 双方无新消息后各自自然停止（收敛，不 ping-pong）。
- [ ] 关闭 B 的进程 → 稍后 A `list` 不再显示 B（pid 验活下线）。
- [ ] 跨 worktree（设 `SCOPE=repo`）：在同一 repo 的两个 worktree 各开会话，`list` 能互见、互发可达。并确认 MCP 子进程确有 `CLAUDE_PLUGIN_OPTION_SCOPE`（`/proc/<mcp-pid>/environ` 或权限提示）。

## 6. GC 与安全（可选抽查）

- [ ] 多轮广播后，项目室 `__project__`（=广播）流中过保留期下限且被全员相关水位越过的旧消息在下次 SessionStart 后被 `gcRooms` 清理（未读/晚加入者 query 补课窗口内保留）。
- [ ] 私信投递后从 `msg:inbox:<sid>:new`（sid-keyed）经 `claim` 移入 `cur`。

## 7. 回归

- [ ] CI（GitHub Actions）在 push/PR 上跑 `test-node`（Node 22/24）+ `test-bun` + `npm audit` 全绿。

---

发现与预期不符时：回到对应模块（hooks=`scripts/`、工具=`mcp/`、作用域/发现=`lib/{paths,sessions}.mjs`），先对照当前架构 [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)；逐特性的时点设计见 [`docs/archive/`](archive/)。
