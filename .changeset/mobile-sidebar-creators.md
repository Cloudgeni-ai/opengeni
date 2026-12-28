---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Native session lists can show who started each chat: pass `creatorOf` to `SessionRowList`, from the new `useSessionCreators`. `plain` rows are at least 44 points high. Loading older messages no longer moves the messages being read by a few points.
