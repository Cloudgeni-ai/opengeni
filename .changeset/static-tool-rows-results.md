---
"@opengeni/react": patch
---

With `toolRows="static"`, a tool-call row its renderer opens by default (a generated image, a published file and its download) keeps showing its result, and other static rows stay closed even when a timeline search or screenshot tooling would open them, so their header keeps its preview, thumbnail and chip.
