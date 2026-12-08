---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
---

The session list can fold repeat runs of one automation into a single row on the server. Pass `scheduledRuns: "group"` to a page read: each automation is one row, its first run in the list's order (the newest by activity or creation) with `scheduledRuns: { count, truncated? }` (counting stops at 100), and the cursor pages by rows; the response carries `scheduledRuns: "group"`. Only chats the scheduler started count as runs. A new `scheduledTaskId` filter (an automation id, page reads only) lists one automation's runs, and its response confirms it (`scheduledTaskId`), so the SDK refuses an unconfirmed read from an older server. The sidebar uses both: "Show N more" adds rows with one small read however many runs come first, background refreshes reread only the rows shown, and expanding an automation row loads its older runs fifty at a time with the same "Show N more" control groups use. Against older servers it keeps the previous behaviour.
