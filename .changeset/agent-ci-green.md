---
---

When the agent stops, it now waits up to 2 seconds for the server to confirm it has the going-offline notice before closing the connection. Before, closing right after sending could lose the notice on Windows. A desktop stream no longer sends its first screen twice: right after the first frame it captured and sent the same screen again at once, and the next frame now follows one interval later. Agent CI builds the pinned macOS computer-use worker in its own job and keeps that build between runs.
