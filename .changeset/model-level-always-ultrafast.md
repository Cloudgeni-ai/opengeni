---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A host-defined model level can now always run Ultrafast: `ModelLevel.ultrafast: "always"`. Such a level runs Ultrafast whenever the catalog says its model can, and runs at standard speed when it can't. It looks like any plain level, with no hold gesture, hint, «Turn on Ultrafast» action, cost or Ultrafast mark. Picking it sets Ultrafast on web and React Native, and so does a new chat that starts on it. A chat on its model and effort shows as that level at either speed. `ultrafast: true` keeps the press-and-hold behaviour. `ModelLevelState` gains `latencyMode`, the speed picking the level runs.
