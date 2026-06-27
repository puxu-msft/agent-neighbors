#!/usr/bin/env python3
"""channels-patch 单元测试（stdlib unittest，零依赖）。

运行::

    python3 -m unittest discover -s tools/channels-patch -p 'test_*.py' -v
    # 或
    python3 tools/channels-patch/test_patch.py

纯函数测试用合成的、模拟 2.1.175 结构的 JS 字节串，不依赖真实 250MB 二进制。
若本机存在可检测到的 Claude Code 二进制，会额外跑一个只读的 --check 冒烟测试。
"""

import importlib.util
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location("patch", Path(__file__).with_name("patch.py"))
patch = importlib.util.module_from_spec(_SPEC)
# 注册进 sys.modules 后再 exec：dataclass / typing 解析注解时会按 __module__
# 回查 sys.modules，未注册会在 @dataclass 处抛 AttributeError(Py 3.12+ 更严格)。
sys.modules[_SPEC.name] = patch
_SPEC.loader.exec_module(patch)


# 一段模拟 2.1.175 channel 决策函数的最小合成源码（门禁层次与真机一致）。
DECISION_JS = (
    'function x7$(H,$,q){'
    'if(!$?.experimental?.["claude/channel"])'
    'return{action:"skip",kind:"capability",reason:"server did not declare claude/channel capability"};'
    'if(n6()!=="firstParty")'
    'return{action:"skip",kind:"provider",reason:"channels are not available on third-party providers"};'
    'if(!oYH())'
    'return{action:"skip",kind:"disabled",reason:"channels feature is not currently available"};'
    'let _=TGH(H);'
    'if(!_)return{action:"skip",kind:"session",reason:`not in list`};'
    'else if(!_.dev)'
    'return{action:"skip",kind:"allowlist",reason:`server ${_.name} is not on the approved channels allowlist`};'
    'return{action:"register"}}'
)

# 在决策函数两侧加上功能开关与 bun 标记，凑成一个“迷你 bundle”。
def make_bundle() -> bytearray:
    text = (
        "// @bun @bytecode @bun-cjs\n"
        'function oYH(){return w$("tengu_harbor",!1)}'
        'function hV4(){return w$("tengu_harbor_permissions",!1)}'
        # 自报版本锚点（模拟真机内嵌的文档 URL + VERSION 字面量）
        'X={URL:"https://code.claude.com/docs/en/overview",VERSION:"2.1.175"};'
        # 能力剥离行（新版结构），用于测试 server: 通道支持补丁
        'if(i6["claude/channel"]&&(!oYH()||!b$q(u8.config.pluginSource)))delete i6["claude/channel"];'
        + DECISION_JS
    )
    return bytearray(text.encode("latin-1"))


class BraceMatcherTests(unittest.TestCase):
    def test_simple(self):
        t = "a{b}c"
        self.assertEqual(patch.find_matching_brace(t, 1), 3)

    def test_nested(self):
        t = "{a{b}c}"
        self.assertEqual(patch.find_matching_brace(t, 0), 6)

    def test_ignores_brace_in_string(self):
        t = '{a="}";b}'
        self.assertEqual(patch.find_matching_brace(t, 0), len(t) - 1)

    def test_ignores_brace_in_template(self):
        t = "{x=`}`;y}"
        self.assertEqual(patch.find_matching_brace(t, 0), len(t) - 1)

    def test_ignores_brace_in_line_comment(self):
        t = "{// }\n}"
        self.assertEqual(patch.find_matching_brace(t, 0), len(t) - 1)

    def test_unbalanced_returns_none(self):
        self.assertIsNone(patch.find_matching_brace("{a", 0))

    def test_non_brace_start_returns_none(self):
        self.assertIsNone(patch.find_matching_brace("ab", 0))

    def test_ignores_brace_in_block_comment(self):
        t = "{a/* } */b}"
        self.assertEqual(patch.find_matching_brace(t, 0), len(t) - 1)

    def test_ignores_escaped_quote_in_string(self):
        t = '{a="\\"}";b}'
        self.assertEqual(patch.find_matching_brace(t, 0), len(t) - 1)

    def test_ignores_escaped_backtick_in_template(self):
        t = "{x=`\\`}`;y}"
        self.assertEqual(patch.find_matching_brace(t, 0), len(t) - 1)


