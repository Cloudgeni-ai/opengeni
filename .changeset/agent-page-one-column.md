---
"@opengeni/react": patch
---

The agent page is one column: no side card and no status badge. Who can use and edit it and its model are on Settings, and what it cost is in Insights > Usage. Settings has one "Model" title, with its description under it and the choice beside it. Agent pages use one look per action: icon buttons with a tooltip and an accessible label (Settings, Add trigger, Add rule, Export, Edit agent, editing or removing a Memory entry, removing a trigger or repository), from the new `IconButton` (`ui/icon-button.tsx`). `AgentPage` still accepts `readiness` and `worksWellWith`, unused. The internal module `app/components/agents/agent-cost` is removed.
