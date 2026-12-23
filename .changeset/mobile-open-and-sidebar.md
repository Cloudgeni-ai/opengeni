---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A conversation paused with `enabled: false` (a phone app in the background) and resumed after many new events now opens at the latest messages instead of replaying every event since it was paused; the ones in between load on scrolling up. The native timeline lands on the newest message when its whole window is replaced. `SessionRowList` and `SessionRow` in `@opengeni/react-native/timeline` take `variant="plain"` for a sidebar list without hairlines; the default is unchanged.