class LocatorTests(unittest.TestCase):
    def setUp(self):
        self.data = make_bundle()

    def test_feature_flag_site(self):
        sites = patch.locate_feature_flag_sites(self.data)
        self.assertEqual(len(sites), 1)
        self.assertEqual(self.data[sites[0]], patch.BYTE_TRUE)

    def test_permissions_flag_site(self):
        sites = patch.locate_permissions_flag_sites(self.data)
        self.assertEqual(len(sites), 1)

    def test_feature_flag_not_confused_by_variants(self):
        # tengu_harbor_willow 不应被 tengu_harbor",! 锚点匹配到
        data = bytearray(b'w$("tengu_harbor_willow",!1)')
        self.assertEqual(patch.locate_feature_flag_sites(data), [])

    def test_bun_site(self):
        sites = patch.locate_bun_bytecode_sites(self.data)
        self.assertEqual(len(sites), 1)

    def test_capability_strip_site(self):
        sites = patch.locate_capability_strip_sites(self.data)
        self.assertEqual(len(sites), 1)
        # 锚定到的应是 `||`，且其后是 `!`
        s = sites[0]
        self.assertEqual(bytes(self.data[s : s + 3]), b"||!")

    def test_capability_strip_absent_in_old_structure(self):
        # 旧版（无该行）应返回空，不误配
        old = bytearray(b'if(i6["other"])delete i6["other"];return{action:"register"}')
        self.assertEqual(patch.locate_capability_strip_sites(old), [])

    def test_decision_body_located(self):
        bodies = patch.locate_decision_bodies(self.data)
        self.assertEqual(len(bodies), 1)

    def test_no_patched_body_when_clean(self):
        self.assertEqual(patch.locate_patched_decision_bodies(self.data), [])


class ClassifyTests(unittest.TestCase):
    def test_clean(self):
        status, _ = patch.classify_binary(bytes(make_bundle()))
        self.assertEqual(status, "clean")

    def test_unsupported_when_no_decision(self):
        status, _ = patch.classify_binary(b"no channel decision function here")
        self.assertEqual(status, "unsupported")


class QuickStatusTests(unittest.TestCase):
    def test_clean_bundle(self):
        self.assertEqual(patch.quick_status(bytes(make_bundle())), "clean")

    def test_patched_bundle(self):
        data = make_bundle()
        patch.apply_patch(data)
        self.assertEqual(patch.quick_status(bytes(data)), "patched")

    def test_unsupported_without_register(self):
        self.assertEqual(patch.quick_status(b"no decision function here"), "unsupported")

    def test_agrees_with_classify_on_synthetic(self):
        clean = bytes(make_bundle())
        patched = make_bundle()
        patch.apply_patch(patched)
        for data in (clean, bytes(patched)):
            full, _ = patch.classify_binary(data)
            self.assertEqual(patch.quick_status(data), full)

    def test_distant_decoy_register_does_not_fool(self):
        # rfind 从尾往前找：真决策体之前(更靠头)放无关 register 诱饵，rfind 先命中
        # 真决策体，直接判 clean，诱饵根本不看。
        decoy = b'return{action:"register"}'
        filler = b"x" * (patch.DECISION_WINDOW * 2)
        data = decoy + filler + bytes(make_bundle())
        self.assertEqual(patch.quick_status(data), "clean")
        full, _ = patch.classify_binary(data)
        self.assertEqual(patch.quick_status(data), full)

    def test_trailing_decoy_register_triggers_backward_skip(self):
        # 真决策体之后(更靠尾)放无关 register 诱饵：rfind 先命中诱饵、窗内无决策体，
        # 需回退(end=reg)继续往前找到真决策体，仍判 clean。锁住向尾回退分支。
        decoy = b'return{action:"register"}'
        filler = b"x" * (patch.DECISION_WINDOW * 2)
        data = bytes(make_bundle()) + filler + decoy
        self.assertEqual(patch.quick_status(data), "clean")
        full, _ = patch.classify_binary(data)
        self.assertEqual(patch.quick_status(data), full)

    def test_multiple_trailing_decoys_backward_skip(self):
        # 多个尾部诱饵：rfind 需逐个回退多轮才到真决策体，验证循环不漏不死。
        decoy = b'return{action:"register"}'
        gap = b"x" * (patch.DECISION_WINDOW * 2)
        data = bytes(make_bundle()) + gap + decoy + gap + decoy + gap + decoy
        self.assertEqual(patch.quick_status(data), "clean")


