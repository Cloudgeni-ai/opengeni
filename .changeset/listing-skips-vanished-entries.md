---
"@opengeni/runtime": patch
---

A turn no longer fails at start when a file in the workspace disappears while the sandbox is being prepared. On a box shared by several chats, Git's short-lived `.gitconfig.lock` could vanish while the machine agent listed `/workspace`, and the listing then failed as "not found", which failed the whole turn. Turn setup now treats a not-found listing as "nothing to record" and lets the folders be created as usual, so this works with any machine agent. Once their machine agent updates, a listing also leaves out an entry that disappears while it lists a directory; the directory that was asked for still reports when it is missing.
