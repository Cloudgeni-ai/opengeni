# Skills learning Off no longer offers skill_save

With Skills learning Off for a turn, the Knowledge guidance still told the
agent to save a standing response preference "with skill_save, without asking
first", although that save is refused. The guidance now follows the turn's
Skills learning mode, the same way Knowledge and Instructions learning Off
already drop their own authoring clauses. With instruction changes allowed,
it says to save a workspace rule with instruction_policy_save and to report a
personal preference as not saved, so a personal preference is never widened
into a workspace rule. Without them, it says to report the preference as not
saved.

Why it is general: it removes guidance for a save that cannot succeed; every
other learning mode and capability combination, including Skills read-only,
renders the same bytes as before.

Size: only turns with Skills management and Skills learning Off change. The
sentence is 25 bytes longer with instruction changes allowed and 74 bytes
shorter without them.
