---
"@opengeni/contracts": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Approving an update to a Skill now shows what changes instead of the whole new file: the Skill card in a chat, the Save this Skill? question and Knowledge > Review list the name and description as old → new, then each added, removed or changed file with its added and removed lines and unchanged lines folded behind "Show N unchanged lines". A new Skill still shows its files. These use the same changes view as agent, setting, app and connection update approvals. On the mobile app, an update approval's Details now show that view too, instead of the raw values sent. Bold markers no longer show as `**` in markdown diffs.
