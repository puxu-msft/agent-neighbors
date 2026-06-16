# vendored

- `eta.mjs` — Eta **4.6.0** `dist/index.mjs`（零依赖纯 ESM）。来源 https://www.npmjs.com/package/eta 。
- 勿手改；升级用 `node scripts/vendor-eta.mjs`（或 `npm i -D eta@<ver>` 后重拷 dist/index.mjs 并重注 MIT 头）。
- LICENSE：见 `eta.LICENSE`（MIT）。注：`build/build.mjs` 的 `assembleLib` 只镜像 `.mjs`，故 LICENSE/本 README 不进裸钩子镜像树；归属同时内嵌于 `eta.mjs` 顶部注释以保镜像副本合规。
