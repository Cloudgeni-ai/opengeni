---
"@opengeni/runtime": patch
---

An agent's MCP tools are made once per turn and used again in each model step, as long as no server's tool list changes. Before, every step listed all servers and made every tool and the search catalog again. With several hundred connected tools this saves about 5 ms of computing per model call.
