---
"@opengeni/browserd": patch
---

Typing with mode "keys" now sends key events at least 15 ms apart, Shift included. Remote-desktop viewers forward each key at once, and a remote side such as QEMU's VNC server takes one key event per 10 ms and drops events past its queue limit, so long typed lines arrived late and with characters missing.
