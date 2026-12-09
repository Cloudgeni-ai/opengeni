---
"@opengeni/network": patch
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

`ws` is now 8.23.0 (was 8.21.1), which fixes GHSA-37g9-w4hg-h9qr: a peer could exhaust memory by making `ws` queue automatic pong replies without limit. This matters when these packages run on Node; under Bun, `ws` resolves to Bun's own implementation.
