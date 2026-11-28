---
"@opengeni/react-native": minor
"@opengeni/react": patch
---

`OpenGeniReactNativeProvider` takes `toolRows="static"`, the same option as `OpenGeniProvider` on the web: every tool-call row in the native timeline (and in `OpenGeniNativeSessionView`) stays a single line that never opens, except a row that shows a failure or one that opens on its result. The default, `"expandable"`, is unchanged. `@opengeni/react/timeline-model` now exports the shared rule, `isStaticToolRow`, and the `ToolRows` type.
