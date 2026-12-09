---
"@opengeni/react": minor
---

One model picker everywhere: an agent's Settings uses the composer's model picker, with "Workspace default" as its first choice and the reasoning level in the same menu, instead of separate Model and Reasoning selects. `ModelPolicyPicker` gains `inheritOption` (`ModelPolicyPickerInheritOption`) for settings that can inherit. The site agent's model and a schedule's model use it too, replacing the "Uses the workspace default" hint and the reset button.
