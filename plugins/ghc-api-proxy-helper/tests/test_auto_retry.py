from __future__ import annotations

import json
import multiprocessing
import os
from pathlib import Path

import pytest

from auto_retry import journal
from auto_retry.config import (
    DEFAULT_LOOP_REPLY,
    DEFAULT_REPLIES_BY_CATEGORY,
    DEFAULT_REPLY,
    ConfigLoader,
)
from auto_retry.server import build_server


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def loader_for(tmp_path: Path, config_toml: str | None = None, **env: str) -> ConfigLoader:
    """A loader pointed at a config file in `tmp_path`. Passing None leaves the file absent."""
    config_file = tmp_path / "config.toml"
    if config_toml is not None:
        config_file.write_text(config_toml, encoding="utf-8")
    return ConfigLoader({"AUTO_RETRY_CONFIG": str(config_file), **env})


async def call(server: object, category: str = "network", message: str = "peer closed") -> str:
    result = await server.call_tool("turn_interrupted", {"category": category, "message": message})  # type: ignore[attr-defined]
    return "".join(block.text for block in result.content)


@pytest.mark.anyio
async def test_without_a_config_file_the_built_in_defaults_apply(tmp_path: Path) -> None:
    loader = loader_for(tmp_path)

    assert await call(build_server(loader)) == DEFAULT_REPLY
    assert loader.load().journal_file == tmp_path / "data" / "auto-retry.jsonl"


@pytest.mark.anyio
async def test_the_call_lands_in_the_journal(tmp_path: Path) -> None:
    loader = loader_for(tmp_path, '[journal]\nfile = "j.jsonl"\n')
    server = build_server(loader)

    await call(server, "upstream", "502 从上游返回")
    await call(server, "rate_limit", "429")

    records = journal.read_all(loader.load().journal_file)
    assert [(r["category"], r["message"]) for r in records] == [
        ("upstream", "502 从上游返回"),
        ("rate_limit", "429"),
    ]
    assert all(r["reply"] == DEFAULT_REPLY for r in records)
    assert all(r["ts"] and r["pid"] and r["cwd"] for r in records)


@pytest.mark.anyio
async def test_an_unwritable_journal_still_yields_the_reply(tmp_path: Path) -> None:
    # A directory where the file should be: the append will fail, and the reply must survive that.
    (tmp_path / "blocked.jsonl").mkdir()
    server = build_server(loader_for(tmp_path, '[journal]\nfile = "blocked.jsonl"\n'))

    assert await call(server, "internal", "boom") == DEFAULT_REPLY


@pytest.mark.anyio
async def test_editing_the_config_takes_effect_without_a_restart(tmp_path: Path) -> None:
    loader = loader_for(tmp_path, '[reply]\ndefault = "first"\n')
    server = build_server(loader)
    assert await call(server) == "first"

    (tmp_path / "config.toml").write_text('[reply]\ndefault = "second, longer"\n', encoding="utf-8")

    assert await call(server) == "second, longer"


@pytest.mark.anyio
async def test_a_category_can_have_its_own_reply(tmp_path: Path) -> None:
    server = build_server(
        loader_for(
            tmp_path,
            '[reply]\ndefault = "keep going"\n\n[reply.by_category]\nauth = "stop and report"\n',
        )
    )

    assert await call(server, "auth") == "stop and report"
    assert await call(server, "network") == "keep going"


@pytest.mark.anyio
async def test_a_broken_config_keeps_the_last_good_values(tmp_path: Path) -> None:
    loader = loader_for(tmp_path, '[journal]\nfile = "good.jsonl"\n\n[reply]\ndefault = "good"\n')
    server = build_server(loader)
    assert await call(server) == "good"

    (tmp_path / "config.toml").write_text("[reply\ndefault = ", encoding="utf-8")

    assert await call(server) == "good"
    # The whole snapshot survives, not just the reply.
    assert loader.load().journal_file == tmp_path / "good.jsonl"


def test_without_an_explicit_config_the_plugin_root_is_used(tmp_path: Path) -> None:
    # The escape hatch for a .mcp.json whose env block was removed: CLAUDE_PLUGIN_ROOT still locates the file.
    assert ConfigLoader({"CLAUDE_PLUGIN_ROOT": str(tmp_path)}).path == tmp_path / "config.toml"


