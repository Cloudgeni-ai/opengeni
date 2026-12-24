---
"@opengeni/react-native": patch
---

The phone app uses the web app's current colours again, in light and dark. The web got a sharper palette in November, but the phone kept the old one: dark mode was a lighter grey, text was fainter, and the main buttons were a faint green instead of black, or white in dark mode. A test now fails when the two drift apart.
