---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
---

Session list totals (`includeTotals`) now also say how many top-level chats each project holds, as `groups[].chats`: the chats that project's page (`channelId`) lists with the same options, except that each automation run counts on its own and Site conversations count one by one when `siteConversations` lists them. Pages that fold runs or group Site rows list fewer rows. `total` keeps counting sub-agent chats too. Older servers leave `chats` out. The phone app's chats menu uses it to show each project's real count and load the rest of a long project.
