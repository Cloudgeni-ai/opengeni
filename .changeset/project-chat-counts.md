---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
---

Session list totals (`includeTotals`) now also say how many top-level chats each project holds, as `groups[].chats`: the rows that project's own page (`channelId`) lists. `total` keeps counting sub-agent chats too. Older servers leave `chats` out. The phone app's chats menu uses it to show each project's real count and load the rest of a long project.
