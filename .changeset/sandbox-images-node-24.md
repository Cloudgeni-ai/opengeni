---
---

The headless sandbox image and the desktop image now run Node 24.24.0 (LTS) instead of Node 22.24.0, with the same distrusted roots (emSign) removed from Node's built-in certificate list. npm stays at 11.21.3, which is also the npm Node 24.24.0 bundles. The headless image now also ships corepack, as the desktop already did, and both images check at build time that `corepack` runs and that `node` is an LTS release.

New sandboxes get Node 24. A sandbox that keeps running, or a Modal session restored from a whole-filesystem snapshot, keeps the Node it started with until it is replaced. A workspace that comes back on the new image with native add-ons built for an older Node (such as better-sqlite3 or canvas 2) gets a `NODE_MODULE_VERSION` error until `npm rebuild` runs once; add-ons built on Node-API (such as sharp) keep working.
