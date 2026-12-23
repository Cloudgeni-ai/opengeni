# The model is told whether its app-action changes need a yes

The model could not see whether a chat runs changes at once or asks the person
first. A turn's operational notice now carries one
of these lines when the live history has none (a new chat, or after a
compaction) and when the mode changed:

- Approvals (138 bytes): `[Opengeni permissions] Approvals are on: each change you make with app actions waits for the person's yes in this chat. Reads run at once.`
- Full access (197 bytes): `[Opengeni permissions] Full access is on: in turns started by the person who gave it, changes you make with app actions run at once, without asking. Connected apps keep their own approval settings.`
- Ended where nobody can confirm (42 bytes): `[Opengeni permissions] Full access is off.`

When the turn's notice says nothing else, the notice's own header comes with the
line. No system prompt sentence or tool definition changes.
