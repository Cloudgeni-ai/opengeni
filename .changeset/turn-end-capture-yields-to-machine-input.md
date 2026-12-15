---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An agent's next turn starts right away when input that starts it arrives during or just after the previous turn, such as a child result, an agent message, or a command result while the agent waits. The turn-end workspace capture now stops exactly when the next turn would start, as it already did for a queued message. Input that only waits, such as a notice during a wait or a result while a person is asked a question, lets the capture finish.
