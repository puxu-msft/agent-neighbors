# exp/mcp-forced-wait

**问题**:Claude Code 是否支持「强制等待的 MCP call,永远不会因超时而跳过、去做后续任务」?hook 能否辅助做到?

**一句话结论**:tools/call 在超时预算内确实被**同步强制等待**(不会跳过去干别的),但**永有硬墙钟超时**(默认≈27.8h,硬上限≈24.8 天,progress notification 也不能延长),超时是**显式错误**而非静默跳过;想「等很久/等到条件成立」的正确路是 **hook**(`asyncRewake` 后台阻塞 watcher / `Stop` 钩子 `exit 2` 挡停),不受 MCP 超时上限约束。

完整论证、证据、常量见 **[FINDINGS.md](FINDINGS.md)**。

## 目录

```
scripts/
  probe-cc-timeout.sh        # 从 CC 二进制取证超时常量(tk5/sn7/in7、ek5、看门狗)
  blocking-mcp-server.mjs    # 最小手搓 stdio MCP server,sleep(ms);ms<0 永不返回
  drive-blocking.mjs         # 驱动端,复刻 CC 的 Promise.race([callTool, 超时])
artifacts/
  cc-2.1.175-constants.txt   # probe 脚本对 CC 2.1.175 的实测输出
  demo-run.txt               # drive-blocking 三场景实跑输出
```

## 复跑

```bash
./scripts/probe-cc-timeout.sh        # 二进制取证(默认对象 = 本机 CC 2.1.175)
node scripts/drive-blocking.mjs      # 活体阻塞演示(零依赖)
```

## 关键数(CC 2.1.175)

| 常量 | 值 | 含义 |
|---|---|---|
| `tk5` | `1e8` ms ≈ 27.8h | stdio tools/call 默认超时 |
| `sn7` | `2147483647` ms ≈ 24.8 天 | 硬上限(clamp 顶) |
| `in7` | `60000` ms | 远程/SSE 默认 |

相关项目机制:`plugins/neighbors/scripts/idle-rewake.mjs`(asyncRewake watcher)、`docs/wake-direction-keep-asyncrewake.md`、`docs/wake-direction-keep-channel.md`。
