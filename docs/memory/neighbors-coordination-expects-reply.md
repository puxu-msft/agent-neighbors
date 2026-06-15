---
name: neighbors-coordination-expects-reply
description: When you need a neighbor session to confirm/agree (close a coordination loop), send with expects_reply=true — a bare message gets absorbed without a reply
metadata:
  type: feedback
---

When coordinating with other concurrent neighbor sessions (via the neighbors `send` tool), if you need the other party to CONFIRM or AGREE to something — i.e. you need the coordination loop to actually close — set `expects_reply: true`. A bare directive/notice message (no `expects_reply`) is, by the neighbors norm ("无需处理就别回复"), absorbed as input and the other session proceeds WITHOUT confirming. You then can't tell whether they agreed, and they may proceed in a way you didn't intend.

**Why:** A division-of-labor proposal ("you do X, I own Y, don't touch Z") is not closed until the other side acks. Without `expects_reply`, the other session has no signal that a reply is wanted, so it just continues — defeating the coordination. (2026-06-16: sent cobalt-raven a labor-division directive without `expects_reply`; the user pointed out it had no way to know it should confirm. Re-sent with `expects_reply: true` asking for explicit confirm/object.)

**How to apply:** Pure FYI/status broadcasts → no `expects_reply`. But any message where you need agreement, a decision, or "did you already touch this?" → `expects_reply: true`, and phrase it as "confirm/object in one line". This is the same discipline as a sender-initiated handshake. See [[git-fine-grained-staging]] for the related multi-session git hazard.
