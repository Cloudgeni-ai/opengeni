---
"@opengeni/db": patch
---

Grant the runtime the organization-wide large compute box count that migration 1982 added withheld (migration 1991). Large-size admission now reads one count for the whole organization under the organization lock, instead of one query per workspace, so admitting a box no longer slows down with the number of workspaces. A count that fails still admits the standard size.
