---
"@opengeni/react": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
---

Inline HTML visuals in chat no longer turn into an empty white panel.

- When a turn finished, the chat moved the answer below its work summary. Moving an iframe makes the browser load it again in a new window, and the frame host's second `ready` went unanswered, so the frame stayed on the empty frame host page. The embedder now sends the HTML to each new window the frame gets, never twice to the same window, so a page the HTML navigated to still never receives it.
- The app tool bridge works again in such a re-created frame: each new window gets its own bridge and the old one's ports are closed. A page the frame navigated to in the same window still gets none.
- The frame host page takes either color scheme, so an empty frame shows the app's background instead of an opaque white sheet in dark mode.
- A visual whose script throws or whose script fails to load (for example a CDN library), and that shows nothing, now shows "Couldn't load this preview." with Retry as its one action instead of a blank frame. It clears if the visual draws something later. A re-created frame whose frame host no longer answers shows Retry too.
