---
"@opengeni/sdk": minor
"@opengeni/desktop": minor
"@opengeni/react": minor
---

Pick a window or screen to add to a meeting. In a desktop app built on the Opengeni desktop kit, Add image on the live recorder and on a recording meeting's page opens a list of the windows and screens on the computer, each with a small picture; clicking one adds a screenshot of it at that moment. The app's own window stays where it is, so a window behind it can be picked too, and Choose a file still adds a picture from the computer. On macOS a picked window carries its app, title, text and a browser's page address, as the screenshot shortcut's capture does. The desktop bridge gains the `screenPicker` capability, with `screenPicker.sources()` and `screenPicker.capture(id)`.
