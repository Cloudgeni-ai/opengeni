---
"@opengeni/sdk": minor
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A person can delete an ordinary published file or image from Artifacts, and with `client.deleteFile`. Its row and its stored copy are removed for good (migration 2218). Delete appears once a later release grants the API the new database routine. Only the owner deletes an Only me file, and a shared file follows the same rule as a shared document. A file that a chat, document or Knowledge entry still uses is kept, and the person is told why. A chat that links to a deleted file says that it was deleted. The SDK now passes on why a file can't be read, so a person also sees "This file is private" for someone else's Only me file.