class ApplyPatchTests(unittest.TestCase):
    def setUp(self):
        self.data = make_bundle()
        self.original_len = len(self.data)

    def test_patch_is_length_preserving(self):
        patch.apply_patch(self.data)
        self.assertEqual(len(self.data), self.original_len)

    def test_patch_collapses_gates(self):
        patch.apply_patch(self.data)
        text = self.data.decode("latin-1")
        # provider / disabled / allowlist 门禁文案应被清除
        self.assertNotIn('kind:"provider"', text)
        self.assertNotIn('kind:"allowlist"', text)
        self.assertNotIn(patch.FEATURE_MESSAGE, text)
        # capability 检查与 register 保留
        self.assertIn(patch.CAPABILITY_MARKER, text)
        self.assertIn(patch.REGISTER_RETURN, text)

    def test_feature_flag_flipped_true(self):
        patch.apply_patch(self.data)
        sites = patch.locate_feature_flag_sites(self.data)
        self.assertTrue(all(self.data[s] == patch.BYTE_FALSE for s in sites))

    def test_bun_flipped_to_source(self):
        patch.apply_patch(self.data)
        text = self.data.decode("latin-1")
        self.assertIn("// @bun @source__", text)
        self.assertNotIn("// @bun @bytecode", text)

    def test_capability_strip_neutralized(self):
        patch.apply_patch(self.data)
        text = self.data.decode("latin-1")
        # `||` 被改成 `&&` → 配合 oYH() 为 true，剥离条件恒假
        self.assertIn("(!oYH()&&!b$q(", text)
        self.assertNotIn("(!oYH()||!b$q(", text)
        # 锚点行仍在（只改了一个运算符，等长）
        self.assertIn('delete i6["claude/channel"]', text)

    def test_classify_patched_after_apply(self):
        patch.apply_patch(self.data)
        status, _ = patch.classify_binary(bytes(self.data))
        self.assertEqual(status, "patched")

    def test_idempotent(self):
        patch.apply_patch(self.data)
        snapshot = bytes(self.data)
        # 再补一次应不报错、不改变内容
        patch.apply_patch(self.data)
        self.assertEqual(bytes(self.data), snapshot)

    def test_unsupported_raises(self):
        with self.assertRaises(ValueError):
            patch.apply_patch(bytearray(b"nothing to patch"))


