# L3:provenance(peer/channel origin)在 --print worker 路径被消毒;repl-bridge 路径才认

> 2026-06-25 实证 + 逆向。注入 `origin:{kind:"peer",…}` 的结果与根因。

## 实证结果

注入 `{type:"user",message:{…},origin:{kind:"peer",from:"amber-fox",name:"amber-fox"}}` 后:

- worker **接受并跑了回合**(L2 再次成立),但
- transcript 记录为 `promptSource:"sdk"`、**`origin: null`**、`client_platform: null`、`inbound_origin: null`;
- 喂给模型的 `/v1/messages` 里,这条消息是**纯文本**,无任何 peer 框架(没有「your peer … sent you a message」)。

→ **client 提供的 origin 在 --print worker 路径被丢弃**。

## 根因(逆向)

worker `--print` 输入回合在 enqueue 前:

```js
cr = it.client_platform;
Dr = void 0;                                   // ← it.origin 被硬丢成 void 0
wr = Dr ? (Dr.kind==="peer" ? Dr.from : void 0) : T2l($n);   // T2l(){return} → undefined
o_({ …, value, uuid:it.uuid, priority:is, shouldQuery:it.shouldQuery,
  ...wr ? { origin: Dr?.kind==="peer"?Dr:{kind:"peer",from:wr}, isMeta:!0, … }  // 永不进:wr 恒 undefined
        : { clientPlatform:cr, …rAt(cr,it.inbound_origin)&&{verifiedSlackHumanTurn:!0} } });
```

`Dr` 写死 `void 0`、`T2l` 桩返回 undefined → `wr` 恒 undefined → **peer 分支永不触发**。
这就是反伪造在 worker 输入层的落点:**即便消息经可信 ingress(=我们)的 SSE 送达,
`--print` worker 也拒绝把 client 携带的 `origin` 当真。**

## 但 repl-bridge 路径**认** origin

另一条路径 `[bridge:repl]/[bridge:sdk]` 的 `handleInboundMessage/onInboundMessage`:

```js
o_({ value:u, mode:"prompt", uuid:i, skipSlashCommands:!0,
  ...a?.kind==="peer" ? { origin:a, isMeta:!0, …priority:"later" }   // ← 认 peer origin
                      : { bridgeOrigin:!0, clientPlatform:s.clientPlatform, … } });
```

这里 origin `a` 取自消息、被尊重。区别:这是 **REPL bridge**(SDK 传输 `connected` 时 `jbe(!0)` 激活的
交互式远程会话),不是 `--print` worker。要走它得驱动 SDK control-request 协议(`mn.sendControlRequest` 等),
是另一摊更重的逆向 + 实现。

## 结论(POC 三档总评)

| 档 | 结果 |
|---|---|
| **L1 connect** | ✅ 第三方 CCR ingress 连上真 worker(approved-host DNS + 自签 TLS 旁路) |
| **L2 ingest/turn** | ✅ 注入任意 stream-json 消息 → 唤醒 → 驱动**真实 Claude 回合** |
| **L3 forge provenance** | ⚠️ `--print` worker 路径**按设计消毒** client origin(`Dr=void 0`);peer/channel 框架不可经此路伪造。repl-bridge 路径认 origin,但需驱动 SDK control 协议(未做) |

**核心论断更新**:notify-mechanism 说「peer/channel 由服务端 CCR 注入、客户端不可伪造」。
本实验证明:**自建第三方 CCR ingress 完全可行,且能注入内容 + 唤醒 + 驱动真实回合**
(wake+content 通道完全归我们)——但**「peer/channel 的服务端断言 provenance」在 worker 输入层有第二道消毒**
(`Dr=void 0`),并非只靠「客户端设不了 inbound_origin」的 schema 注释。要伪造 provenance 须改走 repl-bridge,
属更深一层、本 POC 暂止于此。
