---
---

The headless sandbox and desktop images now retry, and finally fail, their first package step when the Debian security index fails to download, so an image is never built, or cached, without the base-package security upgrades.
