---
"@opengeni/api-router": patch
---

A slow viewer of a proxied browser or computer stream is no longer disconnected when its socket falls behind. The frame proxy pauses reading the upstream while the viewer's socket is backpressured and resumes when it drains, so TCP backpressure reaches the producer. A frame the viewer's socket drops still ends the stream.
