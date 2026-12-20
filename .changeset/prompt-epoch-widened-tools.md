---
"@opengeni/runtime": patch
---

A release that only widens a tool's parameters (an added enum value, or a looser length, count or numeric bound) no longer rewrites the tool list a live session already sent. The session's prompt epoch keeps the tool's earlier description and parameters, since every call they allow is one the current tool accepts, and the session sees the new values at its next epoch (after compaction or a model switch). Before, any change to the parameters replaced the tool's text in place and the session's whole prompt cache was written again on its next request. Other parameter changes are sent as before.
