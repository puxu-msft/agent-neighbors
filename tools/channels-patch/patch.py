#!/usr/bin/env python3
"""channels-patch — 让新版 Claude Code 的 ``--channels`` 在 **无需 claude.ai
OAuth、不受 provider / allowlist 限制** 的情况下也能启用，对 ``plugin:`` 与
``server:`` 两种通道都生效。

本工具是 neighbors 项目内重写的版本，针对 **单 bundle 结构的新版 Claude Code
(实测 2.1.175)**，不再依赖旧补丁“二进制内含两份 JS 副本”的假设。
完整说明见同目录 ``README.md``。

────────────────────────────────────────────────────────────────────────
门禁结构（逆向自 2.1.175 实机二进制），分两段
────────────────────────────────────────────────────────────────────────

1) 决策函数 ``x7$(serverName, capabilities, pluginSource)`` 内的逐层 skip::

       capability  : !caps?.experimental?.["claude/channel"]   (协议层，保留)
       provider    : n6() !== "firstParty"   ← 新增，挡住第三方 / API key 用户
       disabled    : !oYH()                  ← 功能开关 tengu_harbor
       policy      : b7$(policySettings)     ← org policy
       session     : server 不在 --channels 列表
       marketplace : 插件来源不符
       allowlist   : 不在 approved 列表（plugin 与 server 各一处）

   旧版的 OAuth ``accessToken`` 门禁在新版已不存在，由 provider 检查取代。

2) 决策函数 **之前** 的能力剥离::

       if (i6["claude/channel"] && (!oYH() || !b$q(u8.config.pluginSource)))
           delete i6["claude/channel"];

   ``oYH()`` (功能开关) 为 false，**或** ``b$q(pluginSource)`` 为 false 时，
   server 声明的 ``claude/channel`` 能力会被直接删掉 → 决策函数随即判
   ``kind:"capability"`` 跳过。对 ``server:`` 型(非插件)通道 pluginSource 为空
   → ``b$q`` 恒 false → 无论功能开关如何都被删。**所以功能开关补丁必须，且单靠
   决策改写救不了 server: 通道。**

────────────────────────────────────────────────────────────────────────
补丁集
────────────────────────────────────────────────────────────────────────

主策略 = **决策函数整体改写**：保留最前面的 capability 检查，把函数体后半段
直接塌缩成 ``return{action:"register"}``，再用空格填充回原长度（等长替换，
不改变二进制大小）。一次结构性改写即可绕过 provider / disabled / policy /
session / marketplace / allowlist，且对未来在同函数内新增的门禁天然免疫。

配套补丁（按需就地等长替换）：

* feature flag   ``tengu_harbor",!1`` → ``!0``               （必须：防能力被提前剥离）
* permissions    ``tengu_harbor_permissions",!1`` → ``!0``    （尽力）
* bun fallback   ``// @bun @bytecode`` → ``// @bun @source__``（必须：强制运行
  时执行被改过的 JS 源码副本，而不是预编译字节码——否则源码层改动会被忽略）
* cap-strip      能力剥离条件 ``(!oYH()||!b$q(pluginSource))`` 的 ``||`` → ``&&``
  （尽力，新版才有）：功能开关补丁已让 ``oYH()`` 为 true，故 ``(false && …)``
  恒假 → 能力永不被剥离。**这是支持 server: 通道的关键**；插件路径行为不变
  （插件时 ``b$q`` 为 true，原本就不删），``b$q`` 全二进制仅此一处调用，无外溢。

打全后单个新版二进制共 9 个 edit block。所有改动都是“原地等长替换”，配合
``.bak`` 备份 + 原子写 + 可 revert。各通道类型的效果：

       通道类型     仅决策改写        决策改写 + cap-strip(本工具)
       plugin:      register          register
       server:      仍 skip:capability  register

────────────────────────────────────────────────────────────────────────
用法
────────────────────────────────────────────────────────────────────────

    python3 patch.py                 # 自动检测后交互选择要打补丁的二进制
    python3 patch.py --all           # 自动检测并对全部打补丁（跳过选择，旧行为）
    python3 patch.py --check         # 只分析、不改文件（同样可交互选择）
    python3 patch.py --binary <path> # 对指定二进制操作（不弹选择）
    python3 patch.py revert          # 从 .bak 还原（自动检测后交互选择）
    python3 patch.py --profile       # 只读扫描计时：量化每台探测耗时（不改文件）

检测到多个二进制时会先做**只读探测**（自报版本 / 补丁状态 / 体积 / 是否有
``.bak``，逐个打印），再列出来让你挑（编号多选：``1,3`` / ``1-2`` / 回车=全部
/ ``q``=取消）；只检测到一个、显式 ``--binary``、加 ``--all``、或非交互终端
（管道 / CI）时不弹菜单，直接处理。版本按二进制内嵌字面量抽取（不执行二进制），
故即便安装器原地覆盖导致**文件名与自报版本不符**，显示的也是真实版本。

探测走 ``mmap`` 只读映射 + 字节锚点**从尾部** ``rfind`` 开窗判级（``quick_status``）：
决策码与版本字面量都在 SEA 二进制尾部(实测 ~96–99% 处)，从尾扫只触及最后约几个
百分点，**不整读 240MB、不全量解码**，比早期「整读 + ``classify_binary``」快约两个
数量级（实测 ~690ms → ~6ms / 台）。扫描偏慢时用 ``--profile`` 逐台量化耗时。

（注：探测改 ``rfind`` 后单台仅 ~6ms，多台总耗时已是几十毫秒级，**故意不引入
多进程并行**——实测进程池启动开销(fork ~44ms / spawn ~830ms)反而**超过**全部扫描
工作量，净负收益；线程并行则因 GIL 对纯 Python 扫描无效。）

打补丁后（注意：通道注册只在真实 TTY 触发，-p 打印模式不触发）::

    claude --channels plugin:telegram@claude-plugins-official   # 插件通道
    claude --channels server:channel                            # 手动配置的 MCP server

免责声明：仅供学习与本项目自用研究，请勿用于你不拥有或未获授权分析的软件。
"""

