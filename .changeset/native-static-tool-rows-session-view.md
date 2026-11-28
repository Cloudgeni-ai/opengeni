---
"@opengeni/react-native": patch
---

With `toolRows="static"`, `OpenGeniNativeSessionView` now opens a completed command that exited non-zero, so its error stays readable, and applies the setting to rows its `renderTool` callback draws.
