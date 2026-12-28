---
"@opengeni/sdk": patch
"@opengeni/react": patch
---

An event stream whose `beforeLive` keeps failing now backs off and stops at `maxReconnectAttempts` instead of retrying forever. In React, `useRig` no longer shows the previous rig's saving state or error after `rigId` changes, and a goal action kept from an earlier conversation is no longer judged against the goal of the one open now.
