---
"@opengeni/react-native": patch
---

An approval card on the native session screen is now as tall as its review. Its rows scroll only when the card would not fit between the chat header and the composer (keyboard included), and its title and buttons stay in view. Before, the rows were capped by a share of the window height, so a five-row card scrolled even when the chat above it was empty. A floating `SessionComposer` is now never taller than its container, and content passed as `above` gives up height first.
