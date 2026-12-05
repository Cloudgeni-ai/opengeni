---
"@opengeni/runtime": patch
---

An optional, connection-backed or Codex Apps server's eager tools now stay behind tool search on every kind of turn. Before, a turn started by a message left them out of the first request and a turn resumed by an approval or an answer to the agent's question listed them, so the tool list flipped between attempts of one chat and lost the prompt cache each time.
