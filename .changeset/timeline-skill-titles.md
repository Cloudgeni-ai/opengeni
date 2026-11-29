---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A skill row shows the skill's title whenever the timeline already holds it. A reference read (`paths` without `SKILL.md`) and a running read used to show the skill's folder name instead, so one skill could read as two. They now take the title from that skill's `SKILL.md` read elsewhere in the timeline, and a reference read also names the file it opened ("Working safely · site-plan.md"). `@opengeni/react/timeline-model` exports the shared `knownSkillTitles`.