from __future__ import annotations

import argparse
import mmap
import os
import platform
import shutil
import stat
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

# ── 常量（锚点一律用稳定字符串，绝不依赖混淆后的变量名） ────────────────────

MIN_BINARY_SIZE = 10_000_000  # SEA 二进制下限，过滤 shell wrapper
DECISION_WINDOW = 8_000  # 在 feature-message 附近多大范围内找决策函数体
MAX_BLOCK_LOOKBACK = 2_500  # 从 capability 标记往前找包围块的最大回溯
MIN_PATCH_SITES = 1  # 单 bundle = 1，旧双 bundle = 2；按实际找到的数量全部打

CAPABILITY_MARKER = "claude/channel"
FEATURE_MESSAGE = "channels feature is not currently available"
REGISTER_RETURN = 'return{action:"register"}'
REGISTER_RETURN_BYTES = REGISTER_RETURN.encode("latin-1")  # 字节锚点：快速判级开窗用
SKIP_RETURN = 'return{action:"skip"'

FEATURE_FLAG_PREFIX = b'tengu_harbor",!'
PERMISSIONS_FLAG_PREFIX = b'tengu_harbor_permissions",!'

BYTE_TRUE = 0x31  # '1' → 旧写法 !1（取反得 false，开关默认关）
BYTE_FALSE = 0x30  # '0' → 改为 !0（取反得 true，开关默认开）

BUN_TAG_PREFIX = b"// @bun "
BUN_BYTECODE_MARKER = b"@bytecode"
BUN_SOURCE_FALLBACK_MARKER = b"@source__"

# 能力剥离行（新版才有，2.1.175 实测；2.1.83 等旧版无此行）：
#   if(i6["claude/channel"]&&(!oYH()||!b$q(u8.config.pluginSource)))delete i6["claude/channel"]
# 对 server: 型（非插件）通道，pluginSource 为空 → b$q 恒 false → !b$q 恒 true →
# 能力在决策函数之前就被删掉。把这里的 `||` 改成 `&&`：功能开关补丁已让 oYH() 为 true
# → !oYH() 为 false → (false && !b$q(...)) 恒 false → 能力永不被剥离（server + plugin 均可）。
# 插件路径行为不变（插件时 b$q 为 true，原本就不删）。
CAP_STRIP_ANCHOR = b'["claude/channel"]&&('
CAP_STRIP_TAIL = b")))delete"
CAP_STRIP_WINDOW = 80
PIPE_PAIR = b"||"
AMP_PAIR = b"&&"

DOWNSTREAM_GATES = ('kind:"auth"', 'kind:"allowlist"', 'kind:"provider"')

# 自报版本锚点（只读探测用）：二进制内嵌的文档 URL 紧跟自报版本常量，形如
#   ...code.claude.com/docs/en/overview",VERSION:"2.1.175"
# 实测 2.1.83 / 2.1.175 均稳定（且文件名可能与自报版本不符——按字节取的才是真版本）。
VERSION_ANCHOR = b'overview",VERSION:"'
VERSION_MAX_LEN = 24  # 版本字符串够长就行，避免误吞后续内容
VERSION_CHARS = set("0123456789.")

IS_WINDOWS = os.name == "nt"


# ── 通用字节 / 文本工具 ────────────────────────────────────────────────────


def find_all(data: bytes, pattern: bytes) -> list[int]:
    """返回 data 中 pattern 的所有起始偏移。"""
    results: list[int] = []
    start = 0
    while (idx := data.find(pattern, start)) != -1:
        results.append(idx)
        start = idx + 1
    return results


def find_matching_brace(text: str, open_idx: int) -> int | None:
    """从 open_idx 处的 ``{`` 出发做花括号配对，跳过字符串 / 模板串 / 注释。

    返回匹配 ``}`` 的索引；找不到返回 None。
    """
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "{":
        return None

    depth = 0
    mode = "normal"
    i = open_idx
    while i < len(text):
        ch = text[i]
        nxt = text[i + 1] if i + 1 < len(text) else ""

        if mode == "normal":
            if ch == "/" and nxt == "/":
                mode = "line_comment"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                mode = "block_comment"
                i += 2
                continue
            if ch == "'":
                mode = "single"
            elif ch == '"':
                mode = "double"
            elif ch == "`":
                mode = "template"
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return i
        elif mode == "single":
            if ch == "\\":
                i += 2
                continue
            if ch == "'":
                mode = "normal"
        elif mode == "double":
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                mode = "normal"
        elif mode == "template":
            if ch == "\\":
                i += 2
                continue
            if ch == "`":
                mode = "normal"
        elif mode == "line_comment":
            if ch == "\n":
                mode = "normal"
        elif mode == "block_comment":
            if ch == "*" and nxt == "/":
                mode = "normal"
                i += 2
                continue

        i += 1
    return None


# ── 单字节锚点定位 ─────────────────────────────────────────────────────────


def _locate_flag_sites(data: bytes, prefix: bytes) -> list[int]:
    sites = []
    for off in find_all(data, prefix):
        site = off + len(prefix)
        if site < len(data) and data[site] in (BYTE_TRUE, BYTE_FALSE):
            sites.append(site)
    return sites


def locate_feature_flag_sites(data: bytes) -> list[int]:
    """定位 ``tengu_harbor`` 功能开关默认值字节。"""
    return _locate_flag_sites(data, FEATURE_FLAG_PREFIX)


def locate_permissions_flag_sites(data: bytes) -> list[int]:
    """定位 ``tengu_harbor_permissions`` 功能开关默认值字节。"""
    return _locate_flag_sites(data, PERMISSIONS_FLAG_PREFIX)


def locate_bun_bytecode_sites(data: bytes) -> list[int]:
    """定位 ``// @bun @bytecode``（或已改过的 ``@source__``）标记位置。"""
    sites = []
    span = len(BUN_BYTECODE_MARKER)
    for off in find_all(data, BUN_TAG_PREFIX):
        site = off + len(BUN_TAG_PREFIX)
        tag = data[site : site + span]
        if tag in (BUN_BYTECODE_MARKER, BUN_SOURCE_FALLBACK_MARKER):
            sites.append(site)
    return sites


