---
"@opengeni/db": patch
"@opengeni/runtime": patch
---

A turn handed to a new worker attempt no longer loses tools or queued Code Mode calls on the way.

- A best-effort MCP server call cancelled by its own caller (worker shutdown, Pause or an attempt fence) is rethrown instead of being reported as "This tool is unavailable for the rest of this turn". The call settles as cancelled or outcome-unknown, so the model and Code Mode programs are told to inspect state rather than to stop using a tool that still works.
- A durable Code Mode operation that the previous attempt queued but never prepared (no effect digest bound yet, no review) is adopted by the recovering attempt and prepared there, as `docs/tool-approvals.md` describes. Before, every such call was cancelled as `approval_stale` ("The tool or account changed") on recovery. Operations that already have a bound digest or a linked review keep the existing stale check.
