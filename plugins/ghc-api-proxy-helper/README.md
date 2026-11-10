# ghc-api-proxy-helper

给 [ghc-api-proxy](https://github.com/puxu-msft/ghc-api-proxy-py) 用的 Claude Code 插件，目前只装了一个 MCP server：`auto-retry`。

## auto-retry 是干什么的

上一回合没能正常结束时——上游（GitHub Copilot 后端）在流中途断掉，或者响应写到一半撞上输出 token 上限（`stop_reason=max_tokens`）——客户端通常只会看到一个硬的 API 错误或一段截断，会话就此停住。代理换一种交代方式：把这一回合合成为一次工具调用，交给本 server 的 `turn_interrupted` 工具（`ghc-api-proxy` 的 `app/pipeline/hand_over.py`，已实现）。工具做两件事——把这次中断记进本地 JSONL，然后返回一句续跑指令：

```
network issue occurred, please continue
```

于是这一轮对模型来说是一个可恢复的普通工具结果，而不是一次致命错误。这句话的措辞与用户规则 `always-resume-agents-for-network-issue` 一致，模型见到它就知道该继续。截断走的是另一句（「接着上次停下的地方继续写」），因为那不是失败，重试也不对。

## 工具契约

`turn_interrupted(category: str, message: str, num_messages: int | None = None) -> str`

- `category`：这次发生了什么。**词表由发出方决定，不是这边命名的**——照 `hand_over.py` 直读，失败走 `network` / `upstream` / `auth` / `internal`（`rate_limit`、`client` 目前不会发出），而一次不是失败的结束**直接把上游的 `stop_reason` 原样当分类发**，默认词表 `hand_over_stop_reasons = ["max_tokens"]`。这里按自由字符串接收，代理那边加分类不会导致调用失败——代价是拼写靠约定维系，见下面的 `reply_source`。
- `message`：这一轮为什么结束。**不是异常原文**：发出方（ghc-api-proxy）把撕裂它的异常链、HTTP/2 事件的释义、以及自己的 `request_id` 与 attempt 数合成一句话，形如

  ```
  httpx2.RemoteProtocolError: <ConnectionTerminated error_code:0, last_stream_id:2147483647, additional_data:None> (HTTP/2 GOAWAY from upstream, error_code=NO_ERROR) [request a1b2c3d4, attempt 1]
  ```

  单行、恒非空、有长度上限。本 server **只把它原样记进 JSONL，不解析、不据以做任何决策**——行为只由 `category` 与 `num_messages` 决定。发出方的格式契约在 ghc-api-proxy 的 `.dev/docs/upstream/retry-and-continuation/README.md`「本仓实际发出的 MCP 工具调用」一节，那边是权威，这里只是转述。
- `num_messages`：被中断的那次请求带了多少条消息，按**客户端自己的对话**计数。**这是判断打转的唯一依据**，判据见下面的「打转识别」。不知道就不传。
- 返回：配置里的续跑指令。回复由 helper 侧的配置决定，代理不参与——所以调整措辞不需要动代理。

代理侧合成 `tool_use` 时要用客户端看到的完整工具名，即 `mcp__plugin_ghc-api-proxy-helper_auto-retry__turn_interrupted`（`mcp__plugin_<插件名>_<server 名>__<工具名>`）。

## 配置

配置全在插件根下的 `config.toml`，**改完立即生效，不用重启 Claude Code**：server 每次调用看一眼这个文件的 mtime、大小与 inode，变了才重新解析。文件语法坏掉时沿用上一份好的值，并把 traceback 记到 stderr（客户端的 MCP 日志里）。

`config.toml` 本身**不进版本控制**（它是你的本地配置），随包的是 `config.example.toml`；整个文件是可选的，缺席等同于内置默认值。要改配置就 `cp config.example.toml config.toml` 再改。

```toml
[journal]
file = "${CLAUDE_PLUGIN_DATA}/auto-retry.jsonl"

[reply]
default = "network issue occurred, please continue"

[reply.by_category]              # 按分类定制；文件里的条目逐键压过内置默认值，未列出的分类落回 default
# max_tokens 的文案是内置的，这里不必重复；要覆盖才写

[loop]
threshold = 0                    # 0 = 只识别不中断；N = 第 N+1 次「没推进的报告」才改口
reply = "this interruption keeps repeating and the conversation is not moving; stop and report it instead of continuing"
```

`[reply.by_category]` 不是锦上添花，而是**默认回复有害时的出口**：对 `auth`（凭据被拒）回一句「continue」必然重复失败、白烧 token，还会掩盖真正需要人处理的问题。要让这类分类返回「停下来报告」，就在这里写。

**键必须与发出方实际发的字面量一致。** 这条是踩出来的：内置文案一度挂在 `truncated` 上，而代理发的是 `max_tokens`，两边从未对上——于是每一次输出写满都静默落回 `reply.default`，模型被告知发生了一次它根本没遇到的网络故障，且**没有任何报错**。现在每条 JSONL 都带 `reply_source`（`by_category` / `default` / `loop`），下次再对不上，记录里一眼看得见。

`max_tokens` 的文案是**内置默认值**（`config.py` 的 `DEFAULT_REPLIES_BY_CATEGORY`，那是这句话的唯一权威），配置文件里不必重复、也不该重复——重复只会带来两处字面量互相漂移。这样安排是因为配置文件既可选又不入库：换一台机器、或者还没建 `config.toml` 时，一次写满输出的回合也必须照常拿到「接着写」。

### 打转识别

一次 hand-over **本身**就会给客户端的对话加两条：带工具调用的 assistant 轮，和带工具结果的 user 轮。所以「没推进」的判据不是「长度相等」而是「只长了这两条」——`num_messages` 比上次多 0~2 条，说明中间那一轮什么都没自己产出，`streak` 加一。三种情况归一：长得更多（在推进）、变短（多半是上下文被压缩，比较基准整个换了）、以及没传 `num_messages`（无从比较）。取向是**没有证据就不算打转**——误判会掐掉一个正在正常推进的会话，漏判只是多烧些 token。

这个「两条」是 hand-over 在 Anthropic Messages 形状下的固有开销，不是可调项；发出方 `client_message_count` 的注释也写着这个数「每次 hand-over 恰好加二」。按「长度相等」判会让计数**永远停在 1**，因为真实链路里两次报告之间总隔着这两条。

有一处代价值得知道：缺一次 `num_messages` 会连累两拍——缺的那一拍自己归一，它之后的第一拍因为没有可比的基准，同样归一。

识别始终开着，每一条 JSONL 都带 `num_messages` / `streak` / `looping` / `reply_source` / `session` / `agent`；**是否中断由 `loop.threshold` 决定**，默认 `0` 表示只看不拦。计数从第一次报告起算，而第一次报告还没有任何东西可比，所以判据是 `streak > threshold`：`threshold = 1` 表示「第二次报告（且中间只多了那两条）才改口」，**第一次报告永远不会被改口**。

关于状态范围，说准一点免得被当成更强的保证（以下是本机某次观察，不是契约）：计数是**进程内**的，而 server 进程是按会话起的——`pgrep` 会为一个 server 列出两个 PID，外层那个是 `uv run` 包装器不是第二个 server；子会话有自己的 session id 和自己的 MCP server 进程。所以 streak 既不跨会话、也不跨 server 重启，它是客户端整体行为的下界，要精确复盘看 JSONL。另外 key 里虽然带了会话与 agent，但它们在一个进程内是常量（`CLAUDE_CODE_AGENT` 还只是 agent **类型名**如 `claude`，不是实例 id），所以实际分流只按分类；把它们放进 key 是为了将来一个进程服务多个调用方时仍然正确。

### 路径展开与环境变量

`journal.file` 支持 `${VAR}` / `$VAR` 形式的环境变量展开（`$$` 是字面的 `$`），这项展开只对路径生效，不动回复文案——文案是给模型看的自然语言，里面出现 `$` 很正常。

随包默认用的是 `CLAUDE_PLUGIN_DATA`：Claude Code 给**这个插件**准备的数据目录（本机某次实测的值形如 `~/.claude/plugins/data/<插件>-<marketplace>/`），日志因此落在插件代码目录之外，不会跟着仓库走。它与 `CLAUDE_PLUGIN_ROOT`（插件代码目录，用来找 `config.toml`）是两个不同的变量，别混。两者都是 Claude Code 导给插件 MCP server 进程的（本机某次实测：Linux 下该进程的 `/proc/<pid>/environ` 里有这两项；这是观察不是契约）。

模式写坏（`${}`、少个右括号、路径里有裸 `$`）或引用了未设置的变量时，都是记一条 warning 并**退回默认相对路径 `data/auto-retry.jsonl`**（即落回 `config.toml` 所在目录，也就是插件**代码**目录内的 `data/`，那里已被 `.gitignore` 挡住），而且你写的文件名会一起被丢弃。这条退路与默认落点不再是同一个地方：默认在 `~/.claude/plugins/data/…`，退路在插件目录里，所以变量缺失时日志会安静地去另一处，只有 stderr 上那条 warning 说明这件事。不这么做的两个理由：展开成空串会把写入目标挪到 `/data/…` 这种插件外的地方；而放任 `substitute` 抛异常会让**每一次**调用都变成失败的工具调用，那正是这个 server 存在的意义的反面。相对路径按 `config.toml` 所在目录解析。

环境变量覆盖同名的文件项：

| 环境变量 | 作用 |
|---|---|
| `AUTO_RETRY_CONFIG` | `config.toml` 的位置。`.mcp.json` 里注入为 `${CLAUDE_PLUGIN_ROOT}/config.toml` |
| `AUTO_RETRY_LOG_FILE` | 压过 `journal.file`，同样支持 `${VAR}` 展开 |
| `AUTO_RETRY_REPLY` | 压过 `reply.default`（不影响 `by_category` 与 `loop.reply`） |

`AUTO_RETRY_CONFIG` 未设时，`config.toml` 从 `CLAUDE_PLUGIN_ROOT` 找（另两个变量与「去哪里找配置」无关）；连它也没有（即直接从本源码 checkout 里跑）才回退到仓库根目录。把本包当普通 wheel 装到 site-packages 再省掉这些变量，这条回退就不成立了——那种用法目前不在契约里。

## 日志

一次调用一行：

```json
{"ts":"2026-08-22T18:53:32.114000+08:00","category":"max_tokens","message":"upstream ended the turn before it was finished: stop_reason=max_tokens [request 01J…, attempt 1]","reply":"the previous response hit the output token limit, please continue from where it stopped","reply_source":"by_category","num_messages":864,"streak":1,"looping":false,"session":"adbcfc22-…","agent":"claude","pid":31415,"cwd":"/home/xp/src/ghc-api-proxy-py"}
```

`cwd` 是 server 从客户端继承来的工作目录，也就是撞上这次中断的那个项目。多个 server 进程共享同一个日志文件：写入在 `flock(LOCK_EX)` 下完成整个写循环，所以一条记录始终是完整的一行。

## 开发

```bash
uv sync                       # 建 .venv 并装依赖
uv run pytest                 # 跑测试
uv run ruff check .           # lint
uv run auto-retry             # 手动起 server（stdio，等 MCP 客户端接管）
```

改完代码不需要重装插件：本地 marketplace 的插件是就地加载的，`.mcp.json` 里的 `${CLAUDE_PLUGIN_ROOT}` 指向 `~/.claude/my/ghc-api-proxy-helper` 本身。改 `config.toml` 立即生效，改 Python 代码要重启 Claude Code（server 进程是常驻的）。
