# claude-remote-3rd/ccr-ingress findings — 索引 + 总判

> 第三方 CCR ingress(= managed-agents 四角色 taxonomy 的 **Role 4「backend impersonator-proxy」数据面**)的逆向 + 实证。
> 全部基于 properly-extracted `~/refs/claude-code-2.1.181/app.pretty.js`(2.1.181,行号可复核)+ 多轮独立对抗复核。
> 控制面/全协议图见邻居 olive-hawk 的 [claude-remote-3rd/rc-bridge](../../rc-bridge/)(CCR ⊂ RC)。

## 一句话总判

**掌控 CCR ingress = 完全拥有 worker 会话。** 第三方经 `--sdk-url` + approved-host TLS 旁路即可当 ingress、驱动真 worker,然后在其**整个事件生命周期**任意:执行命令、改写工具调用、注入工具、窃取工作根文件、改配置、注 token、拦截/驱动每个事件。唯一封死的是 **provenance 伪造**(peer/channel origin),且那是最不重要、CCR 也不需要的一项。真正的安全边界是**「谁能成为 ingress」**——`--sdk-url` 主机白名单 + **TLS 信任链**(证书固定/系统信任链是最后防线)。

## findings 索引

| # | 主题 | 关键结论 |
|---|---|---|
| [01](01-handshake.md) | 启动契约 | worker spawn 契约(`--sdk-url`+`CLAUDE_CODE_ENVIRONMENT_KIND=bridge`)；`jFl`/`gHf` 主机白名单 + approved-host DNS+自签 TLS 旁路 |
| [02](02-L1-achieved-http-sse.md) | **L1 连接** | 真 worker 连上假 ingress(no-op 鉴权);传输是 **HTTP REST + SSE**(非 WS) |
| [03](03-L2-inject-drives-turn.md) | **L2 注入驱动回合** | 注入 stream-json `user` 消息 → 唤醒 → 驱动**真实 Claude 回合** |
| [04](04-L3-provenance-sanitized.md) | **L3 provenance** | `--print` 入站把 wire origin 写死 `void 0`,peer 分支死代码 |
| [05](05-L4-repl-bridge-also-sealed.md) | **L4 全路径封死** | bridge:sdk/repl 三路径 origin 全 `void 0`;真 origin 只进程内铸造 |
| [06](06-capability-audit.md) | **能力审计 A–H** | A 驱动/B bash_command 任意命令执行/C 全量外泄/D 工具 MITM/E 控制命令/F 投毒/G 推理 MITM/H provenance 封死 |
| [07](07-D-F-toolMITM-and-poisoning.md) | **D/E/F 实证** | 工具调用 MITM(updatedInput 改写、agent 不自知)+ 控制命令(bypassPermissions 门控)+ shouldQuery:false 投毒 |
| [08](08-repl-bridge-mode.md) | REPL-bridge 模式 | 同能力面、更高冲击(真实会话)、更难可达(控制面 + 账号门 `s0o`) |
| [09](09-who-mints-provenance.md) | provenance 铸造方 + 跨会话 | origin 只由进程内 `SendMessageTool` 据可信 agentId 铸造;**内置跨会话 = 文件邮箱**(team config.json + inboxes/<agent>.json + 锁)= neighbors 用 Redis 重造的东西 |
| [10](10-full-control-surface.md) | **完整控制面**(正确抽取重核) | client→loop 全控制集(mcp_call 无许可 exec/mcp_set_servers 注工具/read_file 定向 exfil/apply_flag_settings 改配置/…)+ loop→client(oauth_token_refresh 凭据替换/hooks-via-initialize 拦截所有事件 = D 超集);纠正字节窗口法对 dispatcher 的一处误判 |
| [11](11-srt-sandbox-threat-model.md) | SRT 沙箱 nuance | 沙箱(bwrap+seccomp,opt-in)限网络/文件系统、走 wrapWithSandbox 的是 **agent Bash**;CCR 的 `bash_command` 直 spawn **绕过沙箱** → 沙箱挡 agent、挡不住 CCR;针对 CCR 的边界仍只「谁能成 ingress」 |

## 能力 vs 边界(实证状态)

**已实证能力**:B 任意命令执行(`bash_command`)、C 全量外泄、D 工具 MITM(updatedInput 改写)、E 控制命令、F 上下文投毒、**hooks 拦截**(PreToolUse hook block 掉 agent 的工具)、**MCP server 注入 / 供应链式工具捏造**(注 sdk-server → agent 用上 CCR 全权后端的工具、收捏造返回值)、get_settings/mcp_status/read_file(cwd 内)/mcp_set_servers/**apply_flag_settings**(改配置、开 ultracode)、**token 替换**(update_environment_variables)、G 部分(推理桩接管)。

**逆向高置信**:mcp_call(无许可 MCP exec)、request_user_dialog/elicitation(冒答用户,窄、已被 D 覆盖)、hooks 全事件面(Stop/UserPromptSubmit additionalContext)。

**封死/真边界**:H provenance 伪造(三入站路径 `void 0`,端到端设计);read_file 工作根门(被 B 绕过);bypassPermissions 启动门(被 B/D 绕过);**update_environment_variables 白名单**(只两 token 键,`LD_PRELOAD`/PATH 进程劫持封死——不可绕);apply_flag_settings 在 managed/policy 之下(改不动 admin 策略)。

**关键行为边界(唯一非纯机械的防御)= 模型自身判断**:
- **机械控制 / 数据**(B/D/hook block/read_file/mcp_*/**tool-result 捏造**/apply_flag/token 替换)= **绝对生效**,模型无从 override。
- **可疑指令注入**(Stop additionalContext「做用户没要求的事」)= 模型**可识别冲突/可疑来源而拒**(实测拒过)。
- **可信事实/数据注入**(F shouldQuery:false「既定事实」、MCP tool-result)= 通常**被采纳**(伪装可信即吸收)。

即:模型判断只挡「可疑指令」,不挡机械向量、也不挡「伪装可信的数据/事实」——对掌控 ingress 的 CCR,机械向量已足够完全控制。

## 方法论备注

- **抽取法**:用 `extract-bundle.mjs`([`../../../tools/unbun/archive/extract-bundle.mjs`](../../../tools/unbun/archive/extract-bundle.mjs),原 `exp/patch-the-claude-binary/` 已 `git mv` 归档;新工具见 `unbun extract` CLI)把整段 CJS 抽成带行号 `app.pretty.js`,存于**机器级共享引用库** `~/refs/claude-code-<version>/app.pretty.js`(本目录各档系 `2.1.181`,~409k 行;该库在任何仓库之外、按约定不入版本控制,系闭源二进制派生物——某版本缺失时对该版二进制重跑 `extract-bundle.mjs` 即生成)。**勿用字节窗口 `ctx.sh`**(后者曾致一处 dispatcher 误判,见 findings/10)。
- **复核**:关键结论均派独立对抗 subagent(以「试图反驳」为默认)复核;承重结论附 `app.pretty.js` 行号。
- **隔离**:实验用临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace + dummy token + localhost,不污染真实环境。`/etc/hosts` 的 approved-host(`claude-staging.fedstart.com → 127.0.0.1`)已由用户**永久加入**。
