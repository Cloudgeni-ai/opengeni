---
"@opengeni/react": patch
---

Escape no longer stops a chat. Pressing Escape in or near the composer used to stop the running conversation, which was easy to do by accident; now only the Stop button stops it. Escape still closes menus, dialogs, popovers, the command list and other popups as before. The Stop button is unchanged, its tooltip now just reads "Stop", and it no longer advertises an Escape shortcut.
