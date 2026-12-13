---
"@opengeni/contracts": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Approving an update to a Skill now shows what changes instead of the whole new file. The Skill card in a chat, the "Save this Skill?" question and Knowledge > Review show the name and description as old → new. Each added, removed or changed file follows with its added and removed lines, and unchanged lines fold behind "Show N unchanged lines". It scrolls inside the card, so Save stays in reach. If the current version can't be read, the review says so, shows the proposed files and offers Retry. A new Skill still shows its files. These views share one changes view with agent, setting, app and connection update approvals. In that view, an added or removed blank line now shows and counts as a change; only unchanged blank lines are left out. In markdown, lines inside a fenced block show as written in the mono face, a nested bullet keeps its indent, and a change markdown would render the same (such as a heading's level) shows as written. A Skill file whose line endings change says "Line endings change to CRLF" (or LF), so a script converted to CRLF doesn't read as unchanged. In a file that mixes line endings, each CRLF line reads with a ␍ mark, so an ending that changes on any line shows in the diff. A large change draws 400 rows at first, with the rest behind "Show more · N lines left", so a big added file opens quickly; the +N/−N counts still cover the whole change.

`HumanInputForm`'s `loadSkillReview` is also called for an update, with `revisionId` set to the reference's `expectedRevisionId`. That read is used only when it returns exactly that revision.

On React Native, the "Save this Skill?" question shows the same preview through the new `HumanInputCard` `loadSkillReview` prop, which `NativeSessionScreen` provides from its client. As on the web, Save waits until that exact proposal has been read and checked. An update approval's Details also show what changes. The details include the "Changed since this was requested" notice and "Also sets …". The values sent stay one tap away. A screen reader hears each changed line as "Added: …" or "Removed: …".