def test_the_environment_overrides_the_file(tmp_path: Path) -> None:
    loader = loader_for(
        tmp_path,
        '[journal]\nfile = "from-file.jsonl"\n\n[reply]\ndefault = "from file"\n',
        AUTO_RETRY_REPLY="from env",
        AUTO_RETRY_LOG_FILE=str(tmp_path / "from-env.jsonl"),
    )

    config = loader.load()
    assert config.reply == "from env"
    assert config.journal_file == tmp_path / "from-env.jsonl"


def test_a_blank_override_is_treated_as_unset(tmp_path: Path) -> None:
    assert loader_for(tmp_path, None, AUTO_RETRY_REPLY="  ").load().reply == DEFAULT_REPLY


def test_a_relative_journal_path_resolves_against_the_config_file(tmp_path: Path) -> None:
    loader = loader_for(tmp_path, '[journal]\nfile = "logs/here.jsonl"\n')

    assert loader.load().journal_file == tmp_path / "logs" / "here.jsonl"


def test_the_journal_path_expands_environment_variables(tmp_path: Path) -> None:
    # This is how the shipped config reaches the directory Claude Code keeps for this plugin: it exports CLAUDE_PLUGIN_DATA to the plugin's MCP server.
    loader = loader_for(
        tmp_path,
        '[journal]\nfile = "${CLAUDE_PLUGIN_DATA}/auto-retry.jsonl"\n',
        CLAUDE_PLUGIN_DATA=str(tmp_path / "plugin-data"),
    )

    assert loader.load().journal_file == tmp_path / "plugin-data" / "auto-retry.jsonl"


@pytest.mark.parametrize("pattern", ["${}/x.jsonl", "${UNCLOSED/x.jsonl", "$1abc/x.jsonl", "/var/a$-b/x.jsonl"])
@pytest.mark.anyio
async def test_a_malformed_pattern_falls_back_instead_of_failing_the_call(
    tmp_path: Path, pattern: str
) -> None:
    # `Template.substitute` raises ValueError on these, and a ValueError here surfaces as a failed tool call — the one outcome this server exists to prevent. `get_identifiers()` does not report them; only `is_valid()` does.
    loader = loader_for(tmp_path, f'[journal]\nfile = "{pattern}"\n')

    assert loader.load().journal_file == tmp_path / "data" / "auto-retry.jsonl"
    assert await call(build_server(loader)) == DEFAULT_REPLY


def test_an_unset_variable_falls_back_instead_of_retargeting_the_write(tmp_path: Path) -> None:
    # Expanding an unset variable to "" would turn this into /data/auto-retry.jsonl, i.e. a write outside the plugin.
    loader = loader_for(tmp_path, '[journal]\nfile = "${NOT_SET_ANYWHERE}/data/auto-retry.jsonl"\n')

    assert loader.load().journal_file == tmp_path / "data" / "auto-retry.jsonl"


@pytest.mark.anyio
async def test_the_tool_does_not_claim_to_be_idempotent(tmp_path: Path) -> None:
    # Every call appends a record, so a client must not treat a repeat as free. This got stated the wrong way round once already.
    tools = await build_server(loader_for(tmp_path)).list_tools()

    annotations = next(tool.annotations for tool in tools if tool.name == "turn_interrupted")
    assert annotations is not None
    assert annotations.idempotent_hint is False
    assert annotations.read_only_hint is False


@pytest.mark.anyio
async def test_the_shipped_example_config_parses_and_keeps_the_built_in_replies(tmp_path: Path) -> None:
    """The config that ships with the plugin, parsed for real: a typo in it would silently fall back to the defaults.

    This is the product default under review, not anyone's live config — the local `config.toml` is gitignored, so editing that one never has to keep this test happy.
    """
    shipped = Path(__file__).resolve().parents[1] / "config.example.toml"
    loader = ConfigLoader({"AUTO_RETRY_CONFIG": str(shipped), "CLAUDE_PLUGIN_DATA": str(tmp_path)})
    config = loader.load()

    assert config.reply == DEFAULT_REPLY
    # CLAUDE_PLUGIN_DATA is already the directory Claude Code keeps for this plugin, so the shipped path adds no folder of its own.
    assert config.journal_file == tmp_path / "auto-retry.jsonl"
    # Detection ships on, interruption ships off.
    assert config.loop_threshold == 0
    assert config.loop_reply == DEFAULT_LOOP_REPLY
    # The example only demonstrates how to override a category; the wording itself lives in code, so the file must not carry a second copy of it.
    # Equality also means the shipped example may not carry any real by_category entry: adding one there is changing a product default, which belongs in the code beside this assertion.
    assert config.reply_by_category == DEFAULT_REPLIES_BY_CATEGORY

    server = build_server(loader)
    assert await call(server, "max_tokens", "stop_reason=max_tokens") == DEFAULT_REPLIES_BY_CATEGORY["max_tokens"]
    assert await call(server, "network", "peer closed") == DEFAULT_REPLY


