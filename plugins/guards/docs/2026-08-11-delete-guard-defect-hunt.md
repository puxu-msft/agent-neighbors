# 把护栏当被测对象：删除护栏的九处缺陷与两道闸门的接缝

> 2026-08-11。本文蒸馏自一轮对删除护栏自身的探针实测。逐条缺陷的**权威记录**在 [`../scripts/delete-discipline-guard.mjs`](../scripts/delete-discipline-guard.mjs) 的头注释（A–J）与 [`../tests/delete-discipline-guard.test.mjs`](../tests/delete-discipline-guard.test.mjs) 的回归用例里；这里只记那些不属于任何一条缺陷、但下一个人需要知道的东西。

## 起因：一次「走完全套纪律仍然被拦」

用户要清理会话的 job tmp。我按护栏要求造了保全清单、写了理由、提供了三件套——**仍然被拦**。用户的判断是「这证明现在的删除守卫存在缺陷」。

查下来对的不止一处，而且最重的一条与那次拦截无关。

## 方法：问「它放行什么」，而不是「它拦住什么」

护栏的测试原本只有 8 个用例，全部形如「这个危险命令会被拦吗」。这类用例**永远查不出逃生门的洞**——因为洞的表现不是拦错，而是**放行时看起来一切正常**。

改成把护栏当被测对象、逐个形态问「这样写会不会被放行」，一轮探针查出 7 处（另两处是随后发现的）。其中最重的一条：

```js
function manifestCovers(manifest, hazard) {
  if (manifest.targets.includes('*')) return true;   // ← 万能钥匙
  ...
}
```

一个字符的 `"*"` 让**任意路径**的递归删除通过，且一份写过一次的清单可以长期复用。纪律退化成一次性口令，而使用中永远不会暴露——**它的表现就是「一切正常」**。

这条方法可以直接迁移：**任何带逃生门的机制，都要单独测逃生门本身**，用例的问题是「什么样的输入能让它开」，不是「它拦不拦得住坏命令」。

## 一个必须知道的事实：护栏不是唯一的闸门

排查中第二次尝试，护栏**放行了**（没有 hook 报错），拦下命令的是 Claude Code 的**权限层**——`rm` 不在 `settings.json` 的 allow 列表里，走默认询问后被拒。

两个机制互不知情：

- 护栏拿到了保全清单、目标列表与理由；
- 权限层只看到一条裸命令，**护栏收集的信息一个字都没传到做决定的那一层**。

所以「满足护栏」是必要条件，不是充分条件。排查删除被拦时，第一件事是分辨拦你的是哪一层——护栏返回 `PreToolUse:Bash hook error` 并附带诊断文本，权限层返回 `Permission to use Bash with command … has been denied`，两者的措辞完全不同。

## 跑的是源码副本，不是 `plugins/cache` 那份

`plugins/installed_plugins.json` 里 `installPath` 指向 `plugins/cache/my-marketplace/<plugin>/<version>/`，但 marketplace 是 `directory` 源（`installLocation: /home/xp/.claude/my`），**实际运行的是源码副本**——改 `scripts/` 下的文件即时生效，不需要重装。

这一点是实测确认的，不是从配置推的：改完护栏后触发一次真实拦截，看返回的信息里有没有新增的诊断行。`plugins/cache` 那份此时已经过时，且不被使用。

**推论**：改完护栏要验它是否生效，别读配置，触发一次真实拦截看信息。

## 两个都叫「job 目录」的东西，以及决定它们位置的两个环境变量

排查放行面时发现，「临时目录」这个概念在 Claude Code 里对应**两个完全不同的位置**，混淆它们会让放行面开在错误的地方：

| | **A** `~/.claude/jobs/<会话前缀 8 位>/` | **B** `$TMPDIR/claude-<uid>/<cwd slug>/<完整会话 id>/tasks/` |
|---|---|---|
| 结构 | `state.json` + `timeline.jsonl` + `tmp/` | 平铺的 `<taskId>.output` |
| 装什么 | 会话状态，以及 `tmp/` 里的**快照补丁、ledger 备份、探针产物** | 后台 Bash 的 stdout 快照 + 指向 subagent 转录的符号链接 |
| 位置由谁定 | `CLAUDE_JOB_DIR` | `CLAUDE_CODE_TMPDIR` |
| 会不会被系统清 | 不会（在 `~/.claude` 下） | 会（在临时目录下） |

两个变量都能在 `claude` 二进制里检索到。`CLAUDE_CODE_TMPDIR` 的用途有一句原文说明：

> Free up space or set `CLAUDE_CODE_TMPDIR` to a directory on a filesystem with room.

`CLAUDE_JOB_DIR` 则出现在 bg-exit 明细的写入路径里（`writeFileSync(join(process.env.CLAUDE_JOB_DIR, …))`），并列在一个 exec 环境透传白名单中，与 `CLAUDE_CONFIG_DIR`、`CLAUDE_BG_PTY_AUTH`、`OTEL_` 同列。

### 由此定下的放行面规则：名字不是生命周期声明

放行根取 `/tmp`、`/var/tmp`、`os.tmpdir()`（读 `TMPDIR`）与 `CLAUDE_CODE_TMPDIR`，**但任何解析后落在家目录之内的根一律不认**。

理由是具体的，不是「纵深防御」：**A 的 `tmp/` 子目录名字就叫 `tmp`，装的却是快照补丁与备份**——正是保全清单存在的理由。放行根既然由环境变量决定，就必然可能被指到这种地方。谓词只有一句：解析后落在 `$HOME` 内就不认。`/tmp`、`/var/tmp`、`/run/user/<uid>` 这些正常值都不受影响。

## 一条通用的教训：放行面变了，旧的拦截样本会空跑

给 `/tmp` 开放行面之后，测试套里原有的拦截样本**全部用的是 `/tmp/build-output`**。它们不会报错，只会**从此测不到任何东西**——正样本仍然「通过」，而通过的原因变成了「护栏根本不该管它」。

一并把拦截样本迁到 `/srv/*`，并在测试文件顶部写死这条约定：

```js
// 拦截样本一律用仓外的非临时路径。`/tmp` 及系统临时目录属于放行面（见 H 组），
// 拿它当拦截样本会让整组用例空跑。
const VICTIM = '/srv/build-output';
```

**改放行面时，必须回头检查旧用例的样本是否落进了新的放行面。** 这类失效没有任何机械信号——测试照绿。
