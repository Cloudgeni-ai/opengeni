---
"@opengeni/react": patch
---

The new-chat page suggests the general starters again (work from Slack, connect GitHub, connect Linear, schedule a brief, research a decision, build a first version) to people who gave no sign-up answer: they skipped the question or signed up before it existed. Only people who chose "Get help with everyday things" see the everyday asks. `signupStarterSet` returns `"general"` instead of `"everyday"` when there is no answer.