def locate_capability_strip_sites(data: bytes) -> list[int]:
    """定位能力剥离条件里的 ``||``（改成 ``&&`` 即可让 server: 通道的能力不被剥离）。

    锚点行（新版才有）::

        if(i6["claude/channel"]&&(!oYH()||!b$q(...pluginSource)))delete i6["claude/channel"]

    返回指向那个 ``||``（或已改过的 ``&&``）的偏移列表。旧版无此行 → 返回空。
    """
    sites = []
    alen = len(CAP_STRIP_ANCHOR)
    for off in find_all(data, CAP_STRIP_ANCHOR):
        start = off + alen
        window = data[start : start + CAP_STRIP_WINDOW]
        if CAP_STRIP_TAIL not in window:
            continue
        # 锚点后形如 `!oYH()||!b$q(` —— 找第一个后接 `!` 的 `||`/`&&`
        for j in range(len(window) - 2):
            pair = window[j : j + 2]
            if pair in (PIPE_PAIR, AMP_PAIR) and window[j + 2 : j + 3] == b"!":
                sites.append(start + j)
                break
    return sites


# ── 决策函数定位与改写 ─────────────────────────────────────────────────────


def find_smallest_enclosing_block(
    text: str, marker_pos: int, capability_pos: int, register_pos: int
) -> tuple[int, int] | None:
    """找到同时包住 marker / capability / register 的 **最小** ``{...}`` 块。"""
    start = max(0, capability_pos - MAX_BLOCK_LOOKBACK)
    best: tuple[int, int] | None = None
    for open_idx in range(capability_pos, start - 1, -1):
        if text[open_idx] != "{":
            continue
        close_idx = find_matching_brace(text, open_idx)
        if close_idx is None:
            continue
        if (
            open_idx < capability_pos < close_idx
            and open_idx < marker_pos < close_idx
            and open_idx < register_pos < close_idx
        ):
            if best is None or (close_idx - open_idx) < (best[1] - best[0]):
                best = (open_idx, close_idx)
    return best


def find_capability_check_end(
    text: str, body_start: int, body_end: int, capability_pos: int
) -> int | None:
    """返回 capability 检查块（含其 skip-return 与尾随分号/空白）的结束位置。

    这是改写时需要 **保留** 的前缀边界。
    """
    if_pos = text.rfind("if(", body_start, capability_pos)
    if if_pos == -1:
        return None

    skip_pos = text.find(SKIP_RETURN, if_pos, body_end)
    if skip_pos == -1:
        return None
    if CAPABILITY_MARKER not in text[if_pos:skip_pos]:
        return None

    object_open = text.find("{", skip_pos, body_end)
    if object_open == -1:
        return None
    object_close = find_matching_brace(text, object_open)
    if object_close is None or object_close >= body_end:
        return None

    end = object_close + 1
    while end < body_end and text[end] in " ;\r\n\t":
        end += 1
    return end


def locate_decision_bodies(data: bytes) -> list[tuple[int, int, int]]:
    """定位所有可塌缩的决策函数体。

    返回 ``[(body_start, body_end, capability_end)]``（按出现顺序、去重）。
    """
    text = data.decode("latin-1")
    out: list[tuple[int, int, int]] = []
    seen: set[tuple[int, int]] = set()

    start = 0
    while True:
        marker_pos = text.find(FEATURE_MESSAGE, start)
        if marker_pos == -1:
            break
        start = marker_pos + 1

        window_start = max(0, marker_pos - DECISION_WINDOW)
        window_end = min(len(text), marker_pos + DECISION_WINDOW)

        capability_pos = text.rfind(CAPABILITY_MARKER, window_start, marker_pos)
        if capability_pos == -1:
            continue

        register_pos = text.find(REGISTER_RETURN, marker_pos, window_end)
        if register_pos == -1:
            continue

        bounds = find_smallest_enclosing_block(text, marker_pos, capability_pos, register_pos)
        if bounds is None or bounds in seen:
            continue
        body_start, body_end = bounds

        capability_end = find_capability_check_end(text, body_start, body_end, capability_pos)
        if capability_end is None or capability_end >= register_pos:
            continue

        body = text[body_start + 1 : body_end]
        if (
            CAPABILITY_MARKER not in body
            or FEATURE_MESSAGE not in body
            or REGISTER_RETURN not in body
        ):
            continue

        seen.add(bounds)
        out.append((body_start, body_end, capability_end))
    return out


def locate_patched_decision_bodies(data: bytes) -> list[tuple[int, int]]:
    """定位 **已被塌缩** 的决策函数体：仍含 capability + register，但不再含
    下游的 feature-message / auth / allowlist / provider 文案。

    用于幂等检测与改后验证。
    """
    text = data.decode("latin-1")
    out: list[tuple[int, int]] = []
    seen: set[tuple[int, int]] = set()

    start = 0
    while True:
        capability_pos = text.find(CAPABILITY_MARKER, start)
        if capability_pos == -1:
            break
        start = capability_pos + 1

        window_end = min(len(text), capability_pos + DECISION_WINDOW)
        register_pos = text.find(REGISTER_RETURN, capability_pos, window_end)
        if register_pos == -1:
            continue

        bounds = find_smallest_enclosing_block(text, capability_pos, capability_pos, register_pos)
        if bounds is None or bounds in seen:
            continue
        body_start, body_end = bounds

        body = text[body_start + 1 : body_end]
        if CAPABILITY_MARKER not in body or REGISTER_RETURN not in body:
            continue
        if SKIP_RETURN not in body:
            continue
        if FEATURE_MESSAGE in body or any(g in body for g in DOWNSTREAM_GATES):
            continue

        seen.add(bounds)
        out.append(bounds)
    return out


