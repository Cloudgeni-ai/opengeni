---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A turn reaches the model sooner. Listing the tools of Opengeni's own MCP server (about 0.2 s in production) used to finish before the turn's other pre-request work could start; it now runs alongside that work and is joined just before the agent is built, so the first request has exactly the same tools and a failed required list still fails the turn before any model call. `prepareTools` gains an optional `eagerToolListing: "host-joins"` mode that returns the in-flight lists on `eagerToolsListed`; without it nothing changes.
