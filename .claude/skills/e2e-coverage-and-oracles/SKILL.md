---
name: e2e-coverage-and-oracles
description: 当你要写/审 E2E 或集成测试、判定某 use-case 该用确定性测试还是 billed 真机门、为昂贵真实依赖(真 claude/真后端/真模型)造 fake oracle、把测试做成分阶段、或将要声称「某路径覆盖了/该加个真机测试」之前使用。真机 billed 测试常被滥加成冗余、smoke 常止步握手漏掉真正的路径、fake 常自洽照绿。
---

# e2e-coverage-and-oracles —— E2E 覆盖 + oracle + 分阶段纪律

## 决策头(先看这几条铁律)

1. **E2E 只在「真缝只有真跑才抓得住」时才值得。** 真 subprocess / 真 transport / 真 inference 能抓、而 in-process/unit 结构性抓不到的 bug 类 —— 才配 E2E。其余用确定性测试(免费、快、不 flaky)。
2. **确定性优先,billed 只留给真·推理依赖。** 能用 fake stream-json oracle 顶替的真依赖(真 claude 的协议/接线/权限往返),一律做成**确定性 E2E**(真进程/真线 + fake oracle)。**只有**真正取决于真实模型行为的缝(真 steering 非确定性、真工具决策、真 usage 数值)才 billed。
3. **绝不加重复的 billed 测试。** 一个 billed 测试必须抓到「没有免费测试能抓」的 bug 类;**绝不**去重证已被分别覆盖的两个事实的**合取**。
4. **分阶段、cheap→expensive、skip 要响。** 一个测试文件按阶段排序:免费确定性阶段(boot、faked turn)在 test runner 里常跑;billed/慢阶段用 env flag opt-in(`skipIf(!RC_E2E_BILL)`),skip 必须显式(marker),**绝不让 skip 冒充 pass**。
5. **built ≠ runs;self-consistent ≠ 验证。** clean build/typecheck 不等于能跑;跑真产物。自己两端共享的假设不能当判据。

## 战例:本仓库 acp-adapter 的三次踩坑(2026-07-09)

- **加了冗余 billed 门(反面教材)。** 写了 `dist-copy-run-e2e`(拷 dist 到 /tmp、真 claude 跑一轮),花钱证的是「bundle==源」(已由确定性 `dist-smoke.test.ts` 跑真产物免费覆盖)× 「真 claude 一轮」(已由 `ma-e2e --live` 覆盖)的合取 —— 零增量。**已删(commit `3bbdb65`)。** 判据:能用免费测试覆盖的,别花钱;别 billed 一个合取。
- **smoke 止步握手,漏掉主路径。** 老 `smoke.test.ts` 只 spawn `index.ts` 跑到 `initialize`,从不发 prompt;主生产路径「spawn index.ts + 真 ACP stdio + 完整一轮」被拆在 smoke(只握手)/dc-smoke(无线)/transport-parity(fake SDK)三处,没一处合一。**碎片化本身是缺陷** —— 一张覆盖矩阵才看得出。
- **造了确定性 oracle 把它补免费。** `test/support/fake-claude-query.mjs`:一个**交互式** stream-json fake,答 SDK 的 `control_request{subtype:initialize}`(request_id 必须回配、否则 `initializationResult()` 挂死 —— **盲 replay `wire.out.jsonl` 的录制 id 永不匹配**),再对 prompt 发 assistant+result。经 `CLAUDE_CODE_EXECUTABLE` 逃生阀指过去,驱动**真 index.ts** 跑完整一轮到 `end_turn`,确定性、零成本。这把 billed-only 的缝变免费。

## 建覆盖矩阵(声称「覆盖了」前必做)

列出主要 use-case / 集成缝(读 README/docs 定锚),每个按四档分类,cite file:line:
- **E2E-real**:billed 场景真跑真依赖端到端。
- **E2E-deterministic**:真 subprocess / 真 transport(真端口 / 真 stdio pipe / 真 OS child)+ fake oracle。免费、不 flaky。**首选**。
- **Integration(in-process)**:多组件真接线,但 process/transport 边界打桩(fake SDK / stub server / DI fake child)。
- **Unit-only / GAP**:真缝无端到端行使。
**碎片化是发现**:一个缝只被拆在多个各缺一条腿的部分测试里(如上「主路径」),要显式点名。按风险排缺口:有真生产 use-case 且真缝零端到端行使 = 高。

## 造 fake oracle 的配方(确定性顶替真依赖)

- **交互式,不盲 replay。** 真依赖若有握手/控制往返(initialize、can_use_tool、mcp_message),fake 必须**读动态 id 回配**,而非重放录制帧(录制 id/nonce 永不匹配 → 挂死)。协议形状以**录制的真 wire fixture** 为准(如 `test/fixtures/*.wire.{in,out}.jsonl`),别猜。
- **经真产品的逃生阀注入。** 用产品自己的 override(如 `CLAUDE_CODE_EXECUTABLE` → `pathToClaudeCodeExecutable`)把真进程指向 fake,从而驱动**真进程/真线**,只把最末端的真依赖换成 fake —— 中间全是真代码路径。
- **独立 oracle。** 断言用与被测两端**不共享**假设的判据(录制 fixture、真文件系统 marker、字节相等 passthrough)。别断言 mock 自己的返回值、别读回刚写的字面量、别 byte-pin 模板文案。
- **参数化行为,别硬编一条路。** fake 按输入(prompt 指令 / env)选路(text / tool+permission / cancel / error),一个 oracle 覆盖多阶段。

## 分阶段门的形状

一个文件、一条有序序列,摊薄 setup、cheap→expensive:

| 阶段 | tier | 覆盖 | gating |
|---|---|---|---|
| 1 | FREE(常跑) | boot + 握手 + stdout-pollution guard | 普通 `it` |
| 2 | FREE(常跑) | 完整 turn / tool+permission / cancel —— 经 fake oracle 真跑真进程真线 | 普通 `it`(需 oracle) |
| 3 | BILLED(opt-in) | 一轮真 inference(realism / 真 usage / 真非确定性) | `it.skipIf(!process.env.RC_E2E_BILL)` |

`bun test` 得免费前缀(快 dev 反馈);`RC_E2E_BILL=1` 追加 billed 尾。**smoke 就是 stage 1** —— 让它长成 E2E 的第一阶段,而非独立文件。多个真机场景(steering / shim-on / web-search)折进同一门的 stage-3 各阶段,别每个开一个 billed 文件。

## 定期修剪(审测试套件时)

只砍**真** duplicate(严格子集、同输入同 oracle)/ vacuous(自洽、读回字面量、byte-pin 文案、恒真)/ dead(测已删行为、skip 无归途)/ misleading(名 X 断言 Y)。**每条对源码核实再动**,**绝不**以覆盖重叠 / 简单 / ROI 为由砍有价值的行为测试。改 vacuous 优先「改成非空」而非删(如把 `f(自身常量)` 改成 `f(字面量)`)。

## 关联
- billed 真机跑法(隔离 config dir + 凭证副本 + 清理、断 tool_result 非 tool_call 帧、拆接线 vs provider)见 `codex-billed-e2e` skill 与本仓库 `acp-adapter/scenarios/README.md`。
- wire/格式判据的独立 oracle、self-consistent 陷阱见 `intercom-test-discipline`。
- 「built≠runs / BLOCKER 也要在真 runtime 验」见 memory `verify-blocker-on-real-runtime-not-code-reading`。
