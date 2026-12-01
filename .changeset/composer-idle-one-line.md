---
"@opengeni/react-native": patch
---

The session composer's empty field is one line at every text size. A prompt that would wrap (at accessibility text sizes, or a long host prompt) shows on one line with an ellipsis and is also given to screen readers as the field's hint, so an idle composer on a small phone is one line plus its toolbar. At the default size the placeholder is unchanged.
