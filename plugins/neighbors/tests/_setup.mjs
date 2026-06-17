// 测试运行器预加载：领域/契约测试默认在零依赖 fs 后端上跑（redis 端口正确性由 contract/redis-* 显式覆盖）。
// 用 ??= 不覆盖测试体显式设定——redis-contract 设 redis、fs-contract 设 fs、storage-factory delete 测默认语义，均不受影响。
// 经 node --import（package.json test:node）与 bun preload（bunfig.toml）加载，在任何测试模块前设好 env；
// 避免默认后端翻 redis 后，~30 个内部走端口的领域测试误连 redis（本地污染真库 / CI 无 redis 则 fail）。
process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND ??= 'fs'
