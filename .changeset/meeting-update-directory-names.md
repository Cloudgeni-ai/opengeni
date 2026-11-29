---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

`meeting_update` links a speaker named with a plain `name` to the one person in the meeting workspace's people directory with exactly that name (ignoring case and spacing, found by `recordingPeopleNamed`); with no match or several, it stays a plain name. Only the person who recorded a meeting may pass `visibility`, even the visibility it already has (`not_owner`). A name, sharing or speaker that is already as asked is not written again, and a call that changes nothing answers `updated: false`.
