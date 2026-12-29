---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/api-router": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

A person can change the `draft` on a decision card before they answer it, in the editor that email approvals have. Their version goes with the answer as `draft`, is checked by the server, stored beside the agent's, and given to the agent word for word. Cards say `draftEditable` where the server takes a version; without it clients show the draft as before. An answer without changes, and what the agent reads for it, stay the same.
