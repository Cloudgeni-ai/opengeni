---
"@opengeni/worker-bundle": patch
---

A reply that comes with a web search or a generated image is now saved to the conversation in the same write that shows it, like any other reply. Before, a worker that stopped between showing such a reply and saving it left a recovered turn that answered a second time.
