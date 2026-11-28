---
"@opengeni/react-native": patch
"@opengeni/react": patch
---

With `toolRows="static"`, `OpenGeniNativeSessionView` now opens a completed command that exited non-zero, so its error stays readable, and applies the setting to rows its `renderTool` callback draws. On the web and native alike, a failed custom row passed `expandable={false}` has no error body to show, so it now stays a static line too, even when its line is cut off.
