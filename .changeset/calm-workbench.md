---
"@opengeni/react": patch
---

A calm workbench for the web and desktop app (the new `workbench` session UI feature, on in the app and companion presets and off for embeds, which keep today's layout):

- The chat header's right side is Share, Panel and ⋯. Share holds who can see the chat, Copy link and Share link; model, machine and Find (still ⌘F) are in ⋯. The header shows no run status; the sidebar, conversation and composer do.
- Chats side by side: "Open to the side" (⌥-click) in a chat's menu, or drag a chat from the sidebar onto the right half. The side pane resizes, swaps sides and closes, its header is just the title, ⋯ and ×, and the layout is remembered on this device. Shortcuts act on the pane last worked in. Beside an app, any chat can be picked; the app's tools and live edits still attach only to its own chats.
- The session panel shows one tool at a time: an empty panel lists the tools with their shortcuts (⌥⌘1 – ⌥⌘9), and an open tool shows only its name to switch, maximize and one close, which closes the tool and hides the panel.
- A Details tool in the session panel shows the chat's machine, repositories, instructions, knowledge, connections and usage left (the subscription's when the chat runs on one, else the allowance or the organization's credit), plus how much of the context window is used, by part, and where it compacts, and opens the context inspector.
