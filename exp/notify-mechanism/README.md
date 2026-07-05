# exp/notify-mechanism — Claude Code 通知/唤醒机制逆向（研究存档）

为 neighbors 的 **idle 唤醒**（见仓库 [CHANGELOG「idle 唤醒」](../../plugins/intercom/CHANGELOG.md)）而做的源码级调查：
Claude Code 如何把后台任务完成、邻居/coordinator 消息等注入到（可能空闲的）会话。

## 入仓内容
- `findings/SUMMARY.md` — 机制剖析：统一注入模型（`queuedCommands` + `tN$` 渲染 + `origin.kind`）、origin schema、本地可达性裁决。
- `findings/11-method-matrix.md` — 五种唤醒法的可行性矩阵 + 端到端实证记录。
- `scripts/ctx.sh` — 从二进制按字面串提取字节上下文的可复用脚本。
- `scripts/watcher.mjs` — 早期 POC 版事件驱动 watcher（生产版在 `scripts/lib/watch.mjs`）。

## 不入仓（`.gitignore`）
- `findings/*.txt` — 从 Anthropic **专有二进制逐字提取**的原始片段，仅本地保留。
- `findings/binary-path.txt` — 本机专属路径。

## 复现
```bash
BINARY=/path/to/claude bash scripts/ctx.sh '<字面串>' <窗口字节>
```
（`BINARY` 指向 Claude Code 的原生可执行；或在 `findings/binary-path.txt` 写入该路径。）
