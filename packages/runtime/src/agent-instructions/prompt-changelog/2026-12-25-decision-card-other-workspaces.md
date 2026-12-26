# Decision cards: the person's other workspaces

A person's stack spans their workspaces, but an agent saw only its own workspace's
part of it. With full access, a private chat can now go through all of it with them.
No system prompt text changes, and nothing changes for a chat whose workspace has not
turned on `decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that turned
cards on:

- `decision_card` takes `workspaceId`, described in one place: "Only in a private chat
  with full access. For list: another workspace's id, or all for every workspace in one
  order. For priority and answer: as list returned it. Omit for this workspace."
- With it, `list` gives `workspaceId` and `workspace` (its name) on each card from
  another workspace. Without it, `list` answers as before.
- With `all`, workspaces whose content may not come here are left out by name, not as a
  refusal of the whole list: `leftOut: { workspaces: [names], because: "Not supported in
  EU-only workspaces: content from an EU-only workspace can only go to another EU-only
  workspace." }`, the sentence the session tools use.
- Without full access, in a shared chat, or for a workspace the person can't use, the
  call is refused in words that say why, close to those of the session tools.
- Where the person can read but not write, `list` and `priority` work and `answer` says:
  "The person who gave this session full access can read that workspace but not write in
  its chats, so they can't answer cards there."
- The chat whose card was answered gets the person's words as their message. Its context
  says: "They answered in another chat, and that chat's agent passes it on."

Size in o200k_base tokens, description and schema together:

| Tool | Before | After |
| --- | --- | --- |
| `decision_card` | 1,969 | 2,025 |

Cache: the schema changes for chats that already have the tool, once, at the release
that brings it.
