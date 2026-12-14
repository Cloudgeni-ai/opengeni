---
"@opengeni/react": patch
"@opengeni/core": patch
"@opengeni/contracts": patch
---

Agents are now a grid of cards, and New agent opens a guided setup: describe the agent or pick a ready-made one, choose when it runs, which tools it uses and whether it posts updates to Slack, then a chat connects only what is missing and, for a ready-made agent, ends in a review with Turn on. Agents, New agent and New session feature PR reviewer, Optimizer (a new ready-made agent) and Incident responder until each is added; the whole card opens its setup. Other ready-made agents keep their setup links.

Setup asks two short questions. When should it run? is one sentence for the job's own start (a pull request opening, every Monday at 09:00 in your time zone, an alert arriving), and Change opens the editor; where the server doesn't run event triggers, Event says so instead of disappearing. What should it have access to? shows only what matters: the job's own connections with GitHub's repositories under GitHub, the tools already connected that fit its sources (including ones like Grafana or Datadog, matched by name), and the workspace's default cloud identities as inherited lines. Everything else is one + away, grouped by source (cloud costs, logs and traces, query analytics, alerts). Ready-made setups gain an optional, display-only `setup.sources` with `matches` words.
