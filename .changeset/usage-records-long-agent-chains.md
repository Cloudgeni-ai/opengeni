---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A chat started, or a message sent, from the end of a long chain of agents no longer loses its usage record or fails over the record's size limit. The usage record keeps who is responsible, the first agent of the chain and the nearest ones; the chat and its turn keep the whole chain. A usage record that can't be written is now logged as an error with the chat and the database's reason.
