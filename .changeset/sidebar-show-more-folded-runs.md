---
"@opengeni/react": patch
---

The sidebar's "Show N more" now always shows the rows it promises. Repeat runs of one automation fold into a single row, so a project's next page could hold only runs of automations already listed and the click added nothing; disclosure now counts new rows rather than new sessions and keeps reading, in larger bounded pages, until the step is filled. A group the person expanded offers "Show less". The embeddable `SessionList` keeps its chats on screen while "Show more" loads and says "Loading chats…" on the control; if loading fails it keeps them and the control reads "Retry" (new optional `labels.retry`).
