---
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
---

People can choose their own look under Settings → Preferences → Appearance: light, dark or system mode, and a theme for each mode (a preset — Opengeni, Slate, Sand, Sage or High contrast — with their own accent, background and foreground colors from a color picker), the interface font (curated faces or a font installed on the device), and under Advanced the code font and text size. Themes can be copied and imported as a short string. Choices apply at once across the whole app through the design tokens; every combination keeps text, controls, status, error and link colors at readable contrast (custom colors are adjusted when needed and the page says so), and Reset returns to today's look, which stays the default. Signed-in people get the same look on every device: `GET` and `PUT /v1/me/appearance` (SDK `getAppearance` and `updateAppearance`) store it on their account. The React package adds `ColorPicker`, `ColorField` and the thumbnail `SwatchGroup`.
