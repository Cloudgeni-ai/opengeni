---
"@opengeni/react": minor
---

One model picker everywhere: an agent's Settings uses the composer's model picker, with "Workspace default" as its first choice and the reasoning level in the same menu, instead of separate Model and Reasoning selects. `ModelPolicyPicker` gains `inheritOption` (`ModelPolicyPickerInheritOption`) for settings that can inherit; its optional `effort` adds a first "Default" Thinking choice that clears only the level. The inheriting row also shows when no model can be chosen. The site agent's model and a schedule's model use it too, replacing the "Uses the workspace default" hint and the reset button.

Agent pages use the product's words: Can use speaks of connections and their approvals ("Add connection"), Memory's switch is "Learn from chats", and an agent's triggers are called automations, as on the Automations page. Stored values and the API are unchanged.
