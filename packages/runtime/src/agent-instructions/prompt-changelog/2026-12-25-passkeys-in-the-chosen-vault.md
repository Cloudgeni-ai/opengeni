# New passkeys go to the chosen vault, and the agent hears when one can't

A passkey registered in an agent's browser now goes to the connected vault the
person chose for new secrets, when Opengeni can save passkeys there. The site
already counts on the passkey, so one that vault can't take stays in Private.
The agent has to know, or it would tell the person the wrong place. No system
prompt text, tool description or schema changes.

Sizes are tokens, GPT / Claude Opus 5.6.

What the model sees differently:

- A browser action's observation carries one notice, only after a passkey had
  to be kept in Private. The example below is 72 / 105.
- Two reasons in that notice are new: "this chat may not use secrets from
  password managers" (9 / 13) and "saving the passkey there failed" (6 / 9).
- `secret_move` and `secret_save` refuse in new words, and only when they refuse:
  - "a passkey can't be copied to a connected vault; move it instead" (14 / 20)
  - "Opengeni can't save passkeys in {vault}, so this one stays in {source}"
    (17 / 27), or without the last part (10 / 18)
  - "{vault} does not allow adding logins and changing them, which saving a
    passkey needs" (18 / 27)
  - "{vault} accepted the passkey but did not give the same one back" (14 / 20)
  - "\"whyHere\" is reserved for Opengeni" (10 / 16)
  - "{item} lacks a part of its passkey" (8 / 12)

> The passkey just registered for accounts.example.com is saved as "Example
> (ada@example.com)" in Private. New secrets go to Team Vault, but it didn't
> take this passkey: Team Vault is not reachable right now. It works in this
> browser as it is. Tell the person where it is; secret_move moves it once that
> vault can take it.

Cache: new text only in tool results at the end of the conversation. Nothing
already sent changes.
