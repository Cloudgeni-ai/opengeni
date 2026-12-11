---
"@opengeni/runtime": patch
---

A tool search no longer fails the turn when the tool set is replaced while it waits for meaning ranking or the decision model. On a first turn, MCP servers finishing preparation replaced the tool set mid-search, which cleared the keyword index the search was about to use and ended the turn with "undefined is not an object (evaluating 'this.searchIndex.rank')". The runtime's tool catalog (tools, searchable names and its indexes) is now one immutable snapshot that a refresh replaces whole, and a search ranks against the snapshot it started on. Chosen tools are still checked against the current catalog before they are disclosed.
