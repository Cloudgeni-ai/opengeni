---
"@opengeni/api-router": patch
---

A Codemode call that runs for a while is no longer read again every 400 ms while its request waits for the result. Once the call executes, its outcome always comes with an event that ends the wait at once, so it is only checked every 2 seconds in case that event could not be sent. Until then, and for a call that waits for an approval, it is read every 400 ms as before. The end of the turn and a restored live connection now end the wait too.
