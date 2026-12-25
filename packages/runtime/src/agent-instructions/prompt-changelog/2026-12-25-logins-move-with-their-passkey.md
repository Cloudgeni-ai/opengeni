# A login moves together with its passkey

Moving a login that holds a passkey used to leave the passkey on the archived
original without a word. Now the passkey moves along, or the move is refused.
No system prompt text, tool description or schema changes.

What the model sees differently: three new `secret_move` errors, only for a
login that holds a passkey. Sizes are tokens, GPT / Claude Opus 5.6.

- "{item} holds a passkey, which Opengeni can't save with it in {vault}, so
  nothing was moved. A copy leaves the passkey on the original." (33 / 49)
- "{vault} doesn't give out the passkey of {item}, so nothing was moved. A copy
  leaves the passkey on the original." (26 / 41)
- "Saved {item} in {vault}, but could not confirm its passkey there ({reason}),
  so the original in {source} was kept. Do not move it again: archive the copy
  in {vault} first." (53 / 78 with a reason)

Cache: new text only in tool results at the end of the conversation. Nothing
already sent changes.
