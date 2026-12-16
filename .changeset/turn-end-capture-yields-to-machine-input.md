---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An agent's next turn starts right away when input that starts it arrives during or just after the previous turn, such as a child result, an agent message, a command result while the agent waits, or an answer to the agent's question or the end of its deadline. The turn-end workspace capture now stops when the next turn would start, as it already did for a queued message. Input that only waits, such as a notice during a wait or a result while a person is asked a question, lets the capture finish. A goal's next turn still starts after the capture.
