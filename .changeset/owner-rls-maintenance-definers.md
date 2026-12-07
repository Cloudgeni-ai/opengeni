---
"@opengeni/db": patch
---

Installs whose database migration owner is subject to row security (no BYPASSRLS, as self-hosting docs describe) now receive Slack events, run document exports, enroll machines, archive and restore chats, compact chat content, clean up expired uploads and screenshots, reconcile video generations and stuck chat titles, meter warm sandboxes, keep and release agents' browsers correctly, release sandboxes of archived chats, report queue metrics, read untotalled credit balances and remove a departed member's pins and drafts. Installing a Slack team that another workspace already uses is refused there too. Production is unchanged. Maintenance routines now share one registry of what each may read and update, instead of a policy per routine on every table.
