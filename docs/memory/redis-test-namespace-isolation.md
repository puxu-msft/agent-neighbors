---
name: redis-test-namespace-isolation
description: "测试/手动验证写 Redis 时用独立测试 namespace 前缀、事后清理,绝不污染真实命名空间"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 4b502ab7-b7bc-4064-a027-e5640c3030bb
---

intercom(plugin) 做手动测试/真机验证、凡会**往 Redis 写键**的操作(手动 node/bun 跑 hook/脚本、造 fake-sid、临时建房/发消息探测),必须先设独立**测试 namespace**:`export CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-<唯一标识>`,使键落 `intercom:{test-…}:` 而非真实 repo 命名空间(`intercom:{<根提交哈希>}:`);**事后 `redis-cli --scan --pattern 'intercom:{test-…}:*' | xargs del` 清理**。

**Why:** 真实命名空间被测试键污染后,孤儿测试记录(fake-sid 的 session:self、verify-room 等)与真实会话数据混在一起,得用户事后手动清;且可能干扰真实会话的 list/liveness。本会话曾犯此疏失(往 `{795993f743397d38}` 真命名空间写 fake-sid/verify-room,后需手动删 123 个孤儿)。

**How to apply:** 任何「手动跑 on-session-start/resolveAlias/send/manage_room 探测」前先 export 测试 namespace;探测完删该前缀。注意:契约**测试套件**(`bun test`)各文件已自带独立 namespace + `__flushRedisNamespace` 清理,无需额外处理——本条针对**主线手动验证**。键前缀现为 `intercom:{ns}:`(见 [[storage-1b-carried-followups]] 之后的端口重构 + neighbors→intercom 改名)。
