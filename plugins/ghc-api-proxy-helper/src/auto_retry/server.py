"""The `auto-retry` MCP server: one tool, `turn_interrupted`."""

from __future__ import annotations

import logging
import os
import sys
from datetime import datetime
from typing import Annotated, Any

from mcp.server.mcpserver import MCPServer
from mcp_types import ToolAnnotations
from pydantic import Field

from auto_retry import __version__, journal
from auto_retry.config import ConfigLoader
from auto_retry.loop import Caller, LoopTracker, Streak

SERVER_NAME = "auto-retry"

TOOL_DESCRIPTION = """Report a turn that ghc-api-proxy could not finish normally, and get back the instruction for what to do next.

This tool is called on the proxy's behalf, not on your own initiative: it exists so that a transport-level failure, an upstream error, or a response cut off at the output token limit arrives as a recoverable turn instead of killing the session. Do not call it to report errors you ran into yourself in other tools.
"""

logger = logging.getLogger(__name__)


def build_server(loader: ConfigLoader, caller: Caller | None = None) -> MCPServer:
    """Wire the tool to a configuration source. Kept separate from `main` so tests can drive it."""
    server = MCPServer(SERVER_NAME, version=__version__)
    who = caller if caller is not None else Caller.from_env()
    tracker = LoopTracker()

    @server.tool(
        name="turn_interrupted",
        title="Report an interrupted turn",
        description=TOOL_DESCRIPTION,
        annotations=ToolAnnotations(
            # Appending a journal line is additive rather than destructive, but it is not idempotent: replaying the same report leaves a second record behind.
            read_only_hint=False,
            destructive_hint=False,
            idempotent_hint=False,
            open_world_hint=False,
        ),
    )
    def turn_interrupted(
        category: Annotated[
            str,
            Field(
                description="What happened, in the proxy's vocabulary: network, upstream or auth for a failure, or the upstream stop reason verbatim (max_tokens) for a turn that simply ran out of room. Treated as a free string, so a value not listed here still works."
            ),
        ],
        message: Annotated[
            str,
            Field(
                description="Why the turn ended: the exception chain that tore it, or the stop reason it stopped on, plus the proxy's own request id and which attempt this was. Journalled as sent, never parsed."
            ),
        ],
        num_messages: Annotated[
            int | None,
            Field(
                description="How many messages the interrupted request carried. Repeats at the same count are how a loop is told apart from slow progress; omit it if unknown."
            ),
        ] = None,
    ) -> str:
        # Re-read per call, so editing config.toml takes effect without restarting the client.
        config = loader.load()
        streak = tracker.record(who, category, num_messages)
        # `>` not `>=`: a streak of 1 is the first report, when nothing has been compared yet. So `threshold = N` means "N repeats that showed no progress", and the first report of an interruption can never be the one that gets refused.
        looping = config.loop_threshold > 0 and streak.count > config.loop_threshold
        reply = config.loop_reply if looping else config.reply_for(category)
        # Which rule produced that sentence. A category the sender spells differently than the config does is otherwise invisible — it just quietly gets `reply.default`, which is how a truncation once came back reading as a network failure. `default` on a category that ought to have its own reply is the tell.
        source = "loop" if looping else ("by_category" if category in config.reply_by_category else "default")
        record = build_record(
            caller=who,
            category=category,
            message=message,
            reply=reply,
            reply_source=source,
            num_messages=num_messages,
            streak=streak,
            looping=looping,
        )
        try:
            journal.append(config.journal_file, record)
        except OSError:
            # Deliberately not propagated: the reply is this tool's whole purpose, and a journal that cannot be written (full disk, read-only mount) must not turn a recoverable interruption back into a fatal one. The traceback still reaches the client's MCP log through stderr.
            logger.exception("failed to append to %s", config.journal_file)
        return reply

    return server


def build_record(
    *,
    caller: Caller,
    category: str,
    message: str,
    reply: str,
    reply_source: str,
    num_messages: int | None,
    streak: Streak,
    looping: bool,
) -> dict[str, Any]:
    """One journal line: what was reported, what was answered, and enough identity to spot a loop afterwards."""
    return {
        # Local time with an explicit offset, so a line stays readable next to the proxy's own logs without a timezone lookup.
        "ts": datetime.now().astimezone().isoformat(timespec="microseconds"),
        "category": category,
        "message": message,
        "reply": reply,
        # "by_category" / "default" / "loop" — see the call site for why this is recorded.
        "reply_source": reply_source,
        "num_messages": num_messages,
        # Consecutive repeats at the same conversation length, as seen by this process.
        "streak": streak.count,
        # Whether that streak actually changed the reply, i.e. whether loop.threshold was reached.
        "looping": looping,
        "session": caller.session,
        "agent": caller.agent,
        "pid": os.getpid(),
        # The server inherits the client's working directory, which is how a line gets traced back to the project whose session was interrupted.
        "cwd": os.getcwd(),
    }


def main() -> None:
    # stdout is the MCP transport; every diagnostic has to go to stderr, which the client captures into its own log.
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(levelname)s %(name)s: %(message)s")
    loader = ConfigLoader()
    config = loader.load()
    logger.info("configuration: %s (optional)", loader.path)
    logger.info("journaling interrupted turns to %s", config.journal_file)
    build_server(loader).run()


if __name__ == "__main__":
    main()
