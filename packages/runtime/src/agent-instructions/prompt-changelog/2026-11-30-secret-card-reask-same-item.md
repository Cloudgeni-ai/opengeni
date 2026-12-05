# Re-ask a failed secret-card login under the same item

The bundled `secrets` Skill's `references/ask-card.md` gains a short "When the
answered login fails" section: when a site rejects the login the user just
entered in a secret card, the agent asks once more with the same `item` and
`saveTo`, saying what the site said. An answer for an existing item name in
the target vault saves a new version of that item (`apply_secret_answers`
writes through `vault_write_item`), so the wrong value is replaced and kept
only as `#previous`. Agents had been re-asking under a new item name, which
left the wrong login saved next to the right one.

The `website` row no longer says it helps the user's password manager fill
the card. The card is a page of the app that shows it, so a password manager
there offers the app's own login; the card now names the site instead.
`references/login-playbook.md` points its wrong-password case at the new
section.

Why it is general: any agent that asks for a login through a secret card
meets a mistyped or stale password, and the vault semantics are the same
everywhere.

Size: no prompt module, tool description or tool result text changes. The
Skill files grow by about 420 bytes, read only when an agent opens them.
