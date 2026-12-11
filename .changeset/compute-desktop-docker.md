---
---

The desktop sandbox image now ships Docker Engine with Compose and Buildx, like the headless image. A deployment with the desktop on boots the desktop image for every compute chat, so those chats could not run docker until now. The engine starts on the first docker command that needs it, as in the headless image, and nothing starts at boot. Where the desktop image runs on Modal, whose gVisor sandboxes cannot run the engine, a docker command that needs it fails within seconds with the engine's own log lines.
