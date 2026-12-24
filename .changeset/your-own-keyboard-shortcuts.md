---
"@opengeni/react": minor
"@opengeni/sdk": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
---

People can choose their own keyboard shortcuts. "Customize" in the shortcut overview (⌘/ or `?`) lists every action and gives it another key, removes its key or puts the standard one back. The new key shows everywhere the old one did: the ⌘K menu, menus, tooltips, the overview and the desktop app's menu bar. A key that is already used says by what and moves only when asked, and one that belongs to the browser, the system or text editing is refused with the reason. Changes belong to the person's account, with Mac and Windows/Linux keys kept apart (`GET` and `PUT /v1/me/keyboard-shortcuts`, `getKeyboardShortcuts` and `updateKeyboardShortcuts` in the SDK); without accounts they stay in the browser. Someone who changes nothing keeps today's keys, and an embedded app always has the standard ones.
