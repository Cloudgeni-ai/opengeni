---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
---

Session list totals (`includeTotals`) now also say how many active, unpinned top-level chats each project holds, as `groups[].chats`: what that project's page (`channelId`) lists of active chats with the same filters, except that each automation run counts on its own and Site conversations count one by one when `siteConversations` lists them. Archived chats never count. `total` keeps counting sub-agent chats too. Older servers leave `chats` out. The phone app's chats menu uses it to show each project's real count and load the rest of a long project.
