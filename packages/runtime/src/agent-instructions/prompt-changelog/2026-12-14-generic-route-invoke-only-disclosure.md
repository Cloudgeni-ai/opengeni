# Tools loaded on a generic route are called through tool_invoke only

On a generic route (`tool_search` and `tool_invoke` as ordinary functions), a
request never declares the tools a search or an entry call loads; the model
reads their definitions in a developer message. Three texts said it could then
call such a tool by its own name or through `tool_invoke`. A provider that
accepts only declared function names does not pass a call by an undeclared name
through: it returns a call to a tool the request did declare, with arguments
written for that tool. Seen on 2026-12-08 on an OpenAI-compatible Chat endpoint:
after a search loaded `capability_catalog_search`, every call the model meant
for it came back as `sandbox_file_publish` (365 calls in one turn), the model
reported that its calls were being redirected, and each later turn of that chat
repeated it. In the same person's other chats, every loaded tool that ran was
called through `tool_invoke`.

The texts now offer `tool_invoke` alone on these routes. A call by name that a
provider does pass through is still bound, so nothing that worked stops working.

- The system prompt sentence names `tool_invoke` first and the tool's own name
  only where `tool_invoke` is not offered (native search routes).
- The generic `tool_search` description: "Call loaded tools by name or through
  tool_invoke." becomes "Call loaded tools through tool_invoke, not by their own
  names."
- The `tool_invoke` description gains "Call such a tool only this way: a call
  by its own name may run a different tool."
- The developer message after a generic search or entry call: "These tools are
  now available. Call one by its name, or through tool_invoke with its name and
  a nested arguments object. Definitions:" becomes "These tools are now
  available through tool_invoke: pass the tool's exact name and a nested
  arguments object. Do not call one by its own name, which may run a different
  tool. Definitions:". Only searches and entry calls recorded from this
  release on carry the new text (`invokeOnly` on their stored marker); earlier
  ones replay the bytes they were first sent with, so no running chat's history
  prefix changes.
  A tool that was declared under the earlier text is declared once more, with
  the new text, the first time it is loaded again. A chat whose system prompt
  and tool descriptions are still the earlier ones would otherwise never read
  the new instruction for that tool. The earlier message stays as sent.
  The new text is true only for a request that declares `tool_invoke`, so every
  adapter (Responses, Chat, Claude) reads the request's own tool list before
  sending a message recorded with it. A native-search request, which a chat
  reaches by switching model, gets the native form ("These tools are now
  available: ... Load them with tool_search using names ..., then call them by
  name."). A request with no router, which a chat without a kept router gets
  once tool search is turned off, gets "These tools are now available: ...
  Call them by name." for the tools it declares itself, and no message when it
  declares none of them. The stored marker is unchanged, and a request that
  declares `tool_invoke` still gets the recorded text.

Rolling deploy: `invokeOnly` is an additive marker field, so a worker from
before this release reads a receipt that carries it as an earlier receipt. For
the minutes both versions run, a chat whose requests alternate between them may
get the earlier call-by-name text for a tool a new worker loaded (and no second
declaration for a reloaded one), and misses the prompt cache when it changes
side. That is the wording every chat gets today, nothing stored is rewritten,
and it ends when the last old worker stops; a rollback behaves the same way.
`docs/prompt-epochs.md` accepts the same for any release that rewords a
prompt. Shipping the reader a release ahead of the writer would remove it, at
the price of a second release or a setting to flip before the fix reaches
anyone.

Why it is general: it removes an instruction that only works on providers that
pass undeclared function names through, and keeps the one that works on all of
them. Native search routes are unchanged apart from the system prompt sentence.

Size: the system prompt sentence grows by 19 bytes. The generic `tool_search`
description grows by 13 bytes and `tool_invoke` by 81 bytes. Each new generic
disclosure message grows by 53 bytes.

The system prompt sentence was added by the legacy sentence edits entry, so its
`diff` line there now carries the new wording:

```text
- Once its schema is in context, call the tool by name or through `tool_invoke` where available; do not rediscover it unless its schema is no longer in context.
+ Once its schema is in context, call the tool through `tool_invoke` where that tool is offered, otherwise by name; do not rediscover it unless its schema is no longer in context.
```
