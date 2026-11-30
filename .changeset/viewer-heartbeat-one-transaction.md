---
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

A viewer attach whose caller went away by the time its holder exists (it cold-started the box, or the tab closed during stream setup) now releases that holder and answers 499, so the box can stop instead of staying warm until the viewer timeout.

A viewer heartbeat now reads the chat's sandbox group, touches its holder and renews the lease in one database transaction, and takes the renewed lease from that write instead of reading it again (before: a full chat read, the heartbeat and a lease reread). A viewer attach that waits for a box another holder is still starting reads the lease every 100 ms for the first 10 seconds, where most starts finish, then once a second, and stops as soon as its request goes away, releasing its holder; requests that join a starting box through file and terminal operations read every 250 ms for the first 10 seconds, then once a second. `attachViewer` in the SDK takes an optional `signal`, and the session capabilities hook passes it, so switching chats or closing the panel frees a viewer still waiting on a starting box. Viewer refusals a wait can lift (a computer limit) are now retryable and name when to retry in `details.retryAfterSeconds` and `Retry-After`, as the sandbox route's compute refusals do; an exhausted monthly warm allowance names no retry time.
