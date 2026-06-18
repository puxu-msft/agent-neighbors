# exp/mcp-forced-wait

**问题**:Claude Code 是否支持「强制等待的 MCP call,**同步阻塞会话上下文**、模型原地等结果(如 Wait For Tool Result)、永远不会因超时而跳过去做后续任务」?hook 能否辅助?

**一句话结论**:**能同步阻塞,而且是唯一可能**——MCP 工具调用没有后台模式(`run_in_background` 只属 Bash),`tool_use→tool_result` 契约强制模型这一回合必须拿到结果才能继续。但**永有硬墙钟超时**(默认≈27.8h,硬上限≈24.8 天,progress notification 也不能延长),超时是**显式错误**而非静默跳过。把 `.mcp.json` 该 server 的 `timeout` 调到上限即可「尽量久地同步等」。hook 不是同步等待的必需品(MCP call 自己就够);异步唤醒(`asyncRewake`)是另一条路、本场景不选。

**已用真 CC headless(2.1.175)端到端实测坐实**,见 **[FINDINGS.md](FINDINGS.md)** §三。

## 目录

```
scripts/
  probe-cc-timeout.sh        # 从 CC 二进制取证超时常量(tk5/sn7/in7、ek5、看门狗)
  blocking-mcp-server.mjs    # 最小手搓 stdio MCP server,sleep(ms);ms<0 永不返回
  drive-blocking.mjs         # 协议层驱动端,复刻 CC 的 Promise.race([callTool, 超时])
  run-cc-e2e.sh              # 真 CC headless 端到端:证明会话被同步阻塞 + 超时行为
artifacts/
  cc-2.1.175-constants.txt   # probe 脚本对 CC 2.1.175 的实测输出
  demo-run.txt               # drive-blocking 三场景实跑输出
  mcp-config.json            # E2E 用的 MCP 配置(挂 blocking-mcp-server)
  exp1-out.json / exp2-out.json   # 真 CC 两场实跑的原始 JSON 结果
```

## 复跑

```bash
./scripts/probe-cc-timeout.sh        # 二进制取证(默认对象 = 本机 CC 2.1.175)
node scripts/drive-blocking.mjs      # 协议层活体阻塞演示(零依赖)
./scripts/run-cc-e2e.sh              # 真 CC headless 同步阻塞实证(需登录的 claude)
```

## 关键数(CC 2.1.175)

| 常量 | 值 | 含义 |
|---|---|---|
| `tk5` | `1e8` ms ≈ 27.8h | stdio tools/call 默认超时 |
| `sn7` | `2147483647` ms ≈ 24.8 天 | 硬上限(clamp 顶) |
| `in7` | `60000` ms | 远程/SSE 默认 |

相关项目机制:`plugins/neighbors/scripts/idle-rewake.mjs`(asyncRewake watcher)、`docs/wake-direction-keep-asyncrewake.md`、`docs/wake-direction-keep-channel.md`。
