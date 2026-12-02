---
"@opengeni/react": patch
---

Re-negotiating the same chat's sandbox (each turn or provision edge, a retry) now re-attaches the page's viewer by its id, which refreshes that same holder, instead of deleting it and attaching a new one. That removes one `DELETE /viewers/:id` per re-negotiation, and the chat's viewer count no longer drops to zero under the people watching it. The holder is still released when the page leaves the chat, unmounts, is hidden, or no longer wants a live plane; an attach still in flight is released at once as before; and a refused re-attach releases the earlier holder.
