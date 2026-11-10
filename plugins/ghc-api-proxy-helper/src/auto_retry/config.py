"""Runtime configuration: an optional `config.toml`, re-read whenever it changes on disk.

Everything lives in the file; the environment only carries overrides and the pointer to the file itself, because `${CLAUDE_PLUGIN_ROOT}` is substituted by Claude Code when it reads `.mcp.json` and is the one moment the plugin's own location is known for certain.
"""

from __future__ import annotations

import logging
import os
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from string import Template
from threading import Lock
from typing import Any

logger = logging.getLogger(__name__)

# The exact sentence the agent is supposed to act on. It matches the wording the user's rules use for a network-interrupted agent (`always-resume-agents-for-network-issue`), so the reply reads like the instruction the agent already knows.
DEFAULT_REPLY = "network issue occurred, please continue"

# Built-in per-category replies. They live in code rather than only in `config.toml` because that file is optional and untracked: a checkout without one must still tell a turn that ran out of room to continue writing rather than to retry a network failure it never had. `config.toml` overrides any of them by key.
#
# The key is `max_tokens` because that is the literal the sender puts on the wire: for an ending that is not an error, ghc-api-proxy sets `category = stop_reason` verbatim (`app/pipeline/hand_over.py`), and its `hand_over_stop_reasons` defaults to `["max_tokens"]`. The vocabulary here is not ours to name — the sender's bytes decide it, and a key nobody sends is worse than no key at all: it reads as covered while every such turn silently falls back to `reply.default`. That is exactly what happened with the earlier spelling `truncated`, which no sender ever produced.
DEFAULT_REPLIES_BY_CATEGORY = {
    "max_tokens": "the previous response hit the output token limit, please continue from where it stopped",
}

# Used when the same interruption keeps coming back with no progress. Only ever sent if `loop.threshold` is set above zero.
DEFAULT_LOOP_REPLY = "this interruption keeps repeating and the conversation is not moving; stop and report it instead of continuing"

DEFAULT_JOURNAL_RELPATH = "data/auto-retry.jsonl"

CONFIG_FILENAME = "config.toml"

# src/auto_retry/config.py -> src/auto_retry -> src -> plugin root. Only used when neither AUTO_RETRY_CONFIG nor CLAUDE_PLUGIN_ROOT is set, i.e. when the package is run straight out of this checkout.
_CHECKOUT_ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True, slots=True)
class Config:
    """One resolved snapshot of the configuration."""

    journal_file: Path
    reply: str
    reply_by_category: Mapping[str, str] = field(default_factory=dict)
    # 0 disables interruption entirely: repeats are still counted and journalled, the reply just never changes.
    loop_threshold: int = 0
    loop_reply: str = DEFAULT_LOOP_REPLY

    def reply_for(self, category: str) -> str:
        """The reply for one category, falling back to the general one."""
        return self.reply_by_category.get(category, self.reply)


class ConfigLoader:
    """Hands out the current configuration, re-parsing `config.toml` only when the file changed.

    The server is a long-lived process, so reading the file per call is what makes an edit take effect without restarting Claude Code. The stat-based stamp keeps that to one `stat()` per call.

    Calls arrive on several threads: the MCP SDK dispatches a synchronous tool function through `anyio.to_thread.run_sync`, so concurrent `turn_interrupted` calls land on different workers. Hence the lock — without it the stamp and the snapshot can be stored by halves, and a new stamp paired with an older snapshot would ignore that edit until the file changes again.
    """

    def __init__(self, env: Mapping[str, str] | None = None) -> None:
        self._env: Mapping[str, str] = os.environ if env is None else env
        self._path = _config_path(self._env)
        self._lock = Lock()
        self._stamp: object = _MISSING
        self._cached: Config | None = None

    @property
    def path(self) -> Path:
        """Where the configuration is read from, whether or not the file exists."""
        return self._path

    def load(self) -> Config:
        with self._lock:
            # Stat first, read second: if the file changes in between, the stamp stored is the older one, so the next call re-reads. The other order would cache stale content indefinitely.
            stamp = _stamp_of(self._path)
            cached = self._cached
            if cached is not None and stamp == self._stamp:
                return cached

            config = self._read_or_keep(fallback=cached)
            # The stamp is recorded even for an unreadable file, so a broken config is reported once per edit rather than once per call.
            self._stamp, self._cached = stamp, config
            return config

    def _read_or_keep(self, *, fallback: Config | None) -> Config:
        try:
            with self._path.open("rb") as handle:
                document: Mapping[str, Any] = tomllib.load(handle)
        except FileNotFoundError:
            # The file is genuinely optional: with no config at all the built-in defaults are the intended behaviour.
            document = {}
        except (OSError, tomllib.TOMLDecodeError):
            # Not propagated: a broken config must not turn every upstream error into a failed tool call, which is the one outcome this server exists to prevent. The traceback reaches the client's MCP log through stderr, and the last good snapshot keeps serving until the file is fixed.
            logger.exception("could not read %s; keeping the previous configuration", self._path)
            if fallback is not None:
                return fallback
            document = {}
        return _build(document, base_dir=self._path.parent, env=self._env)


