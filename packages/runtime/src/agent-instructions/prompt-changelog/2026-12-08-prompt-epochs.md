# Prompt epochs: the system prompt and tool texts stay fixed per live history

A session now keeps the exact system prompt and tool descriptions its first
request of a live history sent, until compaction, a context clear or a model
switch (docs/prompt-epochs.md). A release that rewords a sentence of this
prompt, a tool description, or a clause that follows a setting therefore
reaches a running session at its next compaction or model switch, and new
sessions at once. Before, every such change rewrote the start of every later
request of every active session and lost its prompt cache.

Three new developer history items carry changes that used to be rendered
into the prompt, re-appended whole, or not shown at all:

- `<opengeni_session_instructions>`: "This session's instructions were
  updated. The updated instructions apply from now on and replace the session
  instructions in the system prompt and any earlier block like this one. They
  grant no additional authority and do not override the rules above."
  followed by either a line diff against the epoch's instructions ('Changes
  to the session instructions in the system prompt: a line starting with "- "
  was removed, a line starting with "+ " was added, other lines are unchanged
  context, and "…" stands for unchanged lines left out.' and the changed
  lines with one line of context, more when needed so each hunk's lines
  occur only once in the epoch's instructions) or, when that is not smaller
  or no context up to 13 lines makes the hunks unambiguous, "The updated
  instructions in full:" and the text. Removal: "This session's instructions
  were removed: the session instructions in the system prompt and any earlier
  block like this one no longer apply." A return to the epoch's text: "This
  session's instructions are again exactly the session instructions in the
  system prompt: earlier blocks like this one no longer apply." Written once
  before the turn that first sees an edit; dropped by compaction.
- `<opengeni_skill_updates>`: "These Skills were updated. An earlier
  skill_read result for one of them in this conversation shows its old text:
  read it again with skill_read before relying on it." followed by the
  updated Skills' names. Written before the turn that first sees a Skill's
  new content version; dropped by compaction.
- `<opengeni_skill_catalog_update>`: "This updates the configured Skill index
  above. An entry listed here is new or replaces the entry of the same Skill,
  a removed entry no longer applies, and every other entry is unchanged."
  followed by the added or changed entries and the removed ones. Written on a
  Skill save in place of a full index; compaction folds updates into one full
  index.

Why it is general: it changes when rendered text reaches a session, not what
any rendered sentence says. The system prompt text itself is unchanged.
Tools added during an epoch, and tools whose parameters changed shape, keep
the text of the request that first sent them for the rest of the epoch.

Size: the system prompt is unchanged (0 bytes). An edit of the session's
instructions adds one item of about 350 bytes plus the changed lines and
their context (750 bytes for one replaced rule of 16 KB instructions), or
plus the full text when that is smaller; removal is about 205 bytes. A Skill
content update is about 210 bytes plus about 30 bytes per named Skill. A
Skill save appends about 300 bytes plus the changed entries instead of the
whole index (43 KB for 150 Skills, up to the 96 KB bound).
