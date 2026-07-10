# 对抗式复审 findings — sharded-cooking-rabin.md(只读)

详见对话最终输出。下为 findings 摘要(严重度/文件:行/失败时序/修法)。

## CRITICAL
- F1 notify=one 交接给 idle 订阅者 → 永不唤醒(设计硬伤)。watcher predicate=lockFree 对被交接者恒 false;.resolved 仅 PostToolUse drain。
- F2 ns===undefined 旧锁迁移期被判不冲突 → 双授予。

## HIGH
- F3 FS handoff 窄缝可丢锁(非仅退化重抢):captureUnlink 已删旧锁、O_EXCL 建新失败 → 锁彻底消失。
- F4 ns parity 无独立 oracle:Redis 测 skip-if-down,behavioral 自洽,JS/Lua conflict 无共享语料对拍。
- F5 notify=all 的 .resolved marker 无人 drain(若订阅者 idle)+ maxTransientWatchers 被订阅放大击穿(F7 合并)。

## MEDIUM
- F6 handoff-to-DEAD:reclaimable 按 holder_alias,交接给将死/已死目标 → 锁悬挂至下次 GC。
- F7 subscribe 自动武装 watcher 上限击穿 + 单例 pidfile 冲突。
- F8 .resolved 跨 sid 目录串扰(按 sid 隔离,需确认 id 命名)。
