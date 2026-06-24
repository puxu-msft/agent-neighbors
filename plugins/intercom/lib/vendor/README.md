# vendored

第三方运行时依赖在此就地内联（零安装、cache 拷贝即跑），使 lib 在 module-eval 期真零第三方依赖
（钩子裸跑、ensure-deps 引导期可安全 import lib）。`@redis/client` 例外：仅在选 redis 后端时 `await import('@redis/client')` 懒加载，静态链路不碰。

- `eta.mjs` — Eta **4.6.0** `dist/index.mjs`（零依赖纯 ESM）。来源 https://www.npmjs.com/package/eta 。LICENSE 见 `eta.LICENSE`（MIT）。
- `ulid.mjs` — ulid **3.0.2** `dist/node/index.js`（零依赖纯 ESM，仅 `import node:crypto`）。来源 https://www.npmjs.com/package/ulid 。LICENSE 见 `ulid.LICENSE`（MIT, © 2017 Alizain Feerasta）。仅 `monotonicFactory` 经 `../ulid.mjs` 使用。
- 勿手改；升级用 `npm i -D <pkg>@<ver>` 后重拷对应 dist 文件并重注顶部归属头。
- 归属同时内嵌于各 `.mjs` 顶部注释，保证任何拷贝场景下合规。
