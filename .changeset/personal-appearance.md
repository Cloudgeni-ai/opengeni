---
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
"opengeni-web": minor
---

People can choose their own look under Settings → Preferences → Appearance: light, dark or system, a color palette (Default, High contrast, Slate, Sand, Sage), an accent color (presets or a custom color), and behind Customize the interface font, code font and text size. Choices apply at once across the whole app through the design tokens, every combination keeps text and controls at readable contrast (custom colors are adjusted when needed), and Reset returns to today's look, which stays the default. Signed-in people get the same look on every device: `GET` and `PUT /v1/me/appearance` (SDK `getAppearance` and `updateAppearance`) store it on their account.
