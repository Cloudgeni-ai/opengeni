---
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/worker-bundle": minor
---

Sessions keep their system prompt and tool descriptions fixed for each live history and model (prompt epochs, `docs/prompt-epochs.md`), so releases and session state changes no longer rewrite a prefix an earlier request already sent. The session's own instructions changed mid-session arrive as one `<opengeni_session_instructions>` developer item with a line diff against the epoch's instructions (or the full text when that is smaller), a Skill save appends an `<opengeni_skill_catalog_update>` with only the changed entries instead of the whole Skill index, and Skills whose files changed without a new name or description are named in an `<opengeni_skill_updates>` item so the model reads them again. Compaction or a model switch starts the next epoch, which renders afresh. Adds migration 1931 (`session_prompt_epochs`). Existing sessions record their current render on their next request, so their bytes do not change.