def test_each_record_is_one_line(tmp_path: Path) -> None:
    path = tmp_path / "j.jsonl"
    journal.append(path, {"category": "network", "message": "line one\nline two"})

    lines = path.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    assert json.loads(lines[0])["message"] == "line one\nline two"


class _ShortWriteOs:
    """Stands in for `os` inside journal.py, capping every write so one record needs several."""

    def __init__(self, chunk: int) -> None:
        self._chunk = chunk

    def __getattr__(self, name: str) -> object:
        return getattr(os, name)

    def write(self, fd: int, data: bytes) -> int:
        return os.write(fd, data[: self._chunk])


def _append_many(path: Path, tag: str, count: int, size: int) -> None:
    # Installed inside the child, after the fork: short writes are the failure this test provokes, and the stand-in must not leak into the parent's other tests.
    journal.os = _ShortWriteOs(4096)  # type: ignore[attr-defined]
    for index in range(count):
        journal.append(path, {"category": "upstream", "message": f"{tag}-{index}-" + "x" * size})


def test_concurrent_writers_each_leave_one_intact_record(tmp_path: Path) -> None:
    """Six processes, twenty long records each, all parseable and all present at the end.

    The children cap every `os.write` at 4 KB, so each record really does take several writes — without that, Linux hands a 200 KB append to a single `write(2)` and the interleaving window never opens. With it, this covers all three mechanisms in `journal.append`: the lock, the write loop, and `O_APPEND`.
    """
    path = tmp_path / "shared.jsonl"
    writers, per_writer, size = 6, 20, 200_000

    context = multiprocessing.get_context("fork")
    processes = [
        context.Process(target=_append_many, args=(path, f"w{index}", per_writer, size))
        for index in range(writers)
    ]
    for process in processes:
        process.start()
    for process in processes:
        # A timeout, so a lock that never releases fails the test instead of hanging it.
        process.join(timeout=60)
        assert process.exitcode == 0

    records = journal.read_all(path)  # raises if any line was torn
    assert len(records) == writers * per_writer
    assert all(len(record["message"]) > size for record in records)


def _loop_config(threshold: int) -> str:
    return f'[reply]\ndefault = "keep going"\n\n[loop]\nthreshold = {threshold}\nreply = "stop and report"\n'


async def _call_with(server: object, category: str, num_messages: int | None) -> str:
    result = await server.call_tool(  # type: ignore[attr-defined]
        "turn_interrupted",
        {"category": category, "message": "boom", "num_messages": num_messages},
    )
    return "".join(block.text for block in result.content)


@pytest.mark.anyio
async def test_a_repeat_at_the_same_length_eventually_changes_the_reply(tmp_path: Path) -> None:
    server = build_server(loader_for(tmp_path, _loop_config(2)))

    assert await _call_with(server, "upstream", 40) == "keep going"
    assert await _call_with(server, "upstream", 42) == "keep going"
    # Third report, and each turn in between added only the hand-over's own two messages.
    assert await _call_with(server, "upstream", 44) == "stop and report"


@pytest.mark.anyio
async def test_progress_resets_the_streak(tmp_path: Path) -> None:
    server = build_server(loader_for(tmp_path, _loop_config(3)))

    await _call_with(server, "upstream", 40)
    await _call_with(server, "upstream", 42)
    # Eight longer: the turn in between produced far more than the hand-over's own two messages.
    assert await _call_with(server, "upstream", 50) == "keep going"
    assert await _call_with(server, "upstream", 58) == "keep going"


@pytest.mark.anyio
async def test_a_different_category_keeps_its_own_streak(tmp_path: Path) -> None:
    server = build_server(loader_for(tmp_path, _loop_config(1)))

    assert await _call_with(server, "network", 40) == "keep going"
    # A different kind of interruption is not a continuation of the previous one.
    assert await _call_with(server, "upstream", 42) == "keep going"
    assert await _call_with(server, "network", 42) == "stop and report"


