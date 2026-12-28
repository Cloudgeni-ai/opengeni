---
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/react": minor
---

When Claude refuses a request, the reason it gives is now kept with the failed attempt. Opengeni's own chat says that Claude refused, that trying again in the same chat is often refused too, and that you can narrow the task or start a new chat; Claude's reason is under Details. `SessionApp` keeps its current text in the `embed` preset; turn on the `refusalAdvice` feature to show the advice there.
