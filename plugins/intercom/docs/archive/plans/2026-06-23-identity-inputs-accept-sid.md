# 身份输入统一接受 sid + 可选 @ 前缀

> ⚠️ **已归档·时点快照(仅供溯源)。** 本计划让所有收「同伴身份」的输入位（`send.to`/`query.as`/`query.sender`/`lock.to`/`update_room_members.add/remove`/`list_rooms.as`）统一接受 别名或会话 sid（可选 `@` 前缀），未知身份报错。
> **现状：已实现且仍为当前——今日刚完成并合入 main（`6783cdf` feat + `43d3969` docs，483 测试绿、过独立安全对抗复审），为当前设计。** 活文档已回写（ARCHITECTURE 身份输入统一模型 + README/SKILL 工具表）。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §7a 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
>
> 用户指令（2026-06-23）：「能输入 alias 的地方都应该能输入 sid，如果需要，也可以加 @ 前缀。」本文留作设计快照。

## 已定决策（用户拍板）

1. **`@` = 「这是同伴」标记**（类比 `#房间`）：可选前缀，剥除后内容按「别名优先再 sid」解析。裸 `x` 与 `@x` 等价，都接受别名或 sid。`send` 的 `to` 里 `@x` 明确表「同伴」（区别于 `broadcast` / `#房间`）。不是「强制 sid」语义。
2. **未知身份 → 报错**：`as`/`to` 等填了个**既非活别名、也查不到会话**的串 → 抛错（类似 send 现有的 `targetOffline`），不静默返回空。

## 核心：统一解析助手

新增 `resolveIdentity(input) → { sid, alias }`（落在 `lib/identity.mjs`，与 `resolveAlias`/`aliasForSession` 同域）：

```
function resolveIdentity(input):
  x = input.startsWith('@') ? input.slice(1) : input   // 剥可选 @
  sid = await sidForAlias(x)
  if (sid) return { alias: x, sid }                      // x 是活别名
  alias = await aliasForSession(x)
  if (alias) return { sid: x, alias }                    // x 是已知 sid（有 session:self 记录）
  throw new Error(unknownIdentity(input))                // 既非别名也非已知 sid → 报错
```

调用方按需取 `{sid, alias}`：需 sid 的（memberRooms/membership/delivery/handoff-match）用 `sid`；需展示名的用 `alias`。

## 改动面（每个收别名的输入位）

| 工具 | 参数 | 现状 | 改为 |
|---|---|---|---|
| `send` | `to` | 别名 / broadcast / #房间 | + `@?<别名或 sid>`（p2p 解析经 resolveIdentity） |
| `query` | `as` | 别名（视角，留空=自己） | + sid；resolveIdentity 取 {sid,alias}（inbox 用 sid、显示用 alias） |
| `query` | `sender` | 别名（过滤） | + sid → 解析成 alias 再过滤（消息 from 存 alias） |
| `lock` | `to` | 别名（交接目标） | + sid；`chooseHandoffTarget` 匹配从「只比 alias」→「比 alias 或 sid」（与 maroon-heron 协调，ta 正改这块） |
| `update_room_members` | `add`/`remove` | 别名数组 | + sid；resolveIdentity 取 sid（membership keyed by sid）+ alias（presence 展示） |
| `list_rooms` | `as` | 别名 / __project__（我刚加，现 try-alias-then-sid + 静默空） | 改用 resolveIdentity（未知身份**报错**，翻转现有 as=ghost 的 noRoomsMatch 行为）；`__project__` 仍是「全部」哨兵、先于身份解析判 |

`from` 永远不变（服务器从本会话 sid 解析、从不收用户输入）。

## zod / 校验

- 新 `identityField`：`/^@?[A-Za-z0-9_-]+$/`（含大写以容 ULID sid；含 `@`/`_`/`-`；**禁** `/` `:` `.` 控制字符 → redis key 注入安全）。替换现 `aliasField` 在 as/sender/lock-to/members 的用法。
- `sendToField` 扩成 `/^(@?[A-Za-z0-9_-]+|broadcast|#房间名)$/`（`broadcast` 保留词先判）。
- handler 边界 `assertAlias` → 改为 `assertIdentity`（容 `@`/sid 字符集，仍挡路径穿越）；`from`（服务器自解析）继续用 `assertAlias`。
- `__project__`：在 `list_rooms` 是「全部」哨兵，先于 resolveIdentity 特判；不进 identityField（它走 roomField 同款或单独容纳）。

## 错误文案（messages.mjs，maroon-heron 释放后）

- `unknownIdentity(input)`：`未知身份 "<input>"：既不是在线同伴的别名，也不是已知会话 sid；先用 list 查看在线同伴。`（与 `targetOffline` 谱系，措辞别揉）。
- 各 param 描述更新：as/sender/to/add/remove 注明「同伴别名或 sid，可加 @ 前缀」。

## 测试

- `resolveIdentity` 单测：别名→{sid,alias} / sid→{sid,alias} / @前缀剥除 / 未知→抛错。
- 各 handler：as/sender/to/members 传 sid 能命中；传 @别名 等价；传未知串报错。
- **翻转** `list_rooms` 现有 `as:'no-such-peer'`/`as:'ghost'` 测试：从 `/没有匹配/` 改成 assert.rejects 未知身份；新增「as=真实 peer 但零房间 → noRoomsMatch」保留合法空态。
- 文档回写：ARCHITECTURE/README 工具表 + SKILL（as/to 注明 sid+@）+ descListRooms 等。

## 序与协调

- maroon-heron ENGAGED 持 `impl.mjs`+`locks.mjs`，正做 lock subscribe-wake + wait（c2c2e1e）。我**等其全部落地**再上，已订阅 impl.mjs 锁。
- 已提醒 ta：`chooseHandoffTarget` 别写死「alias 唯一」假设（我接手时要扩成 alias-or-sid 匹配）。
- 落地后按 fine-grained pathspec 分阶段提交、过独立对抗复审。