def apply_decision_rewrite(data: bytearray) -> int:
    """执行决策函数塌缩。就地修改 data，返回改写的函数体数量。

    任何一处改写后验证不通过都会抛出 ``ValueError``（调用方写盘前据此终止）。
    """
    bodies = locate_decision_bodies(bytes(data))
    if not bodies:
        return 0

    text = data.decode("latin-1")
    edits: list[tuple[int, int, str]] = []
    for body_start, body_end, capability_end in bodies:
        preserved = text[body_start + 1 : capability_end]
        replacement = preserved + REGISTER_RETURN
        original_len = body_end - body_start - 1
        if len(replacement) > original_len:
            raise ValueError("decision rewrite would grow the body; refusing to patch")
        replacement = replacement.ljust(original_len, " ")
        edits.append((body_start + 1, body_end, replacement))

    # 从后往前写，避免位移影响前面的偏移。
    for start, end, replacement in reversed(edits):
        data[start:end] = replacement.encode("latin-1")

    verify = data.decode("latin-1")
    for body_start, body_end, _cap in bodies:
        body = verify[body_start + 1 : body_end]
        if (
            CAPABILITY_MARKER not in body
            or REGISTER_RETURN not in body
            or FEATURE_MESSAGE in body
            or any(g in body for g in DOWNSTREAM_GATES)
        ):
            raise ValueError("decision rewrite failed post-verification; refusing to patch")
    return len(bodies)


# ── 单字节 / 标记补丁 ──────────────────────────────────────────────────────


def _apply_byte_sites(
    data: bytearray,
    sites: list[int],
    expected: int,
    replacement: int,
    desc: str,
    essential: bool,
    log,
) -> int:
    """把一组单字节位点从 expected 改为 replacement；已是目标值则跳过。

    若 essential 且找不到任何位点 → 抛 ValueError；否则打印 SKIP 并返回 0。
    """
    if len(sites) < MIN_PATCH_SITES:
        if essential:
            raise ValueError(f"FAIL [{desc}]: 未找到锚点")
        log(f"  SKIP {desc} (该版本不存在)")
        return 0
    edits = 0
    for site in sites:
        actual = data[site]
        if actual == replacement:
            log(f"  OK {desc} @{site} (已是目标值)")
            continue
        if actual != expected:
            raise ValueError(
                f"FAIL [{desc}] @{site}: 期望 0x{expected:02x}，实际 0x{actual:02x}"
            )
        data[site] = replacement
        edits += 1
        log(f"  OK {desc} @{site}")
    return edits


def apply_bun_fallback(data: bytearray, log) -> int:
    """把 ``// @bun @bytecode`` 改为 ``// @bun @source__``，强制运行时走源码副本。"""
    sites = locate_bun_bytecode_sites(data)
    span = len(BUN_BYTECODE_MARKER)
    edits = 0
    for site in sites:
        cur = bytes(data[site : site + span])
        if cur == BUN_SOURCE_FALLBACK_MARKER:
            log(f"  OK bun bytecode fallback @{site} (已是目标值)")
            continue
        if cur != BUN_BYTECODE_MARKER:
            continue
        data[site : site + span] = BUN_SOURCE_FALLBACK_MARKER
        edits += 1
        log(f"  OK bun bytecode fallback @{site}")
    return edits


def apply_capability_strip_patch(data: bytearray, log) -> int:
    """把能力剥离条件的 ``||`` 改成 ``&&``，让 server: 型通道的能力不被剥离。"""
    sites = locate_capability_strip_sites(data)
    edits = 0
    for site in sites:
        cur = bytes(data[site : site + 2])
        if cur == AMP_PAIR:
            log(f"  OK capability-strip neutralize @{site} (已是目标值)")
            continue
        if cur != PIPE_PAIR:
            continue
        data[site : site + 2] = AMP_PAIR
        edits += 1
        log(f"  OK capability-strip neutralize @{site}")
    return edits


def apply_support_patches(data: bytearray, log) -> int:
    """配套补丁：bun fallback + 功能开关(必须) + 权限开关(尽力) + 能力剥离(尽力)。"""
    edits = 0
    edits += apply_bun_fallback(data, log)
    edits += _apply_byte_sites(
        data, locate_feature_flag_sites(data), BYTE_TRUE, BYTE_FALSE,
        "tengu_harbor default", essential=True, log=log,
    )
    edits += _apply_byte_sites(
        data, locate_permissions_flag_sites(data), BYTE_TRUE, BYTE_FALSE,
        "tengu_harbor_permissions default", essential=False, log=log,
    )
    edits += apply_capability_strip_patch(data, log)
    return edits


def apply_patch(data: bytearray, log=lambda _m: None) -> int:
    """应用完整补丁（决策改写 + 配套）。就地修改 data，返回总改动块数。

    若决策函数无法定位（且尚未补过）→ 抛 ValueError。
    """
    already = len(locate_patched_decision_bodies(data))
    rewritten = apply_decision_rewrite(data)
    if rewritten == 0 and already == 0:
        raise ValueError("FAIL [decision]: 无法定位 channel 决策函数（版本结构可能又变了）")
    return rewritten + apply_support_patches(data, log)


# ── 状态分类 ───────────────────────────────────────────────────────────────


def _classify_sites(data: bytes, sites: list[int], expected: int, replacement: int) -> str:
    if not sites:
        return "absent"
    values = [data[s] for s in sites]
    if all(v == replacement for v in values):
        return "patched"
    if all(v == expected for v in values):
        return "clean"
    return "mixed"


def _classify_bun(data: bytes) -> tuple[str, str | None]:
    sites = locate_bun_bytecode_sites(data)
    if not sites:
        return "absent", None
    span = len(BUN_BYTECODE_MARKER)
    values = [bytes(data[s : s + span]) for s in sites]
    if all(v == BUN_SOURCE_FALLBACK_MARKER for v in values):
        return "patched", f"bun bytecode fallback: patched ({len(sites)})"
    if all(v == BUN_BYTECODE_MARKER for v in values):
        return "clean", f"bun bytecode fallback: clean ({len(sites)})"
    return "mixed", f"bun bytecode fallback: mixed ({len(sites)})"


