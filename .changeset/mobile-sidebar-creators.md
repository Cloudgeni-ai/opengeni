---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Native session lists can show who started each chat: pass `creatorOf` to `SessionRowList`, from the new `useSessionCreators`. Loading older messages no longer moves the messages being read by a few points.
