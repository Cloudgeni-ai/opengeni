---
"@opengeni/api-router": patch
---

`meeting_update` links a speaker named with a plain `name` to the one person in the meeting workspace's people directory with that name (ignoring case and spacing); with no match or several, it stays a plain name. Only the person who recorded a meeting may pass `visibility`, even the visibility it already has (`not_owner`), and a call that changes nothing answers `updated: false`.