def _classify_capability_strip(data: bytes) -> tuple[str, str | None]:
    sites = locate_capability_strip_sites(data)
    if not sites:
        return "absent", None
    values = [bytes(data[s : s + 2]) for s in sites]
    if all(v == AMP_PAIR for v in values):
        return "patched", f"capability-strip neutralize: patched ({len(sites)})"
    if all(v == PIPE_PAIR for v in values):
        return "clean", f"capability-strip neutralize: clean ({len(sites)})"
    return "mixed", f"capability-strip neutralize: mixed ({len(sites)})"


def extract_version(data: bytes | mmap.mmap) -> str | None:
    """从二进制字节里**只读**抽取自报版本（如 ``2.1.175``）；取不到返回 None。

    ``data`` 可为 ``bytes`` 或 ``mmap`` 视图（二者都支持 ``rfind`` 与切片）。
    锚定内嵌文档 URL 后紧跟的 ``VERSION:"<ver>"`` 字面量。

    用 ``rfind`` **从文件尾部往前扫**：SEA 二进制的 JS bundle 位于尾部(实测版本
    锚点稳定在 ~99% 处)，故从尾扫只触及最后约 1% 字节，比从头 ``find`` 整扫
    240MB 快约一个数量级。该锚点在 bundle 里重复出现且**值全相同**（都是 CLI
    自报版本），故取末处与取首处等价。文件名可能与自报版本不符（安装器原地覆盖
    不改名），此处取的是二进制**真实**自报的版本。
    """
    idx = data.rfind(VERSION_ANCHOR)
    if idx == -1:
        return None
    start = idx + len(VERSION_ANCHOR)
    end = data.find(b'"', start, start + VERSION_MAX_LEN)
    if end == -1:
        return None
    ver = data[start:end].decode("latin-1")  # latin-1 是全集编码，任何字节都可解，不会抛
    # 形如 2.1.175：首尾都是数字、其余只允许数字与点（排除空 / "2.1." / "..." 等残缺值）。
    if not ver or not (ver[0].isdigit() and ver[-1].isdigit()):
        return None
    if any(ch not in VERSION_CHARS for ch in ver):
        return None
    return ver


def classify_binary(data: bytes) -> tuple[str, list[str]]:
    """判断二进制状态：clean / patched / mixed / unsupported。"""
    details: list[str] = []
    states: list[str] = []

    patched_bodies = locate_patched_decision_bodies(data)
    candidate_bodies = locate_decision_bodies(data)

    if patched_bodies:
        details.append(f"已塌缩的决策函数体: {len(patched_bodies)}")
        states.append("patched")
    elif candidate_bodies:
        details.append(f"可塌缩的决策函数候选: {len(candidate_bodies)}")
        states.append("clean")
    else:
        details.append("未找到 channel 决策函数（不支持的版本结构）")
        return "unsupported", details

    checks = [
        ("feature flag", locate_feature_flag_sites(data), BYTE_TRUE, BYTE_FALSE, True),
        ("permissions flag", locate_permissions_flag_sites(data), BYTE_TRUE, BYTE_FALSE, False),
    ]
    for desc, sites, expected, replacement, essential in checks:
        state = _classify_sites(data, sites, expected, replacement)
        if state == "absent":
            details.append(f"{desc}: {'缺失(必须)' if essential else '不存在(可选)'}")
            if essential:
                states.append("mixed")
            continue
        details.append(f"{desc}: {state} ({len(sites)})")
        states.append(state)

    bun_state, bun_detail = _classify_bun(data)
    if bun_detail:
        details.append(bun_detail)
        states.append(bun_state)

    strip_state, strip_detail = _classify_capability_strip(data)
    if strip_detail:
        details.append(strip_detail)
        states.append(strip_state)

    if states and all(s == "patched" for s in states):
        return "patched", details
    if states and all(s == "clean" for s in states):
        return "clean", details
    return "mixed", details


def quick_status(view: bytes | mmap.mmap) -> str:
    """只读**快速**判级（``clean`` / ``patched`` / ``unsupported``），供选择菜单用。

    ``view`` 可为 ``bytes`` 或 ``mmap`` 视图。与 ``classify_binary`` 不同，这里
    **不全量解码 240MB**：用字节锚点定位决策区（register 返回值），仅在其
    ``±DECISION_WINDOW`` 开一个小窗解码，再跑既有的精确判定器。实测比
    ``classify_binary`` 快约一个数量级，且 clean/patched/unsupported 判定与之一致。

    用 ``rfind`` **从尾部往前**找 register：决策函数在 bundle 里、bundle 在 SEA
    二进制尾部(实测 register 稳定在 ~96% 处)，从尾扫只触及最后约 4% 字节。并
    **逐处回退**（找到的若是别处无关 register、窗内无决策体，就继续往更靠前找）
    以与 ``classify_binary``（扫全部站点）同等鲁棒；实测 register 仅一处，正常只跑一轮。

    不细分 ``mixed``（部分字节补丁这种边角情形）：以决策函数体状态为准，
    需要逐项细节时用 ``--check``（走完整 ``classify_binary``）。
    """
    end = len(view)
    while True:
        reg = view.rfind(REGISTER_RETURN_BYTES, 0, end)
        if reg == -1:
            return "unsupported"
        lo = max(0, reg - DECISION_WINDOW)
        hi = min(len(view), reg + DECISION_WINDOW)
        window = bytes(view[lo:hi])
        if locate_patched_decision_bodies(window):
            return "patched"
        if locate_decision_bodies(window):
            return "clean"
        end = reg  # 这处是无关 register，继续往更靠前找


# ── 二进制检测 ─────────────────────────────────────────────────────────────


def is_claude_binary(path: Path) -> bool:
    """对疑似 Claude Code SEA 二进制返回 True（排除 shell wrapper）。"""
    try:
        if not path.is_file() or path.stat().st_size < MIN_BINARY_SIZE:
            return False
        suffix = path.suffix.lower()
        # 接受无扩展名、.exe、或形如 2.1.175 的点号版本文件名。
        return suffix in {"", ".exe"} or suffix.lstrip(".").isdigit()
    except OSError:
        return False


