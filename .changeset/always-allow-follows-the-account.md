---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

"Always allow" for a tool in an app now belongs to the account it was chosen for. It keeps working when that account's sign-in is renewed or moves to another integration backend, and the app asks once more after the connection is signed in to a different account.
