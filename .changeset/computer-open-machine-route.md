---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
---

computer_open tells an agent how to reach another machine's screen without sandbox_swap: its description names the `connected_machine` placement and says the sandboxId comes from the machines interaction_discover lists in its default scope. A computer_open with an `attached_device` placement whose Chrome profile can't be reached now names the person's online computers with their placements, when there are any, instead of only showing the Chrome reconnect card. With none online the refusal and its card are unchanged. The API's refusal on a headless machine names the same `connected_machine` route instead of sandbox_swap.