def _add_candidate(found: list[Path], seen: set[Path], candidate: Path) -> None:
    try:
        resolved = candidate.expanduser().resolve(strict=True)
    except OSError:
        return
    if not is_claude_binary(resolved) or resolved in seen:
        return
    seen.add(resolved)
    found.append(resolved)


def iter_editor_extension_candidates(home: Path) -> list[Path]:
    """编辑器扩展内置的 native-binary（VSCode / Cursor / Windsurf / VSCodium 等）。

    路径形如::

        <home>/.vscode-server/extensions/anthropic.claude-code-<ver>-<plat>/
            resources/native-binary/claude[.exe]
    """
    ext_roots = [
        ".vscode/extensions",
        ".vscode-server/extensions",
        ".vscode-insiders/extensions",
        ".vscode-server-insiders/extensions",
        ".vscodium/extensions",
        ".vscodium-server/extensions",
        ".cursor/extensions",
        ".cursor-server/extensions",
        ".windsurf/extensions",
        ".windsurf-server/extensions",
    ]
    bin_names = ("claude.exe", "claude") if IS_WINDOWS else ("claude",)
    candidates: list[Path] = []
    for rel in ext_roots:
        root = home.joinpath(*rel.split("/"))
        if not root.is_dir():
            continue
        for entry in sorted(root.iterdir()):
            if not entry.is_dir() or not entry.name.startswith("anthropic.claude-code-"):
                continue
            native_dir = entry / "resources" / "native-binary"
            for name in bin_names:
                candidates.append(native_dir / name)
    return candidates


def iter_path_candidates() -> list[Path]:
    names = ("claude.exe", "claude") if IS_WINDOWS else ("claude",)
    candidates: list[Path] = []
    seen_dirs: set[str] = set()
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry:
            continue
        directory = Path(entry.strip('"')).expanduser()
        norm = str(directory).lower() if IS_WINDOWS else str(directory)
        if norm in seen_dirs:
            continue
        seen_dirs.add(norm)
        for name in names:
            candidates.append(directory / name)
    return candidates


def iter_homebrew_candidates() -> list[Path]:
    candidates: list[Path] = []
    for prefix in (Path("/opt/homebrew"), Path("/usr/local"), Path("/home/linuxbrew/.linuxbrew")):
        candidates.append(prefix / "bin/claude")
        caskroom = prefix / "Caskroom/claude-code"
        if caskroom.is_dir():
            for version_dir in sorted(caskroom.iterdir()):
                candidates.append(version_dir / "claude")
    return candidates


def iter_winget_candidates() -> list[Path]:
    if not IS_WINDOWS:
        return []
    candidates: list[Path] = []
    local_appdata = os.environ.get("LOCALAPPDATA")
    if local_appdata:
        base = Path(local_appdata)
        candidates.append(base / "Microsoft/WindowsApps/claude.exe")
        packages = base / "Microsoft/WinGet/Packages"
        if packages.is_dir():
            for pkg in sorted(packages.glob("Anthropic.ClaudeCode_*")):
                candidates.extend(sorted(pkg.rglob("claude.exe")))
        candidates.append(base / "Programs/Anthropic/Claude Code/claude.exe")
        candidates.append(base / "Programs/Claude Code/claude.exe")
    program_files = os.environ.get("ProgramFiles")
    if program_files:
        candidates.append(Path(program_files) / "Anthropic/Claude Code/claude.exe")
        candidates.append(Path(program_files) / "Claude Code/claude.exe")
    return candidates


def detect_binaries(home: Path | None = None) -> list[Path]:
    """自动检测官方安装方式 + 编辑器扩展内置的 Claude Code 二进制。"""
    home = home or Path.home()
    found: list[Path] = []
    seen: set[Path] = set()

    _add_candidate(found, seen, home / ".local/bin/claude.exe")
    _add_candidate(found, seen, home / ".local/bin/claude")

    versions_dir = home / ".local/share/claude/versions"
    if versions_dir.is_dir():
        for entry in sorted(versions_dir.iterdir()):
            if entry.is_file():
                _add_candidate(found, seen, entry)
            elif entry.is_dir():
                _add_candidate(found, seen, entry / "claude.exe")
                _add_candidate(found, seen, entry / "claude")

    for c in iter_editor_extension_candidates(home):
        _add_candidate(found, seen, c)
    for c in iter_path_candidates():
        _add_candidate(found, seen, c)
    for c in iter_homebrew_candidates():
        _add_candidate(found, seen, c)
    for c in iter_winget_candidates():
        _add_candidate(found, seen, c)

    return found


# ── 备份 / 还原 / 写盘 / 签名 ──────────────────────────────────────────────


def backup_path(binary: Path) -> Path:
    """``foo`` / ``foo.exe`` → ``foo.bak``；``2.1.175`` → ``2.1.175.bak``。"""
    if binary.suffix.lower() == ".exe":
        return binary.with_suffix(".bak")
    if binary.suffix == "":
        return binary.with_suffix(".bak")
    # 点号版本文件名（如 2.1.175）：直接追加 .bak，避免误把 .175 当扩展名替换。
    return binary.with_name(binary.name + ".bak")


def read_source_bytes(binary: Path) -> tuple[bytes, Path, bool]:
    """优先从 .bak（干净副本）读取；没有则从二进制本身读。"""
    bak = backup_path(binary)
    if bak.exists():
        return bak.read_bytes(), bak, True
    return binary.read_bytes(), bak, False


