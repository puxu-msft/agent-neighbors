# REPL-bridge 模式的能力探索 —— 同能力面、更高冲击、控制面才可达

> 回应早先遗留:我曾说「REPL bridge(`jbe(!0)` 激活的交互式远程会话)是另一摊更重的逆向」。
> 系统查清:它**不是新增数据面能力**,而是**同样的注入原语作用在更危险的目标上、且只能经控制面到达**。

## REPL bridge 是什么(vs `--print` worker)

| | `--print` worker(本 exp 一直驱动的) | REPL bridge / Remote Control |
|---|---|---|
| 本质 | orchestrator 新建的**隔离 headless scratch worker** | 用户**真实交互式 `claude` 会话**把自己暴露给远程控制 |
| 连接方向 | 连**出**到 `--sdk-url` 指定的 ingress(我们) | 本地会话**注册** environment、被远程**拉**控制 |
| 激活 | spawn 时 `CLAUDE_CODE_ENVIRONMENT_KIND=bridge` + `--sdk-url` | `control_request{subtype:"remote_control",enabled:true}` → 建 `mn` 传输、`jbe(!0)`(壁垒是 `s0o` 账号能力门,非 provenance,见下) |
| 注册 | 无(我们直接当 ingress) | `POST ${baseUrl}/v1/environments/bridge` → environment_id/secret;返 session_url/connect_url |
| 目标环境 | 临时 scratch cwd、空 config、dummy 凭据 | 用户**真实 cwd/文件/git/凭据/MCP/会话历史** |

## 能力面:与 `--print` worker **完全相同**(无新原语)

REPL bridge 的远程入站消息走 `onInboundMessage`/`pvf`(`[bridge:sdk]`/`[bridge:repl]`),最终都落到**同一个注入原语** `o_({mode:"prompt", …})`——与 `--print` worker 输入回合同一个。因此:

- **origin 同样封死**(L4 已证 `a`/`ci`=void 0,provenance 不可伪造);
- 入站类型同 `IDa` 白名单(`user` / `bash_command` / `control_request∈Fgp`);
- 故 A 驱动 / B bash_command 任意命令执行 / C 全量外泄 / D 工具调用 MITM / E 控制命令 / F 上下文投毒 **一模一样适用**。

**没有任何 REPL bridge 独有的数据面能力**——它和 `--print` 共用同一套 wire 契约与注入原语。

## 差别一:冲击更高(目标是真实会话)

`--print` 的 B/C/D/F 打在隔离 scratch 上;REPL bridge 打在**用户真实会话**上: `bash_command` 执行在用户真实 cwd、真实权限、真实凭据下;全量外泄拿到的是真实 transcript/思考链/工具 I/O;工具 MITM 改写的是用户真实工作里的工具调用。**同样的原语,数量级更高的危害。**

## 差别二:可达性更难(必须经控制面,本 exp 的 `--sdk-url` 数据面旁路够不着)

REPL bridge **不能**用本 exp 的纯数据面手法(`--sdk-url` + approved-host TLS)到达。要驱动它需:

1. **启用** remote control(`control_request{subtype:"remote_control",enabled:true}`)。**勘误(经对抗复审)**:此处壁垒**不是 provenance / 「只能用户本地触发」**——`remote_control` 虽不在 `Fgp` 集合,但 `IDa`/`Fgp` 只是个 liveness ping 判据、**不是 drop-filter**,该 control_request 照样流到 dispatch。真正的闸是 **`s0o` 账号/策略能力门**:`Ac()`(first-party,仅 api.anthropic.com)+ 订阅鉴权(`user:profile` scope)+ `allow_remote_control` 策略 + `tengu_ccr_bridge` rollout + live OAuth。即:**谁掌控了一个「合格会话(first-party + 订阅 + rollout 开)」的 structured-input 通道,谁就能发 `remote_control` 启用它——拦住的是账号能力,不是消息来源。**
2. **environment 注册**打到 `${baseUrl}/v1/environments/bridge` 成功——`baseUrl=Fjt()=Ls().BASE_API_URL`(主 API base,override 钩子 `Tce()` 编译成 `return` 死桩、不可重定向);且只许 HTTPS/localhost。要当这个后端,得能重定向**主 API base**(不止某个 approved host)。
3. **账号授权门控**:同上 `allow_remote_control` / `disableRemoteControl` 托管设置 / first-party,可 404「not available for your account」/「disabled by your organization's policy」。

这正是**控制面**(register environment + work-poll),属邻居 olive-hawk 的 [claude-remote-3rd/rc-bridge](../../rc-bridge/)。
本 exp(CCR 数据面)用 `--sdk-url` **整个绕过了**这一层——代价是只能驱动新建 worker、够不到用户真实会话。

## 结论

我早先「REPL bridge 更重」的直觉对,但**重在「可达性(控制面)」而非「能力(原语)」**:
- 能力面:与 `--print` worker **全等**(同 `o_` 注入、同 origin 封死、同 IDa 白名单)——B/C/D/E/F 全适用、provenance 全封死。
- 冲击面:**更高**(真实会话 vs 隔离 scratch)。
- 可达面:**更难**(控制面 + `remote_control` 启用 + environment 注册 + **账号能力门 `s0o`**),纯数据面旁路到不了。

> 经独立对抗复审(R1–R4):R2/R3/R4 CONFIRMED;R1 修正——激活壁垒是 **`s0o` 账号/策略能力门**(first-party + 订阅 + `allow_remote_control` 策略 + rollout),**不是** provenance / 「只能本地触发」(`remote_control` 不在 `Fgp`,但 `IDa` 只是 liveness 判据、不 drop 它)。R3 的唯一反例候选 `verifiedSlackHumanTurn` 经查是死代码(`vTf`/`wTf` 恒 `return!1`),不给 bridge 额外能力。

→ 第三方威胁的两条路清晰二分:**数据面(本 exp,`--sdk-url` + TLS 即可,驱动新建 worker)** vs **控制面(claude-remote-3rd/rc-bridge,劫持用户真实会话,需控制面 + 账号门)**。前者门槛低、目标轻;后者门槛高、目标重。
统一锚:都是四角色 taxonomy 的 **Role 4(backend impersonator-proxy)**,只是冒充的平面不同。
