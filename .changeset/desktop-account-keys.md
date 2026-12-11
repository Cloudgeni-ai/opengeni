---
"@opengeni/react": patch
---

⌥⌘1 – ⌥⌘9 (Ctrl+Alt+1 – 9) switch accounts in the desktop app again, inside chats too. The workspace panel's tools no longer take these keys: they open from the panel's list, and the shortcut sheet drops "Panel tool 1 to 9". `WorkspaceDock` and `SandboxWorkspace` keep their optional `toolShortcut` and `toolRequest` props. A test now fails when any page shortcut equals a desktop menu bar key.
