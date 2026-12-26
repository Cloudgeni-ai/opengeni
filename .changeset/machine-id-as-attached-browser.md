---
"@opengeni/db": patch
---

Opening a browser with a connected machine's ID as the `deviceId` now says that the ID is a machine, names it and lists the attached browsers the caller can use. Only a caller who can use that machine is told so; any other ID is still refused with "Attached browser not found".
