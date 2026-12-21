---
"@opengeni/api-router": patch
---

App server code runs and app data sync runs no longer store a database or storage error's own text as their error, which could quote a query's SQL and values (for a sync, the records it was writing). An app server run stopped by such a failure before its code ran records "The app's server code could not run"; a sync run the database fails records "The sync stopped on a database error. Try again later." The cause is logged on the server, scrubbed. Refusals and tool errors keep their own messages.
