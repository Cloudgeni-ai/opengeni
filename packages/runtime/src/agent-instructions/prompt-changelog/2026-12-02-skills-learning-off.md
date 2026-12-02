# Skills learning Off no longer offers skill_save

With Skills learning Off for a turn, the Knowledge guidance still told the
agent to save a standing response preference "with skill_save, without asking
first", although that save is refused. The skill_save destination now follows
the turn's Skills learning mode, the same way Knowledge and Instructions
learning Off already drop their own authoring clauses.

Why it is general: it removes guidance for a save that cannot succeed; every
other learning mode and capability combination renders the same bytes as
before.

Size: only turns with Skills learning Off change. With instruction changes
still allowed, the sentence keeps instruction_policy_save and is 36 bytes
shorter; with Instructions learning Off too, the standing-preference sentence
is omitted (181 bytes shorter).
