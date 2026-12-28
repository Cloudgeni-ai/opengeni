---
"@opengeni/db": patch
"@opengeni/sdk": minor
---

`listWorkspaces()` now follows the bounded workspace pages instead of asking for the whole list in one request, and returns every workspace the caller belongs to, newest first (before, a signed-in person's list stopped at 100). An older API that answers with its complete array still works, also in the middle of a rolling update. Listing an organization's workspaces a page at a time now reads only that page (migration 2149).
