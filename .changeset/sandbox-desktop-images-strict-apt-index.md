---
---

The headless sandbox and desktop images now fail and retry their first package step when any Debian package index fails to download, so an image is never built, or cached, without the base-package security upgrades.
