---
"@opengeni/desktop": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
---

The meeting screen picker works in any Electron app that shows Opengeni's meetings, not only in the Opengeni desktop shell. `@opengeni/desktop/screen-picker` has `createScreenPicker()` and `handleScreenPickerIpc()` for the main process, and `exposeScreenPicker()` from `@opengeni/desktop/preload/screen-picker` defines `window.opengeniScreenPicker` in the preload. `getDesktopScreenPicker()` in `@opengeni/sdk/desktop-bridge` finds it, and the picker can now ask for Screen Recording and say when it changes on its own. The Opengeni desktop shell uses the same handler.