def atomic_write(binary: Path, data: bytes) -> None:
    tmp = binary.with_name(binary.name + ".patched")
    tmp.write_bytes(data)
    try:
        os.chmod(tmp, os.stat(binary).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    except OSError:
        pass
    try:
        os.replace(tmp, binary)
    except PermissionError:
        raise ValueError(
            f"无法替换 {binary}（可能正在运行）。请关闭 Claude Code 后重试。"
            f"补丁文件已就绪：{tmp}"
        )


def maybe_resign_macos(binary: Path, log) -> None:
    if platform.system() != "Darwin":
        return
    codesign = shutil.which("codesign")
    manual = f"  codesign --remove-signature {binary}\n  codesign -s - {binary}"
    if not codesign:
        raise ValueError(f"补丁已写入，但需要重签名且找不到 codesign。请手动执行：\n{manual}")
    remove = subprocess.run([codesign, "--remove-signature", str(binary)], capture_output=True, text=True)
    if remove.returncode != 0:
        raise ValueError(
            f"补丁已写入，但移除旧签名失败：{(remove.stderr or remove.stdout).strip()}\n手动执行：\n{manual}"
        )
    sign = subprocess.run([codesign, "-s", "-", str(binary)], capture_output=True, text=True)
    if sign.returncode != 0:
        raise ValueError(
            f"补丁已写入，但 ad-hoc 重签名失败：{(sign.stderr or sign.stdout).strip()}\n手动执行：\n{manual}"
        )
    log("  OK macOS ad-hoc codesign")


# ── 命令实现 ───────────────────────────────────────────────────────────────


def run_check(binary: Path) -> None:
    if not binary.exists():
        print(f"Binary not found: {binary}")
        return
    data = binary.read_bytes()
    status, details = classify_binary(data)
    version = extract_version(data)
    bak = backup_path(binary)
    print(f"Status   : {status}")
    print(f"Version  : {version or '?'}")
    if bak.exists():
        print(f"Backup   : {bak}")
    for line in details:
        print(f"  - {line}")


def run_patch(binary: Path) -> None:
    if not binary.exists():
        print(f"Binary not found: {binary}")
        return

    current = binary.read_bytes()
    current_status, _ = classify_binary(current)

    # 已打补丁但没有干净 .bak：拒绝操作。否则会把已补过的二进制复制成 .bak，
    # 毒化还原源（revert 会还原出一个被补过的版本）。
    if current_status == "patched" and not backup_path(binary).exists():
        print(f"Already patched -> {binary}")
        print("没有干净的 .bak，未做任何改动（避免把已补过的二进制当成备份源）。")
        return

    source, bak, from_backup = read_source_bytes(binary)
    if not from_backup:
        shutil.copy2(binary, bak)
        source = bak.read_bytes()
        print(f"Backup  -> {bak}")
    elif current != source:
        # .bak 已存在但与当前不同：当前若干净（新版本覆盖安装）→ 刷新备份。
        if current_status == "clean":
            shutil.copy2(binary, bak)
            source = binary.read_bytes()
            print(f"Backup refreshed (binary updated) -> {bak}")
        else:
            print("Backup exists, re-patching from clean .bak")
    else:
        print("Backup exists, re-patching from clean .bak")

    data = bytearray(source)
    edits = apply_patch(data, print)
    patched = bytes(data)

    if patched == current:
        print(f"Already patched -> {binary}")
        return

    atomic_write(binary, patched)
    maybe_resign_macos(binary, print)
    print(f"\nPatched -> {binary} ({edits} edit block(s))")
    print("Run:  claude --channels plugin:telegram@claude-plugins-official")


def run_revert(binary: Path) -> None:
    bak = backup_path(binary)
    if not bak.exists():
        print(f"No backup found for {binary} — nothing to revert.")
        return
    shutil.copy2(bak, binary)
    print(f"Reverted -> {binary}")


def profile_scan(binaries: list[Path], out=print) -> list[tuple[Path, float, float, float]]:
    """**只读**地逐个探测并计时（version / status / 总耗时，毫秒），打印一张表。

    这是常驻的性能量化入口（``--profile``）：扫描慢时直接 ``python3 patch.py
    --profile`` 即可定位是哪台、哪一段慢，不改文件、不弹菜单、不执行二进制。
    返回每个二进制的 ``(path, version_ms, status_ms, total_ms)`` 原始计时。
    """
    out("PROFILE（只读扫描计时，单位 ms）")
    out(f"  {'version':>9} {'status':>9} {'total':>9}   binary")
    rows: list[tuple[Path, float, float, float]] = []
    grand = 0.0
    for binary in binaries:
        t0 = time.perf_counter()
        try:
            with open(binary, "rb") as fh:
                view = mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ)
                try:
                    tv = time.perf_counter()
                    version = extract_version(view)
                    ver_ms = (time.perf_counter() - tv) * 1000
                    ts = time.perf_counter()
                    status = quick_status(view)
                    st_ms = (time.perf_counter() - ts) * 1000
                finally:
                    view.close()
        except (OSError, ValueError):
            out(f"  {'-':>9} {'-':>9} {'-':>9}   {binary}  (读不动)")
            continue
        total_ms = (time.perf_counter() - t0) * 1000
        grand += total_ms
        rows.append((binary, ver_ms, st_ms, total_ms))
        out(f"  {ver_ms:8.1f} {st_ms:8.1f} {total_ms:8.1f}   {binary}  [{version or '?'} {status}]")
    if rows:
        out(f"\n总计 {grand:.0f} ms / {len(rows)} 个（均 {grand / len(rows):.1f} ms）")
    return rows


# ── 交互式选择（零依赖 TUI：编号多选） ─────────────────────────────────────


def _parse_selection(raw: str, count: int) -> list[int] | None:
    """把用户输入解析为 0-based 选中索引列表；非法输入返回 None。

    语法（大小写不敏感）::

        ""(回车) / "a" / "all"   → 全选
        "q" / "quit" / "none"    → 不选（返回空列表）
        "1,3 5"                  → 选第 1、3、5 项（逗号或空格分隔）
        "1-3"                    → 选第 1 到 3 项（闭区间，可与单项混用）

    序号超界或出现非数字 token → 视为非法，返回 None（调用方重新询问）。
    """
    raw = raw.strip().lower()
    if raw in ("", "a", "all"):
        return list(range(count))
    if raw in ("q", "quit", "none"):
        return []

    indices: set[int] = set()
    for token in raw.replace(",", " ").split():
        if "-" in token:
            lo, _, hi = token.partition("-")
            if not (lo.isdigit() and hi.isdigit()):
                return None
            low, high = int(lo), int(hi)
            if low > high:
                low, high = high, low
            if not (1 <= low <= count and 1 <= high <= count):
                return None
            indices.update(range(low - 1, high))
        else:
            if not token.isdigit():
                return None
            n = int(token)
            if not 1 <= n <= count:
                return None
            indices.add(n - 1)
    return sorted(indices)


