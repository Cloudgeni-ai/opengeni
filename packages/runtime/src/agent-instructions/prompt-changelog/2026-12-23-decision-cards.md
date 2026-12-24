# Decision cards

An agent can post what it needs from its person as a card in the person's one
stack, and the answer comes back as an ordinary message. Only workspaces with
`decisionCardsEnabled` have it, and it is off by default. No system prompt text
changes.

What the model sees differently, only in a top-level chat of a workspace that
turned cards on:

- New tool `decision_card`, deferred behind tool search, with the actions
  `post`, `move`, `withdraw`, `list` and `answer`.
- Its results and refusals, in the tool result that caused them.
- An answer to a card is a `user.message` with the words the person pressed or
  wrote. Its `modelContext`, fixed when the message is accepted, adds one
  sentence that names the card and how they answered.
- An answer the person gave in another chat arrives as an ordinary message from
  that chat's agent.

Cache:

- With cards off, every request is byte for byte what it was.
- With tool search, the tool is not in the request; a load appends it after
  delivered items.
- A chat that lists its tools and follows the defaults gets `decision_card`
  appended after its epoch's tools on its first request after the workspace
  turns cards on, once per chat.

Covered in `apps/worker/test/prompt-prefix-invariant.test.ts` ("decision
cards") on every wire, with the API's own registration.
