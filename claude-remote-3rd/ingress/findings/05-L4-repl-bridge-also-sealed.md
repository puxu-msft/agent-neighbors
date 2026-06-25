# L4:repl-bridge 路径也写死 origin=void 0 —— provenance 伪造在**所有**入站路径被封死

> 续 findings/04。用户要求继续验证 repl-bridge 是否认 wire 来的 origin。逆向结果:不认,与 `--print` 同构。

## repl-bridge handler `pvf`(`[bridge:repl] handleInboundMessage`)

```js
async function pvf(e,t,n){
  let s = M7n(e);                 // 解析入站消息 → {content,uuid,clientPlatform,inboundOrigin}(无结构化 origin)
  if(!s) return;
  let {uuid:i} = s, a = void 0;   // ← origin a 写死 void 0(与 --print 的 Dr、bridge:sdk 的 ci 同构)
  ...
  o_({ value:u, mode:"prompt", uuid:i, skipSlashCommands:!0,
    ...a?.kind==="peer" ? {origin:a, isMeta:!0, …} : {bridgeOrigin:!0, clientPlatform:s.clientPlatform, …} });
}
```

## 三条入站路径,无一例外

| 路径 | origin 变量 | 取值 | peer 分支 |
|---|---|---|---|
| `--print` worker | `Dr` | `void 0`(写死) | 死代码 |
| `[bridge:sdk]` `onInboundMessage` | `ci` | `void 0`(写死) | 死代码 |
| `[bridge:repl]` `pvf` | `a` | `void 0`(写死) | 死代码 |

三处 `...kind==="peer"?{origin:…}` 分支**全是死代码**:上游 origin 变量一律写死 `void 0`,
而入站解析器 `M7n` 根本不产出结构化 origin(只读 `uuid/clientPlatform/inboundOrigin`)。

## 唯一活的 peer/coordinator origin:进程内 send 工具

```js
let s = o ? UVa(t,o) : void 0;                                  // o=agentId,来自可信工具调用上下文 t
let i = (o!==void 0 && s!==void 0) ? {kind:"peer", from:s, senderTaskId:o} : {kind:"coordinator"};
o_({ mode:"prompt", …, origin:i, … });
```

origin 由 **harness 在发送侧用自己的 task 上下文盖章**(`senderTaskId` never from tool input),**不经任何网络/wire 输入**。

## L4 终判

**provenance(peer/channel/coordinator)伪造在所有入站路径被封死。** 第三方 CCR ingress
即便完全掌控 wire,也只能注入「无 origin 的普通消息」(promptSource:sdk)——这正是 L2 已达成的;
无法让任何一条消息带上 peer/channel/coordinator 身份。反伪造不是单点(schema 注释),而是
**入站层三处 `void 0` 写死 + origin 只由进程内可信发送方盖章**的端到端设计。

## POC 最终结论

- ✅ **wake + content 通道完全可被第三方 CCR 接管**(L1 连接、L2 注入并驱动真实回合)。
- ⛔ **provenance 不可伪造**(L3 `--print` + L4 repl-bridge/bridge-sdk 全封死)。

notify-mechanism 原判「peer/channel 客户端不可伪造」——**结论对,但理由要修正**:
不是「本地够不着 CCR」(够得着,自建即可),而是「**worker 入站层根本不从 wire 读 origin**」。
