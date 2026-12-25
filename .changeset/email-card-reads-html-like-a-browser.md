---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

An approval card for an email now reads HTML the way a browser does, so text placed after a comment inside a text box, or in similar unusual markup, can't be sent without showing on the card. Reading very long or broken HTML no longer takes seconds. A change to a draft's recipients names the added and removed addresses instead of only counting them. An approval card for Slack that one version began and another version finishes no longer blocks the conversation's later messages.
