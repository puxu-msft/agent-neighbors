# Memory Index

- [Fine-grained git staging](git-fine-grained-staging.md) — always pathspec `git add/commit -- <paths>`, never `git add -A`; concurrent sessions share one working tree/index
- [Coordination needs expects_reply](neighbors-coordination-expects-reply.md) — to close a coordination loop with a neighbor, send with `expects_reply: true`; a bare message is absorbed without a reply
