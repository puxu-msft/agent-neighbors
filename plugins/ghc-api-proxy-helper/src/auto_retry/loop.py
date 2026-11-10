"""Tracks whether the same interruption keeps coming back with nothing to show for it.

The signal is `num_messages`: the proxy reports how many messages the interrupted request carried, counted on the client's own conversation. A hand-over adds exactly two messages to that conversation by itself — the assistant turn carrying the tool call, and the user turn carrying its result — so the next report is already two longer even when absolutely nothing else happened. That overhead, not equality, is where the line sits: a report no more than two longer than the last one means the turn in between produced nothing of its own.

A larger jump means work is being done, however slowly. A smaller count means the baseline moved (an auto-compaction rebuilt the message list), which is not evidence of a stall either.

The state is per process, and the process is started per session — `pgrep` shows two PIDs for one server, but the outer one is the `uv run` wrapper, not a second server. So a streak never crosses sessions and never survives a server restart: it is a lower bound on what the client as a whole is doing. The journal carries the session id, the agent and `num_messages` on every line, so the full picture can be reconstructed after the fact. (Observed on this machine, one Claude Code version; treat it as an observation, not a contract.)
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from threading import Lock

# How much one hand-over adds to the client's conversation all by itself: the assistant turn carrying the tool call, plus the user turn carrying its result. Measured against the sender rather than assumed — ghc-api-proxy's `client_message_count` reads the client's inbound `messages`, and its own note says the count "advances by exactly two per hand-over". Two consecutive reports that differ by exactly this much therefore describe a turn that produced nothing of its own.
#
# A property of the Anthropic Messages shape the hand-over is built in, not a tunable: the sender only synthesises this block for that wire format.
HANDOVER_MESSAGES = 2


@dataclass(frozen=True, slots=True)
class Caller:
    """Who is on the other end, as far as the environment reveals.

    Both are read once per process, so within one server they are constants and the key is effectively the category alone. They are in the key defensively, for the day one process serves several callers. `CLAUDE_CODE_AGENT` is an agent *type* (`claude`, `gpt-sonnet`, …) rather than an instance id, so that day would still not tell two callers of the same type apart — a limit of what the environment offers, not an oversight.
    """

    session: str
    agent: str

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Caller:
        environ = os.environ if env is None else env
        return cls(
            session=environ.get("CLAUDE_CODE_SESSION_ID", "") or "unknown-session",
            agent=environ.get("CLAUDE_CODE_AGENT", "") or "unknown-agent",
        )


@dataclass(frozen=True, slots=True)
class Streak:
    """How many times this exact interruption has come back with no progress in between.

    A count above 1 always means progress was measurable and there was none beyond the hand-over's own two messages: anything else — a real jump, an unmeasurable call, or a conversation that got shorter — restarts the count rather than extending it.
    """

    count: int


class LoopTracker:
    """Counts consecutive no-progress repeats per (caller, category).

    Thread-safe because the MCP SDK dispatches tool calls onto a worker thread pool.
    """

    def __init__(self) -> None:
        self._lock = Lock()
        self._seen: dict[tuple[str, str, str], tuple[int | None, int]] = {}

    def record(self, caller: Caller, category: str, num_messages: int | None) -> Streak:
        key = (caller.session, caller.agent, category)
        with self._lock:
            previous = self._seen.get(key)
            count = self._next_count(previous, num_messages)
            self._seen[key] = (num_messages, count)
        return Streak(count=count)

    def _next_count(self, previous: tuple[int | None, int] | None, num_messages: int | None) -> int:
        if previous is None:
            return 1
        last_messages, last_count = previous
        if num_messages is None or last_messages is None:
            # No way to compare, so no way to call it a loop: the streak restarts rather than accumulating on unmeasurable evidence.
            return 1
        growth = num_messages - last_messages
        # Nothing beyond the hand-over's own two messages is a stall. A shorter conversation means the baseline moved — an auto-compaction rebuilds the message list, and that is exactly the situation a long, repeatedly interrupted task runs into — so it restarts the count rather than reading as the deepest stall yet.
        return last_count + 1 if 0 <= growth <= HANDOVER_MESSAGES else 1