@dataclass(frozen=True)
class BinaryProbe:
    """一次只读探测的汇总：版本 / 补丁状态 / 体积 / 是否有 .bak。"""

    path: Path
    version: str | None
    status: str  # clean / patched / mixed / unsupported / error(读不动)
    size_mb: float | None
    has_backup: bool


def probe_binary(path: Path) -> BinaryProbe:
    """对单个二进制做尽量充分的**只读**探测：自报版本 / 补丁状态 / 体积 / 是否有
    .bak。绝不修改文件，绝不执行二进制。

    用 ``mmap`` 只读映射 + 字节锚点开窗判级（见 ``quick_status`` / ``extract_version``），
    **不把 240MB 读进内存、不全量解码**，故远快于早期「整读 + classify_binary」写法。
    读不动（不存在 / 无权限 / 空文件）→ status="error"，其余字段尽力填。
    """
    bak = backup_path(path).exists()
    try:
        size_mb = path.stat().st_size / (1024 * 1024)
    except OSError:
        size_mb = None
    try:
        with open(path, "rb") as fh:
            view = mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ)
            try:
                version = extract_version(view)
                status = quick_status(view)
            finally:
                view.close()
    except (OSError, ValueError):  # 不存在 / 无权限 / 空文件(mmap 拒绝)
        return BinaryProbe(path, None, "error", size_mb, bak)
    return BinaryProbe(path, version, status, size_mb, bak)


def _format_probe_row(index: int, probe: BinaryProbe) -> str:
    ver = probe.version or "?"
    size = f"{probe.size_mb:.0f} MB" if probe.size_mb is not None else "?"
    bak = " .bak✓" if probe.has_backup else ""
    head = f"  [{index}] {ver:<8} {probe.status:<11} {size:>7}{bak}"
    return f"{head}\n      {probe.path}"


def prompt_binary_selection(
    binaries: list[Path], action: str, reader=input, out=print, prober=probe_binary
) -> list[Path]:
    """探测并列出检测到的二进制，让用户多选，返回选中的子集（顺序与检测一致）。

    探测阶段对每个二进制做只读探测（版本 / 补丁状态 / 体积 / .bak），逐个完成
    即打印，给出进度反馈。``reader`` / ``out`` / ``prober`` 可注入以便测试。
    用户按 q/Ctrl-D 取消 → 返回空列表；非法输入会重新询问。
    """
    out(f"检测到 {len(binaries)} 个 Claude Code 二进制，正在只读探测（版本 / 补丁状态）……\n")
    for i, binary in enumerate(binaries, 1):
        out(_format_probe_row(i, prober(binary)))
    out("")
    out(f"请选择要 {action} 的：序号(逗号/空格/范围，如 1,3 或 1-2)  ·  回车/all=全部  ·  q=取消")

    while True:
        try:
            raw = reader("> ")
        except EOFError:
            return []
        chosen = _parse_selection(raw, len(binaries))
        if chosen is None:
            out("输入无效，请重试。")
            continue
        return [binaries[i] for i in chosen]


# ── CLI ────────────────────────────────────────────────────────────────────


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Patch new-version Claude Code to enable --channels (single-bundle aware)."
    )
    parser.add_argument("action", nargs="?", default="patch", choices=["patch", "revert"])
    parser.add_argument("--binary", help="指定 claude 二进制路径（默认自动检测后交互选择）")
    parser.add_argument("--check", action="store_true", help="只分析、不修改文件")
    parser.add_argument(
        "--all", "-a", action="store_true",
        help="自动检测后处理全部、跳过交互选择（用于脚本 / 非交互环境）",
    )
    parser.add_argument(
        "--profile", action="store_true",
        help="只读扫描计时：逐个二进制量化探测耗时(version/status/总)，不改文件、不弹菜单",
    )
    return parser


def select_binaries(args, *, interactive: bool) -> list[Path] | None:
    """根据参数与是否交互，决定最终要处理的二进制列表。

    返回 None 表示硬错误（未检测到任何二进制）；返回 [] 表示用户主动取消。
    """
    if args.binary:
        return [Path(args.binary)]

    binaries = detect_binaries()
    if not binaries:
        print("未能自动检测到 Claude Code 二进制。请用 --binary <path> 指定。", file=sys.stderr)
        return None

    # 单个 / --all / --profile / 非交互 → 不弹选择菜单，直接处理（保留旧的批处理行为）。
    if args.all or args.profile or len(binaries) == 1:
        return binaries
    if not interactive:
        print("检测到多个二进制但当前非交互终端，默认处理全部（用 --binary 或 --all 显式指定）。")
        return binaries

    action = "check" if args.check else args.action
    chosen = prompt_binary_selection(binaries, action)
    if not chosen:
        print("未选择任何二进制，退出。")
    return chosen


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.check and args.action == "revert":
        print("不能同时使用 --check 与 revert。", file=sys.stderr)
        return 2

    binaries = select_binaries(args, interactive=sys.stdin.isatty())
    if binaries is None:
        return 1  # 未检测到任何二进制
    if not binaries:
        return 0  # 用户取消选择

    if args.profile:
        profile_scan(binaries)
        return 0

    exit_code = 0
    for binary in binaries:
        print(f"\n{'=' * 60}\n{binary}\n{'=' * 60}")
        try:
            if args.check:
                run_check(binary)
            elif args.action == "revert":
                run_revert(binary)
            else:
                run_patch(binary)
        except ValueError as err:
            print(err, file=sys.stderr)
            exit_code = 1
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
