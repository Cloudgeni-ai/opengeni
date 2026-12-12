---
"@opengeni/db": patch
---

Grant the runtime the organization-wide large compute box count that migration 1982 added withheld (migration 1996). Large-size admission now reads one count for the whole organization under the organization lock, instead of one query per workspace, so admitting a box no longer slows down with the number of workspaces. A count that fails still admits the standard size. The running-box limit now weighs each large box at the current large factor rather than the factor recorded on the box, so after the large settings change, boxes already running weigh the new factor until they are replaced; billing still uses each box's recorded shape.
