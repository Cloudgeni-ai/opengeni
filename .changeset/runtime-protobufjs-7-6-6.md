---
"@opengeni/runtime": patch
---

`protobufjs` is now 7.6.6, which fixes two decoder vulnerabilities (GHSA-85hq-9rm8-3w8q, GHSA-vr58-973w-rrxh). The Modal command router's Start encoding keeps its identity `protobufjs@7.6.5`: 7.6.6 encodes the same bytes, so command fingerprints recorded before the upgrade still match.
