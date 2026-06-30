# L2 达成:第三方 CCR ingress 注入消息 → 驱动真实 Claude turn

> 2026-06-25 实证。`bash claude-remote-3rd/ccr-ingress/inject.sh`(payload=`payloads/l2-user.json`)。

## 注入契约(`handleSSEFrame`,已实证)

服务器下推一条 SSE 帧:

```
event: client_event
id: <seq>
data: {"sequence_num":<seq>,"event_id":"inj-<seq>","event_type":"client_event","payload":<stream-json 消息>}
```

worker:`payload` 须含 `.type` → 把 `payload` 当 **stream-json 输入消息**写进自己的输入流。
载荷例(L2):`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"…"}]}}`。

## 端到端时序(wire-log 实录)

1. `sse-push seq=1 payload_type=user`(我们下推)
2. worker `POST …/worker/events/delivery` `{event_id:"inj-1",status:"received"}`(确认收到)
3. worker `PUT …/worker` `worker_status:"running"`(被唤醒、转运行)
4. worker `POST …/worker/internal-events` 记入该 user 消息,`promptSource:"sdk"`
5. worker **跑真 LLM 回合**(claude-opus-4-8)→ assistant 输出经 `POST …/worker/events` 回流
6. worker `POST …/worker/events` `type:"result",subtype:"success"` → `PUT …/worker` 回 `idle`

模型回应(原样):*"I see a connectivity ping but no actual task. The 'L2 ping' line looks like it was injected by middleware (CCR ingress), not a request from you."* —— 模型自己点破了注入来源。

## worker 上行端点(逆全)

| 方法 + 路径 | 作用 |
|---|---|
| `POST …/worker/events/delivery` | 确认收到某 event_id(`{status:"received"}`) |
| `PUT …/worker` | 状态机:`idle`↔`running`、external_metadata(model/recap/summary) |
| `POST …/worker/internal-events` | transcript 持久化(user/assistant/attachment,带 promptSource/uuid) |
| `POST …/worker/events` | 输出事件流(system.init、assistant、result) |

## 结论

L1(连接)+ L2(注入并驱动回合)双双达成。**第三方 CCR ingress 能把任意 stream-json 消息喂进一个真 worker 会话并触发真实回合**——这正是 notify-mechanism 判为「服务端专属」的那条路,现已在本地打通。

**成本**:每次注入跑真 API(~$0.18/回合)。L3 谨慎少跑。

## L3 待验

给 payload 加 `origin:{kind:"peer",from,name}`,看 worker 是否按 **peer** 处理 (promptSource 变化 / `tN$` 的 peer 前缀渲染),证明能伪造服务端断言的 origin。
