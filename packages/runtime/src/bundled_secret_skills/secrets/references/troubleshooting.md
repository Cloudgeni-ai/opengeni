# Troubleshooting

A tool result with `"error": "secret_reference_error"` means nothing ran. It
lists `failures` (each with `raw`, `code`, `message`), an `askCard` or `null`,
and a `hint`. Fix the reference and retry the same action.

## Reference errors

| Code | What to do |
|---|---|
| `invalid_reference` | Fix the syntax: `{{secret:Item}}`, `Item/field`, `Vault/Item/field`, `{{secret:id:<uuid>}}`, optional `/otp`, then `#previous` last; no spaces inside the braces. Names cannot contain `/ { } # \`. To write the text literally, escape it as `\{{secret:...}}`. |
| `not_found` | If you guessed the name, run `secret_search` and retry with a returned reference. Otherwise call `request_human_input` with the `askCard` from the error (adjust only `saveTo` and `prompt`), or create the account when the task allows it. |
| `ambiguous` | Two items or readings match. Retry with one of the ready references in `candidates`, which name the vault. |
| `denied` | The vault is not available to this session (narrowed access, or its owner lost access). Use another item, ask with a card that saves to a vault you can reach, or tell the user which item is blocked. |
| `no_primary_field` | The item has no default field (passkeys). Name the field: `{{secret:Item/field}}`. |
| `provider_unavailable` | The connected password manager or vault store is unreachable. Retry once shortly, continue other work, and report it if it persists. |
| `provider_rate_limited` | The password manager's quota is spent. Do not loop; wait until the limit clears, reuse references within one call, and continue other work. |
| `provider_auth_expired` | The password-manager connection needs reconnecting. Tell the user to reconnect it under Settings, Secrets. If the person chose that vault for new secrets, save only shared items meanwhile, with `saveTo: "workspace"`. |
| `too_large` | The value (or all values in one command) is too big for an environment variable. Use `{{secretfile:...}}`. |
| `binary_value` | The value is binary. Use `{{secretfile:...}}`. |
| `unsupported_shell` | `cmd.exe`, `fish` or an unknown shell. Run the command with `sh`/`bash` or `powershell`, or use `{{secretfile:...}}`. |
| `secretfile_not_allowed` | `{{secretfile:...}}` works only in shell commands. Use `{{secret:...}}` elsewhere. |

## Save and vault errors

Connected providers advertise their supported operations. Do not work around a
read-only or unsupported operation by exposing values in logs or process
arguments. A move requires recoverable removal at the source; a copy may still
be supported without it.

When a refusal says the person chose that vault for new secrets, do what it
says. Never put their own logins in a workspace vault without asking: everyone
in the workspace could use them.

An offline, locked, rate-limited or incomplete source is not proof that a secret
is missing. Check search `complete` and source freshness, preserve filters while
paging, and request `refresh: true` deliberately. It respects rate limits. Report
the reconnect or unlock action rather than asking for the secret again.

For `provider_outcome_unknown`, inspect the provider before retrying: a write
may already have succeeded. `provider_inventory_incomplete` with `saved: true`
means the write succeeded but the subsequent inventory refresh failed. Refresh
the inventory; never automatically repeat the create.

| Error | What to do |
|---|---|
| `vault_read_only` | A connected vault is read-only. Leave out `vault` to save in the usual place for that `saveTo`, or ask the user to make it writable. |
| `vault_operation_unsupported` | The connected vault is writable, but its password manager cannot do this one thing (`details.operation` says which, for example an item type, a file or a one-time password). Leave out `vault` to save that item in the usual place for its `saveTo`; other writes to the vault still work. |
| `vault_item_name_conflict` | `mode: "create"` hit an existing item. Use `update` or `upsert`, or another name. |
| `human_auth_required` | `saveTo: "user"` needs a person in the turn (schedules and automations have none). Use `task` or `workspace`. |
| `vault_permission_denied`, `secret_save_forbidden` | If the refusal says what to do, do that. Otherwise this session cannot write there. Pick another `saveTo` or vault. |
| `vault_limit_reached`, `secret_value_too_large` | Archive unused items with `secret_delete`, or store large files as `file` items. |
| `provider_conflict` | The item changed in the password manager meanwhile. Search again and retry the save. |
| `secret_search_cursor_invalid` | The `cursor` came from a search with other filters, or its vault is gone. Search again without `cursor` and page from the start. |

## Other symptoms

- A literal `{{secret:...}}` reached a website or file: it was escaped
  (`\{{secret:...}}`), written where nothing executes, or passed through an
  Opengeni tool that stores or hands on text (messages, schedules, goals, notes,
  Knowledge), which keeps references by design. Write it unescaped in the
  command, typing action or connector call that uses it.
- A `git commit` or `git push` was refused with "Nothing was run" and a file
  and line: that file holds a secret value filled in earlier on this sandbox.
  Replace it with the escaped reference (`\{{secret:...}}`), or ignore a
  local-only file such as `.env`, then retry; amend an earlier commit that
  already holds it.
- The site rejects a correct-looking login: see "When the login fails" in
  `login-playbook.md`.
