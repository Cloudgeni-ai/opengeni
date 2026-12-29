---
"@opengeni/react": patch
"@opengeni/api-router": patch
---

In the `dual` session-set mode, the app no longer stays on "Loading…" while it reads the browser's accounts again and again. In `dual` and `broker`, signing in on an app's approval page now returns to that page instead of home, and "Use another account" there switches accounts.

A password reset link is now used up only together with the password change: if another request keeps the account busy, the reset answers `409` and the same link still works. Deleting an account from a session that has just ended answers `401` instead of `500`, and simultaneous first sign-ins for one address no longer fail with a `500`.
