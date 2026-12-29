---
"@opengeni/runtime": patch
---

A call to a Windows machine is no longer refused as expired when it is sent within about a second of its delivery token. The elapsed clock of Windows moves in steps of up to 16 ms, some of them late on a busy machine, and the offset a call carries now allows for that.
