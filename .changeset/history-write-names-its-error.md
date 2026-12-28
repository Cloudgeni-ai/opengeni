---
"@opengeni/worker-bundle": patch
---

When saving a turn's conversation history fails, the worker's log line "session history persistence failed" now says what stopped it: the class of the error, the database's error code and whether the database connection was lost. Before, an outdated attempt that was refused, a timeout and a lost connection looked the same. The log still holds no message text.
