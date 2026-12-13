---
"@opengeni/api-router": patch
---

An agent chat using a browser or Desktop that another chat opened on a Connected Machine (a child given its parent's, say) now reaches it through its own chat whenever its own chat works on that machine, even while the opening chat works there too. Before, its requests went through the opening chat, where a personal (Only me) machine refused the agent's attempt and the agent was told the machine was offline. When the agent's own chat works elsewhere and the machine is connected, it now gets the existing answer that names the machine and says to switch to it, instead of "offline".
