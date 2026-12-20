---
---

Tests, scripts and the site gateway now use the runtime's built-in hex and base64 encoding, `RegExp.escape` and Bun's YAML parser instead of hand-written helpers. Published package sources are unchanged (only their tests and one smoke script), so no package needs a release.
