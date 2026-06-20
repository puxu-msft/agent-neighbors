// 测试运行器预加载：领域/契约测试在 Redis 单后端上跑（阶段1 收口后 FS 后端已删，redis 是唯一路径）。
// 用 ??= 不覆盖测试体显式设定——redis-contract 设具体地址、storage-factory 测旋钮语义，均不受影响。
// 经 node --import（package.json test:node）与 bun preload（bunfig.toml）加载，在任何测试模块前设好 env。
// STORAGE_BACKEND 此处仅作「redis 地址内联旋钮」的默认（非 url 值 → conn.mjs 回落默认本地地址 127.0.0.1:6379）。
process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND ??= 'redis'
