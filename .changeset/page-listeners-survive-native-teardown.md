---
"@opengeni/react": patch
---

A React Native screen that uses the hooks, such as `MeetingsList`, no longer throws "Property 'document' doesn't exist" when the host takes the native environment down before the screen unmounts, as on sign-out.
