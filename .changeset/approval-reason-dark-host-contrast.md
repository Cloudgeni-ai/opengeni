---
"@opengeni/react": patch
---

An approval card that can only be declined now shows its plain reason in the regular secondary text colour instead of the faintest one, so the card's only explanation stays readable, also in dark host themes. When the chat blends its surfaces from a host page's own background, the secondary text colours are also lightened (in dark themes) or darkened (in light ones) just enough to keep a 4.5:1 contrast on those surfaces; on the stock themes and on hosts where they already read, nothing changes, and text colours a host set itself are left as they are.
