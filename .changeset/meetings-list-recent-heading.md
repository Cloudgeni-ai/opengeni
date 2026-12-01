---
"@opengeni/react-native": patch
---

`MeetingsList` shows its "Recent" heading only over listed meetings, not while the first page loads or over an empty or failed list (its own or the host's `renderEmpty` / `renderError`).
