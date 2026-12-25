---
"@opengeni/react": patch
"@opengeni/api-router": patch
---

Approving an action whose Google account lacks the access now opens Google's consent page in one press and runs the action once it is allowed, also when the account was added in another workspace. Before, the press ended in nothing, or in a list of identical unfinished setups. Asking an account for more access says so in plain words, earlier tries are cleared, and reconnecting a custom MCP server's account no longer asks for its address. Approving such an action from the inbox opens its chat instead of using up the approval.