class EditorExtensionDetectionTests(unittest.TestCase):
    def test_finds_native_binary_in_fake_extension_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            native = (
                home
                / ".vscode-server"
                / "extensions"
                / "anthropic.claude-code-2.1.175-linux-x64"
                / "resources"
                / "native-binary"
            )
            native.mkdir(parents=True)
            (native / "claude").write_bytes(b"x")  # 内容无所谓，只测路径枚举
            cands = patch.iter_editor_extension_candidates(home)
            self.assertIn(native / "claude", cands)

    def test_ignores_non_anthropic_extensions(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            other = home / ".cursor" / "extensions" / "some.other-ext" / "resources" / "native-binary"
            other.mkdir(parents=True)
            (other / "claude").write_bytes(b"x")
            self.assertEqual(patch.iter_editor_extension_candidates(home), [])


class BackupPathTests(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(patch.backup_path(Path("/a/claude")).name, "claude.bak")

    def test_exe(self):
        self.assertEqual(patch.backup_path(Path("/a/claude.exe")).name, "claude.bak")

    def test_dotted_version(self):
        self.assertEqual(patch.backup_path(Path("/a/2.1.175")).name, "2.1.175.bak")


class RunPatchGuardTests(unittest.TestCase):
    def test_refuses_when_patched_without_clean_backup(self):
        # 已打补丁 + 无 .bak → 必须拒绝，且不得创建 .bak（避免毒化还原源）
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            data = make_bundle()
            patch.apply_patch(data)  # 先做成已补丁状态
            binary.write_bytes(bytes(data))
            patch.run_patch(binary)
            self.assertFalse(patch.backup_path(binary).exists(), "不应创建 .bak")
            # 二进制内容未被改动
            self.assertEqual(binary.read_bytes(), bytes(data))


class ExtractVersionTests(unittest.TestCase):
    def test_extracts_from_bundle(self):
        self.assertEqual(patch.extract_version(bytes(make_bundle())), "2.1.175")

    def test_returns_none_when_absent(self):
        self.assertIsNone(patch.extract_version(b"no version anchor here"))

    def test_returns_none_on_non_numeric_value(self):
        data = b'overview",VERSION:"abc"'
        self.assertIsNone(patch.extract_version(data))

    def test_returns_none_on_truncated_trailing_dot(self):
        # "2.1." / "..." 等残缺值（首尾非数字）应判非法
        self.assertIsNone(patch.extract_version(b'overview",VERSION:"2.1."'))
        self.assertIsNone(patch.extract_version(b'overview",VERSION:"..."'))

    def test_returns_none_when_unterminated(self):
        # 锚点后没有闭合引号（在窗口内）→ None
        data = b'overview",VERSION:"2.1.175' + b"0" * 40
        self.assertIsNone(patch.extract_version(data))

    def test_takes_last_occurrence(self):
        # rfind 从尾部往前扫 → 取末处。真机里所有出现值都相同，故末处==任意处；
        # 此处用不同值仅为验证「从尾取」这一实现语义。
        data = b'overview",VERSION:"2.1.83" ... overview",VERSION:"9.9.9"'
        self.assertEqual(patch.extract_version(data), "9.9.9")


class ProbeBinaryTests(unittest.TestCase):
    def test_probes_clean_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            binary.write_bytes(bytes(make_bundle()))
            probe = patch.probe_binary(binary)
            self.assertEqual(probe.version, "2.1.175")
            self.assertEqual(probe.status, "clean")
            self.assertIsNotNone(probe.size_mb)
            self.assertFalse(probe.has_backup)

    def test_probes_patched_and_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            data = make_bundle()
            patch.apply_patch(data)
            binary.write_bytes(bytes(data))
            patch.backup_path(binary).write_bytes(b"x")  # 制造一个 .bak
            probe = patch.probe_binary(binary)
            self.assertEqual(probe.status, "patched")
            self.assertTrue(probe.has_backup)

    def test_unreadable_path_yields_error_status(self):
        probe = patch.probe_binary(Path("/nonexistent/claude"))
        self.assertEqual(probe.status, "error")
        self.assertIsNone(probe.version)
        self.assertIsNone(probe.size_mb)

    def test_format_row_contains_version_status_path(self):
        probe = patch.BinaryProbe(Path("/x/claude"), "2.1.175", "patched", 238.0, True)
        row = patch._format_probe_row(2, probe)
        self.assertIn("[2]", row)
        self.assertIn("2.1.175", row)
        self.assertIn("patched", row)
        self.assertIn("/x/claude", row)
        self.assertIn(".bak", row)

    def test_format_row_error_probe_shows_unknowns(self):
        # 读不动的探测：version/size 缺失，两处都回退成 "?"
        probe = patch.BinaryProbe(Path("/x/claude"), None, "error", None, False)
        row = patch._format_probe_row(1, probe)
        self.assertEqual(row.count("?"), 2)
        self.assertIn("error", row)
        self.assertNotIn(".bak", row)


class SelectionParseTests(unittest.TestCase):
    def test_enter_selects_all(self):
        self.assertEqual(patch._parse_selection("", 3), [0, 1, 2])

    def test_all_aliases(self):
        for raw in ("a", "all", "ALL", "  all  "):
            self.assertEqual(patch._parse_selection(raw, 2), [0, 1])

    def test_quit_aliases_select_none(self):
        for raw in ("q", "quit", "none"):
            self.assertEqual(patch._parse_selection(raw, 3), [])

    def test_single_index(self):
        self.assertEqual(patch._parse_selection("2", 3), [1])

    def test_comma_and_space_mixed(self):
        self.assertEqual(patch._parse_selection("1, 3", 3), [0, 2])

    def test_range(self):
        self.assertEqual(patch._parse_selection("1-3", 4), [0, 1, 2])

    def test_reversed_range_normalized(self):
        self.assertEqual(patch._parse_selection("3-1", 4), [0, 1, 2])

    def test_range_and_single_mixed_dedupes(self):
        self.assertEqual(patch._parse_selection("1-2 2 3", 3), [0, 1, 2])

    def test_out_of_range_is_invalid(self):
        self.assertIsNone(patch._parse_selection("4", 3))
        self.assertIsNone(patch._parse_selection("0", 3))
        self.assertIsNone(patch._parse_selection("1-5", 3))

    def test_non_numeric_is_invalid(self):
        self.assertIsNone(patch._parse_selection("x", 3))
        self.assertIsNone(patch._parse_selection("1,foo", 3))


class SelectionPromptTests(unittest.TestCase):
    def _bins(self, n):
        return [Path(f"/fake/claude{i}") for i in range(n)]

    @staticmethod
    def _stub_prober(path):
        return patch.BinaryProbe(path, "2.1.175", "clean", 200.0, False)

    def test_returns_chosen_subset(self):
        bins = self._bins(3)
        chosen = patch.prompt_binary_selection(
            bins, "patch", reader=lambda _p: "1,3", out=lambda _m: None, prober=self._stub_prober
        )
        self.assertEqual(chosen, [bins[0], bins[2]])

    def test_reprompts_on_invalid_then_accepts(self):
        bins = self._bins(2)
        answers = iter(["bogus", "2"])
        chosen = patch.prompt_binary_selection(
            bins, "patch", reader=lambda _p: next(answers), out=lambda _m: None, prober=self._stub_prober
        )
        self.assertEqual(chosen, [bins[1]])

    def test_eof_returns_empty(self):
        def boom(_p):
            raise EOFError

        chosen = patch.prompt_binary_selection(
            self._bins(2), "patch", reader=boom, out=lambda _m: None, prober=self._stub_prober
        )
        self.assertEqual(chosen, [])

    def test_prober_called_per_binary(self):
        bins = self._bins(3)
        seen = []

        def prober(path):
            seen.append(path)
            return self._stub_prober(path)

        patch.prompt_binary_selection(
            bins, "check", reader=lambda _p: "q", out=lambda _m: None, prober=prober
        )
        self.assertEqual(seen, bins)


class SelectBinariesTests(unittest.TestCase):
    class _Args:
        def __init__(self, binary=None, check=False, all=False, action="patch", profile=False):
            self.binary = binary
            self.check = check
            self.all = all
            self.action = action
            self.profile = profile

    def test_explicit_binary_skips_detection(self):
        out = patch.select_binaries(self._Args(binary="/x/claude"), interactive=True)
        self.assertEqual(out, [Path("/x/claude")])

    def test_all_flag_skips_prompt(self):
        bins = [Path("/a/claude"), Path("/b/claude")]
        with unittest.mock.patch.object(patch, "detect_binaries", return_value=bins):
            out = patch.select_binaries(self._Args(all=True), interactive=True)
        self.assertEqual(out, bins)

    def test_profile_flag_skips_prompt(self):
        bins = [Path("/a/claude"), Path("/b/claude")]
        with unittest.mock.patch.object(patch, "detect_binaries", return_value=bins), \
             unittest.mock.patch.object(patch, "prompt_binary_selection") as p:
            out = patch.select_binaries(self._Args(profile=True), interactive=True)
        self.assertEqual(out, bins)
        p.assert_not_called()

    def test_single_binary_skips_prompt(self):
        bins = [Path("/a/claude")]
        with unittest.mock.patch.object(patch, "detect_binaries", return_value=bins):
            out = patch.select_binaries(self._Args(), interactive=True)
        self.assertEqual(out, bins)

    def test_non_interactive_processes_all(self):
        bins = [Path("/a/claude"), Path("/b/claude")]
        with unittest.mock.patch.object(patch, "detect_binaries", return_value=bins):
            out = patch.select_binaries(self._Args(), interactive=False)
        self.assertEqual(out, bins)

    def test_no_binaries_returns_none(self):
        with unittest.mock.patch.object(patch, "detect_binaries", return_value=[]):
            out = patch.select_binaries(self._Args(), interactive=True)
        self.assertIsNone(out)

    def test_interactive_prompt_used_for_multiple(self):
        bins = [Path("/a/claude"), Path("/b/claude"), Path("/c/claude")]
        with unittest.mock.patch.object(patch, "detect_binaries", return_value=bins), \
             unittest.mock.patch.object(patch, "prompt_binary_selection", return_value=[bins[1]]) as p:
            out = patch.select_binaries(self._Args(), interactive=True)
        self.assertEqual(out, [bins[1]])
        p.assert_called_once()


class MainContractTests(unittest.TestCase):
    """锁定 main() 的退出码契约：None→1、[]→0、非空→逐个处理并返回 0。"""

    def test_no_binary_detected_exits_1(self):
        with unittest.mock.patch.object(patch, "select_binaries", return_value=None):
            self.assertEqual(patch.main(["--check"]), 1)

    def test_user_cancel_exits_0(self):
        with unittest.mock.patch.object(patch, "select_binaries", return_value=[]):
            self.assertEqual(patch.main(["--check"]), 0)

    def test_processes_selected_subset(self):
        chosen = [Path("/a/claude"), Path("/b/claude")]
        with unittest.mock.patch.object(patch, "select_binaries", return_value=chosen), \
             unittest.mock.patch.object(patch, "run_check") as run_check:
            rc = patch.main(["--check"])
        self.assertEqual(rc, 0)
        self.assertEqual([c.args[0] for c in run_check.call_args_list], chosen)

    def test_check_revert_combo_rejected(self):
        # --check 与 revert 互斥，应在选择之前就返回 2
        self.assertEqual(patch.main(["revert", "--check"]), 2)


class RunCommandTests(unittest.TestCase):
    """run_patch / run_check / run_revert 的真文件端到端（用合成迷你 bundle，不碰真二进制）。"""

    def _capture(self, fn, *a):
        import contextlib, io
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            fn(*a)
        return buf.getvalue()

    def test_run_patch_creates_backup_and_patches(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            binary.write_bytes(bytes(make_bundle()))
            out = self._capture(patch.run_patch, binary)
            self.assertIn("Patched", out)
            self.assertTrue(patch.backup_path(binary).exists())
            status, _ = patch.classify_binary(binary.read_bytes())
            self.assertEqual(status, "patched")
            # 备份是干净原文
            clean, _ = patch.classify_binary(patch.backup_path(binary).read_bytes())
            self.assertEqual(clean, "clean")

    def test_run_patch_idempotent_second_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            binary.write_bytes(bytes(make_bundle()))
            self._capture(patch.run_patch, binary)
            snapshot = binary.read_bytes()
            out = self._capture(patch.run_patch, binary)
            self.assertIn("Already patched", out)
            self.assertEqual(binary.read_bytes(), snapshot)

    def test_run_revert_restores_clean(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            original = bytes(make_bundle())
            binary.write_bytes(original)
            self._capture(patch.run_patch, binary)
            self.assertNotEqual(binary.read_bytes(), original)
            out = self._capture(patch.run_revert, binary)
            self.assertIn("Reverted", out)
            self.assertEqual(binary.read_bytes(), original)

    def test_run_revert_without_backup_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            binary.write_bytes(bytes(make_bundle()))
            out = self._capture(patch.run_revert, binary)
            self.assertIn("No backup", out)

    def test_run_check_reports_status_and_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "claude"
            binary.write_bytes(bytes(make_bundle()))
            out = self._capture(patch.run_check, binary)
            self.assertIn("Status   : clean", out)
            self.assertIn("Version  : 2.1.175", out)

    def test_run_check_missing_binary(self):
        out = self._capture(patch.run_check, Path("/nonexistent/claude"))
        self.assertIn("not found", out)


class ByteSitesTests(unittest.TestCase):
    def test_essential_missing_raises(self):
        with self.assertRaises(ValueError):
            patch._apply_byte_sites(
                bytearray(b"x"), [], patch.BYTE_TRUE, patch.BYTE_FALSE,
                "demo", essential=True, log=lambda _m: None,
            )

    def test_optional_missing_skips(self):
        n = patch._apply_byte_sites(
            bytearray(b"x"), [], patch.BYTE_TRUE, patch.BYTE_FALSE,
            "demo", essential=False, log=lambda _m: None,
        )
        self.assertEqual(n, 0)

    def test_unexpected_value_raises(self):
        data = bytearray(b"Z")  # 既非 expected 也非 replacement
        with self.assertRaises(ValueError):
            patch._apply_byte_sites(
                data, [0], patch.BYTE_TRUE, patch.BYTE_FALSE,
                "demo", essential=True, log=lambda _m: None,
            )

    def test_already_target_is_skipped(self):
        data = bytearray(bytes([patch.BYTE_FALSE]))
        n = patch._apply_byte_sites(
            data, [0], patch.BYTE_TRUE, patch.BYTE_FALSE,
            "demo", essential=True, log=lambda _m: None,
        )
        self.assertEqual(n, 0)  # 已是目标值 → 不计入改动


class ProfileScanTests(unittest.TestCase):
    def test_times_real_files_and_returns_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            b1 = Path(tmp) / "claude1"
            b2 = Path(tmp) / "claude2"
            b1.write_bytes(bytes(make_bundle()))
            b2.write_bytes(bytes(make_bundle()))
            out_lines = []
            rows = patch.profile_scan([b1, b2], out=out_lines.append)
        self.assertEqual(len(rows), 2)
        for path, ver_ms, st_ms, total_ms in rows:
            self.assertGreaterEqual(total_ms, 0.0)
        text = "\n".join(out_lines)
        self.assertIn("PROFILE", text)
        self.assertIn("总计", text)

    def test_unreadable_binary_is_skipped_not_fatal(self):
        out_lines = []
        rows = patch.profile_scan([Path("/nonexistent/claude")], out=out_lines.append)
        self.assertEqual(rows, [])
        self.assertIn("读不动", "\n".join(out_lines))


class LiveSmokeTest(unittest.TestCase):
    """若本机能检测到二进制，跑一个只读的 --check 冒烟测试（永不修改文件）。"""

    def test_live_check_does_not_crash(self):
        binaries = patch.detect_binaries()
        if not binaries:
            self.skipTest("本机未检测到 Claude Code 二进制")
        data = binaries[0].read_bytes()
        status, details = patch.classify_binary(data)
        self.assertIn(status, {"clean", "patched", "mixed", "unsupported"})
        self.assertTrue(details)

    def test_quick_status_agrees_with_classify_on_real_binaries(self):
        # 快速判级是性能优化，必须与完整 classify_binary 的 clean/patched/unsupported
        # 判定一致（mixed 这一边角放行：quick 不细分，折叠到 clean/patched）。
        binaries = patch.detect_binaries()
        if not binaries:
            self.skipTest("本机未检测到 Claude Code 二进制")
        for binary in binaries:
            full, _ = patch.classify_binary(binary.read_bytes())
            quick = patch.probe_binary(binary).status
            if full == "mixed":
                self.assertIn(quick, {"clean", "patched"}, msg=str(binary))
            else:
                self.assertEqual(quick, full, msg=str(binary))


if __name__ == "__main__":
    unittest.main(verbosity=2)
