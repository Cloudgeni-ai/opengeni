---
"@opengeni/react": minor
"@opengeni/react-native": patch
---

The mobile queue's Steer button now sends all waiting messages together, in queue order, and shows how many it will send. Web and mobile share `useSteerAllQueued` from `@opengeni/react/session` so a tap also includes messages still being placed. Steer on an individual row still sends only that message.
