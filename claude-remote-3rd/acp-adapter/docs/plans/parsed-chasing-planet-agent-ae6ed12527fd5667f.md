# Adversarial review — gap-8 rewind/fork-by-message plan

Verified against ACP @agentclientprotocol/sdk@1.0.0, @anthropic-ai/claude-agent-sdk@0.3.186,
refs/claude-agent-acp/src/acp-agent.ts, and our src/. Verdicts below.

## Verdict summary
1. Two-natures — SOUND (all 3 ACP requests carry no message point).
2. SDK levers — MOSTLY SOUND, ONE SEMANTIC ERROR: resumeSessionAt is a resume *window*, not truncation.
3. Map-lift — SOUND (set-only, never cleared/reassigned).
4. Client messageId — SOUND for assistant; map has NO user-ids → file-rewind doubly blocked.
5. Replay oracle — UNDERSPECIFIED (two different engines; new parity surface, not "free").
6. Identity R1 — plan's "unattainable" framing WRONG; unification IS achievable via Options.sessionId on first prompt.
7. Capability flip — SOUND (handlers independently guarded; no list/delete/close obligation).
8. Concurrency R4 — UNDERSPECIFIED (shared map concurrent-write not addressed).
9. Misc — name/error/strip all SOUND.

(full evidence in the relayed report)
