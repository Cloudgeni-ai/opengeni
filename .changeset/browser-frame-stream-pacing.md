---
"@opengeni/browserd": patch
---

The live browser view gets about ten frames a second again instead of about five. The frame stream waited a full 100 ms after each capture finished, and skipped a round whenever its own last frame was under 100 ms old, so a capture that took about 100 ms halved the rate. The period now runs from when the last round started, and only a frame from elsewhere (such as the refresh after an action) skips a round.
