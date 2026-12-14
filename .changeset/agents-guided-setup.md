---
"@opengeni/react": patch
"@opengeni/core": patch
"@opengeni/contracts": patch
---

Agents are now a grid of cards, and New agent opens a guided setup: describe the agent or pick a ready-made one, choose when it runs, which tools it uses and whether it posts updates to Slack, then a chat connects only what is missing and, for a ready-made agent, ends in a review with Turn on. Agents, New agent and New session feature PR reviewer, Optimizer (a new ready-made agent) and Incident responder until each is added; the whole card opens its setup. Other ready-made agents keep their setup links.

Setup puts each job's choices up front: its own events (such as a pull request opening) can be picked directly, and where the server doesn't run event triggers Event says so instead of disappearing. GitHub's repositories sit under GitHub, other tools are their own section, and Optimizer and Incident responder offer their sources as groups (cloud costs, logs and traces, query analytics, alerts) with the workspace's default cloud identities. Ready-made setups gain an optional, display-only `setup.sources`.
