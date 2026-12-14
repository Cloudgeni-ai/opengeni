---
"@opengeni/browserd": patch
---

Chats of different workspaces that use one computer no longer get in each other's way.

- Foreground input on a person's desktop (Windows and macOS) now takes one lease per desktop, held from bringing the window forward until the foreground is given back. Each workspace's controller runs in its own process, and before this only calls within one process waited for each other. Two chats typing into one Windows desktop could front each other's windows in between, so keystrokes meant for one window reached the other. The lease is a named mutex on Windows and a file lock on macOS, so the operating system frees it if its holder exits. Reads, background input and isolated Linux desktops stay parallel.
- A Chrome tab that controllers of two workspaces both use keeps its debugger attachment until the last of them releases it. The extension has one attachment per tab, and before this either controller's release ended it for both. The agent, which relays every controller's requests, now records each controller's hold, and releases a tab for a controller that ended without releasing it. A dialog on a tab another controller still debugs is not hidden for a moment, since Chrome would keep it open.