def _config_path(env: Mapping[str, str]) -> Path:
    explicit = env.get("AUTO_RETRY_CONFIG", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    plugin_root = env.get("CLAUDE_PLUGIN_ROOT", "").strip()
    root = Path(plugin_root).expanduser() if plugin_root else _CHECKOUT_ROOT
    return root / CONFIG_FILENAME


def _stamp_of(path: Path) -> object:
    try:
        stat = path.stat()
    except OSError:
        return _MISSING
    return (stat.st_mtime_ns, stat.st_size, stat.st_ino)


def _build(document: Mapping[str, Any], *, base_dir: Path, env: Mapping[str, str]) -> Config:
    journal = _table(document, "journal")
    reply = _table(document, "reply")
    loop = _table(document, "loop")
    return Config(
        journal_file=_journal_file(journal, base_dir=base_dir, env=env),
        reply=_reply(reply, env=env),
        reply_by_category=_reply_by_category(reply),
        loop_threshold=_loop_threshold(loop),
        loop_reply=_string(loop, "reply", "loop.reply") or DEFAULT_LOOP_REPLY,
    )


def _loop_threshold(loop: Mapping[str, Any]) -> int:
    value = loop.get("threshold")
    if value is None:
        return 0
    # `bool` is an `int` subclass, and `threshold = true` is a mistake worth naming rather than reading as 1.
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        logger.warning("ignoring loop.threshold: expected a non-negative integer, got %r", value)
        return 0
    return value


def _journal_file(journal: Mapping[str, Any], *, base_dir: Path, env: Mapping[str, str]) -> Path:
    override = env.get("AUTO_RETRY_LOG_FILE", "").strip()
    configured = _string(journal, "file", "journal.file")
    expanded = _expand(override or configured, env, label="journal.file")
    path = Path(expanded or DEFAULT_JOURNAL_RELPATH).expanduser()
    # A relative path is read as relative to the config file, so the shipped default lands inside the plugin no matter where the server was started from.
    return path if path.is_absolute() else base_dir / path


def _expand(value: str, env: Mapping[str, str], *, label: str) -> str:
    """Substitute `$VAR` / `${VAR}` from the environment; `$$` is a literal `$`.

    Claude Code's own variables are the reason this exists: it exports `CLAUDE_PLUGIN_DATA` (the data directory it keeps for this plugin) and `CLAUDE_PLUGIN_ROOT` (the plugin's code directory) to a plugin's MCP server, which is how a path in `config.toml` reaches either without hard-coding an absolute path. The shipped default uses the former.
    """
    if "$" not in value:
        return value
    template = Template(value)
    if not template.is_valid():
        # A malformed pattern such as `${}` or an unclosed `${VAR`. It has to be caught here: `substitute` would raise ValueError, and nothing between this function and the tool result catches that — the call would fail outright, which is the one outcome this server exists to prevent. `get_identifiers()` does not raise for these; only `is_valid()` reports them.
        logger.warning("ignoring %s: %r is not a valid pattern", label, value)
        return ""
    missing = sorted(name for name in template.get_identifiers() if name not in env)
    if missing:
        # Substituting an unset variable with "" would silently retarget the write — `${CLAUDE_PLUGIN_DATA}/x.jsonl` would become `/x.jsonl`, at the filesystem root. The fallback instead lands beside the config file; that is not where the unexpanded path pointed, so the warning above is the only thing that says so, and the shipped config's `.gitignore` covers it.
        logger.warning("ignoring %s: %s is not set in the environment", label, ", ".join(missing))
        return ""
    return template.substitute(env)


def _reply(reply: Mapping[str, Any], *, env: Mapping[str, str]) -> str:
    # An empty value is treated as unset: an empty tool result would tell the agent nothing.
    override = env.get("AUTO_RETRY_REPLY", "").strip()
    return override or _string(reply, "default", "reply.default") or DEFAULT_REPLY


def _reply_by_category(reply: Mapping[str, Any]) -> dict[str, str]:
    table = _table(reply, "by_category")
    # The file's entries sit on top of the built-in ones, key by key: an operator overrides `max_tokens` by naming it, and never loses it by omission.
    replies: dict[str, str] = dict(DEFAULT_REPLIES_BY_CATEGORY)
    for category, value in table.items():
        if isinstance(value, str) and value.strip():
            replies[category] = value.strip()
        else:
            logger.warning("ignoring reply.by_category.%s: expected a non-empty string", category)
    return replies


def _table(document: Mapping[str, Any], key: str) -> Mapping[str, Any]:
    value = document.get(key, {})
    if isinstance(value, Mapping):
        return value
    logger.warning("ignoring %s: expected a table, got %s", key, type(value).__name__)
    return {}


def _string(table: Mapping[str, Any], key: str, label: str) -> str:
    value = table.get(key)
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    logger.warning("ignoring %s: expected a string, got %s", label, type(value).__name__)
    return ""


class _Missing:
    """Marks "the file was not there", distinct from any real stat stamp."""

    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return "<missing>"


_MISSING = _Missing()
