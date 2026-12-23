---
"@opengeni/db": patch
---

Refreshing the token of a model subscription no longer holds a database connection, a transaction or a lock while the provider answers, in chats, image, voice and transcription calls, usage reads and Codex Apps. The refresh claims a short lease on the connection's row (migration 2162), calls the provider, and stores the answer only while the lease is still its own; other processes wait without a connection. A request whose access token still works doesn't wait at all: it uses that token while another request refreshes, and when a refresh fails. A process that died during a refresh is replaced within 20 seconds. When the provider doesn't answer, or the process that asked died, the next use tries again after a short pause, and the connection only asks for a new sign-in when the provider itself refuses. A new token is stored even if the chat or administrator that asked for it lost access meanwhile. Live usage reads for organization and personal connections call the provider outside a transaction too.

During a rolling update the previous release waits for a refresh this one has in progress, and the other way round.