@pytest.mark.anyio
async def test_without_num_messages_nothing_is_called_a_loop(tmp_path: Path) -> None:
    # No way to tell a stuck agent from a working one, so the tool must not start refusing to continue.
    server = build_server(loader_for(tmp_path, _loop_config(2)))

    for _ in range(5):
        assert await _call_with(server, "upstream", None) == "keep going"


@pytest.mark.anyio
async def test_the_default_threshold_only_watches(tmp_path: Path) -> None:
    # Detection is always on; interrupting is opt-in, which is what `threshold = 0` means.
    loader = loader_for(tmp_path, '[reply]\ndefault = "keep going"\n')
    server = build_server(loader)

    lengths = [40, 42, 44, 46, 48]
    for length in lengths:
        assert await _call_with(server, "upstream", length) == "keep going"

    records = journal.read_all(loader.load().journal_file)
    assert [r["streak"] for r in records] == [1, 2, 3, 4, 5]
    assert not any(r["looping"] for r in records)
    assert [r["num_messages"] for r in records] == lengths
    assert all(r["session"] and r["agent"] for r in records)
    # Every one of these fell through to reply.default, and the record says so.
    assert all(r["reply_source"] == "default" for r in records)


@pytest.mark.anyio
async def test_a_nonsense_threshold_is_ignored_rather_than_obeyed(tmp_path: Path) -> None:
    # `threshold = true` reads as 1 under Python's bool-is-int rule, which would interrupt on the very first report.
    server = build_server(loader_for(tmp_path, '[reply]\ndefault = "keep going"\n\n[loop]\nthreshold = true\n'))

    assert await _call_with(server, "upstream", 40) == "keep going"


@pytest.mark.anyio
async def test_a_turn_that_ran_out_of_room_is_told_to_continue_writing(tmp_path: Path) -> None:
    """The category is `max_tokens` because that is the literal ghc-api-proxy puts on the wire.

    This is a regression for a real defect: the reply was keyed on `truncated`, a spelling no sender ever produced, so every turn that hit the token limit silently fell back to `reply.default` and the model was told a network failure had occurred. config.toml is optional and gitignored, so the reply also cannot live only in that file.
    """
    server = build_server(loader_for(tmp_path))

    reply = await _call_with(server, "max_tokens", 40)
    assert reply != DEFAULT_REPLY
    assert "continue" in reply


@pytest.mark.anyio
async def test_the_first_report_is_never_the_one_refused(tmp_path: Path) -> None:
    """`threshold = 1` is what someone reaches for first, and it must not mean "refuse from the very first report"."""
    server = build_server(loader_for(tmp_path, _loop_config(1)))

    # A conversation that grows by more than the hand-over's own two messages every round is the clearest possible sign of progress.
    for length in (40, 50, 60):
        assert await _call_with(server, "upstream", length) == "keep going"

    assert await _call_with(server, "upstream", 62) == "stop and report"


@pytest.mark.anyio
async def test_a_shorter_conversation_is_a_new_baseline_not_a_stall(tmp_path: Path) -> None:
    # An auto-compaction rebuilds the message list, which is exactly what a long, repeatedly truncated task runs into.
    server = build_server(loader_for(tmp_path, _loop_config(1)))

    assert await _call_with(server, "max_tokens", 80) == DEFAULT_REPLIES_BY_CATEGORY["max_tokens"]
    assert await _call_with(server, "max_tokens", 12) == DEFAULT_REPLIES_BY_CATEGORY["max_tokens"]
    # Only then does the hand-over overhead start counting again from the new baseline.
    assert await _call_with(server, "max_tokens", 22) == DEFAULT_REPLIES_BY_CATEGORY["max_tokens"]


@pytest.mark.anyio
async def test_the_record_says_which_rule_produced_the_reply(tmp_path: Path) -> None:
    """A category the sender spells differently than the config does is otherwise invisible in the journal."""
    loader = loader_for(tmp_path, _loop_config(1))
    server = build_server(loader)

    await _call_with(server, "max_tokens", 40)  # built-in per-category reply
    await _call_with(server, "network", 40)  # nothing keyed on it: reply.default
    await _call_with(server, "network", 42)  # grew by the hand-over's own two: first no-progress repeat, threshold 1 reached
    await _call_with(server, "network", 60)  # a real jump resets the streak, so the category's own reply is back

    records = journal.read_all(loader.load().journal_file)
    assert [r["reply_source"] for r in records] == ["by_category", "default", "loop", "default"]
