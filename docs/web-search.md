# Web search

Opengeni gives agents web search in one of two ways for each turn:

- **Hosted search.** The model provider runs the search. Opengeni attaches the
  provider's `web_search` tool when the model catalog declares
  `capabilities.hostedTools.webSearch.runnable`. Today that means the GPT models
  on OpenAI/Azure Responses, the Codex models, Claude on its native Messages
  route (API key and Claude subscription), and SuperGrok (which also adds
  `x_search` at its transport). See
  [model providers](model-providers.md#native-web-search-is-a-runtime-capability).
- **Provider search.** Opengeni runs the search from the worker through a
  configured search API and offers two ordinary function tools, `web_search`
  and `web_fetch`. Any model with function calling can use them, including
  Gemini, DeepSeek, GLM and Kimi.

Provider search has two slots, **search** and **page reading**. Each slot is
an ordered list of providers: a call goes to the first healthy provider and
moves to the next one when a provider fails. The default is TinyFish for both
slots, which is free, but it stays off until the operator sets a TinyFish key
(`OPENGENI_WEB_TINYFISH_API_KEY`) or names other providers. With no provider,
nothing changes: models without hosted search have no web search tool.

## Which turns get which

The plan is computed by `webSearchToolPlan` in `packages/config/src/web-search.ts`.
The worker (`apps/worker/src/activities/agent-turn/web-search.ts`) and the API's
effective-tools projection (`packages/core/src/domain/session-tool-policy.ts`)
both call it, so the tools a session reports are the tools it gets.

| `OPENGENI_WEB_SEARCH_PREFER` | Model with hosted search | Model without hosted search |
| --- | --- | --- |
| `native` (default) | hosted `web_search` only | provider `web_search` + `web_fetch` |
| `provider` | provider tools instead of hosted search | provider `web_search` + `web_fetch` |

The earlier `OPENGENI_WEB_SEARCH_PROVIDER_MODE=fallback|replace` is still read
as `native|provider` when `OPENGENI_WEB_SEARCH_PREFER` is unset.

SuperGrok keeps its native search either way, because its transport adds
that search rather than Opengeni's tool list.

Every other rule still applies:

- `OPENGENI_WEB_SEARCH_ENABLED=false` turns off all web search, hosted and
  provider.
- The session's agent configuration must allow the **Web search** capability.
  Provider tools have the same capability as hosted search (`webSearch` in
  `AGENT_FUNCTION_TOOL_CAPABILITIES`).
- A search-only provider (Perplexity, Brave, SearXNG) offers `web_search`
  alone unless `OPENGENI_WEB_FETCH_PROVIDER` names a reader.
- In a workspace that turned Opengeni credits off, a tool is offered only if
  one of its providers is free, and only free providers are called.

Both tools are in the always-visible first-request set
(`packages/runtime/src/lazy-tool-transport.ts`). Hosted search is never
deferred behind `tool_search`, so its replacement is not deferred either. Both
are attempt tools, so Codemode programs can call them too.

### Why hosted search stays the default where it exists

- On Codex and SuperGrok, hosted search is included in the subscription.
- Hosted search reads and summarizes pages on the provider's side. Only the
  answer and citations enter the conversation, which keeps context small.
- Offering two overlapping search tools to one model makes tool choice worse.
- The tool list is part of the cached prompt prefix, so existing sessions keep
  their prefix.

`provider` exists so an operator can A/B the two (see the eval below) or route
every model through one audited provider.

### Claude's server-side search

Claude models declare hosted search runnable whenever
`OPENGENI_WEB_SEARCH_ENABLED` is on. The Claude transport
(`packages/runtime/src/anthropic-messages.ts`) turns the agent's hosted
`web_search` tool into Anthropic's `web_search_20250305` server tool at the
same position in the tool list, so the tool list stays part of one stable cache
prefix. Anthropic bills each search on API-key accounts (see its pricing);
results also count as input tokens on later requests.

- Each search is stored as a hosted `web_search_call` item. Its
  `providerData.anthropic.blocks` keep Anthropic's `server_tool_use` and
  `web_search_tool_result` blocks, including the encrypted page content, and
  cited text keeps its citations in `providerData.anthropic.citations`. Claude
  receives all of them back exactly as returned, which Anthropic requires.
- Anthropic tells Claude to mark quotes with `cite` tags (`index="N-M"` names
  search result N, sentence M) and turns them into citations only in ordinary
  answer text. In a `wait_for_input` reply, which is shown verbatim, the
  transport rewrites each tag into its quoted text, linked to result N counted
  from 1 across the request's and response's results in order, or plain text
  when there is no such result. Other tool arguments keep their exact text.
  Chat timelines, copied text, Slack and Teams show any remaining tag as its
  text, outside code.
- A search Claude defers behind Opengeni tool calls resumes on the next
  request. A paused turn (`pause_turn`) is continued inside the transport with
  its content unchanged, up to eight requests in total, and reported as one response.
- A search Claude can no longer continue (an interrupted or steered turn, or a
  deferred search whose next reply came without its result) never ran and is
  left out. A result whose call was compacted away, or that follows the reply's
  first tool call, becomes a labelled search record (the `runtime` form below)
  at the start of the next user message, never text in Claude's own reply:
  Claude copied such inert search text into its next visible message. Any
  search on a request without the search tool becomes readable facts in the
  session's record form. These decisions depend only on the history, so later
  requests keep the same prefix. The one exception, a deferred search sent back
  natively whose next reply arrives without its result, is left out from the
  request that first carries that reply, because Claude would reject it there.
- Each Claude search stored since this projection records it
  (`providerData.anthropic.replayForm: "runtime"`). Searches stored before keep
  the inert assistant text their earlier requests sent, byte for byte, so no
  conversation loses its prompt cache.
- Other providers and the compaction transcript see the query, URLs, titles
  and page age, never the encrypted content.
- An organization whose admin turned web search off in the Claude Console
  fails with the `anthropic_web_search_disabled` error.

### Hosted evidence across tool calls

Azure can complete a search but hide its results on the next model request when
stored response IDs are detached. The runtime requests `web_search_call.action.sources`
whenever Azure native search is attached, and `web_search_call.results` when the
request enables reasoning (a nonempty effort other than `none`). Existing includes,
including encrypted reasoning, remain enabled. Other providers' includes are unchanged.

The SDK retains returned evidence in canonical history. Before replay and portable
compaction accounting, `packages/runtime/src/hosted-search-evidence.ts` projects
included HTTP(S) URLs and text-result titles/snippets into one labelled search
record in the session's record form (below) at the original position. It labels
web content as
untrusted, examines at most 64 entries per include, emits at most 20 entries, and
bounds the serialized message to 32 KiB. Titles/snippets are clipped explicitly;
URLs are never shortened or rewritten. Omitted evidence is distinguished from
genuinely empty includes. Provider IDs and arbitrary provider metadata are not
needed to replay these facts. Canonical hosted items and tool pairing stay intact.

The record must never look like the assistant's own speech. When it did (an
assistant-role message), GPT models on Azure imitated it and wrote invented
records as progress text instead of searching. The record is therefore a
labelled runtime record in the user role (the `runtime` form).

Changing how a session's searches are projected would change text its earlier
requests already sent and lose the provider's prompt cache, so the form belongs
to the session (`SearchRecordForm`, stored as `sessions.search_records_as_input`).
A session keeps the original assistant-role record (the `assistant` form, byte
for byte what it always sent) while its active history still holds an item the
two forms project differently (`searchRecordFormMatters`). Once none is left,
which is from the first turn for a new session and after compaction or clearing
for an older one, the worker records the move before the turn's first request
and the session uses the `runtime` form for good. Every model-facing projection
of a turn reads that one form: its history, the run's own model calls, and
compaction. Callers that know no session get the `assistant` form. A Claude
search kept native for the Claude transport carries the session's form as a
request-local mark (a symbol key, never part of a payload or of storage), so the
transport projects it in that form when it cannot replay it natively.

In the `runtime` form a record also never separates a tool call from its result
(`withSearchRecordsAfterOpenCalls`): Chat Completions and Claude require the
result right after the call, so a record that falls while calls are open moves
to just after the result that closes them, and the Claude transport places a
record for Claude's own search in the next user message. Replay turns an
assistant message that is entirely a record (marker, explanation, one evidence
JSON object, nothing else) into a short note with the same item identity. For
every session, the worker's stream filter (`HostedSearchEvidenceEchoGuard`)
keeps such a copy out of the visible transcript; text that quotes, mentions or
continues after a record is shown in full. A final output that is only a copy
counts as an empty reply, so the turn asks once for a real answer.

The same guard and final-output check also recognize a copy of Claude's older
inert search text (`[Opengeni historical web search fact; …]` plus its JSON).
Claude copied it from its own earlier replies. The Claude transport marks such
a reply when it reads the response (`providerData.anthropic.searchFactEcho` on
its first part), and every form replays a marked reply as the short note from
its first replay on. A copy stored before the mark existed carries none and
keeps the bytes its earlier requests sent.

Trust tradeoff: web titles and snippets now reach the model in the user role.
The alternatives were worse: the assistant role caused the imitation above, a
synthetic tool call/result pair invites calls to an undefined tool, and a
developer or system message would raise web text above the user. The record is
therefore labelled as untrusted web content and carries the web text only as
escaped JSON values. On Azure Responses (stateless, encrypted reasoning), a
mid-turn user-role record was probed against the assistant-role record: earlier
reasoning still counted in input tokens and the cached prefix was unchanged.

This does not reconstruct evidence absent from older responses, perform another
search, or guarantee native citation annotations. Sources-only includes supply URLs,
not page facts. Azure supplies result snippets only for reasoning searches, not
`open_page` or `find_in_page`; unsupported or missing includes cannot supply their
page bodies. A completed hosted-call status alone is not proof of usable results.
See the [Azure web-search contract](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/web-search).

### Citation handles and link tracking in answers

OpenAI models that search through a Codex or ChatGPT subscription can end a
sentence with a private-use citation handle: U+E200, `cite` (or `filecite`),
one or more U+E202-separated references such as `turn0search3` or
`turn2view0`, then U+E201. The responses carry nothing that maps a reference
to a page: the message has no URL annotations and the search calls hold only
their queries. Shown as written, a reader sees `citeturn0search3`.
A handle sometimes never closes (`cite` and empty separators, then a line
break). A handle never holds a space or line break, so an unclosed one ends at
the next one, which stays, and the paragraph after it shows at once; a closing
delimiter that comes later is stray and removed alone.

Hosted web search also tags the pages it returns with `utm_source=openai` (or
a ChatGPT value), sometimes with `_t_q`, the query that found the page, and
models cite those links as they got them.

Model history keeps both byte for byte, so later requests repeat the
provider's output exactly (prompt cache, and a Responses WebSocket connection
continues a response only when its output comes back unchanged). Opengeni's own
record of the answer drops them where it is written
(`packages/contracts/src/provider-answer-text.ts`). Only the provider's
parameters leave a link: the rest of the URL, its other parameters and the
fragment stay as written, links in code are kept, and so is a link whose
`utm_source` is anything else.

- Streamed `agent.message.delta` text passes through
  `ProviderAnswerMarkupDeltaFilter` in the turn's stream. A handle split
  across fragments is held until it closes, together with the spaces before
  it, and the query of a link until the link ends, so joined deltas never
  show part of either.
- A completed message's `text` and a completed turn's `output` and `reply`
  are written clean (`withoutProviderAnswerMarkupInEventPayload`,
  applied by the session-event writers' `withBoundSessionEventPayloads`), so
  live subscribers, the API, SDK integrations, apps and Slack get clean text.
- Events stored before that still hold them. The chat timeline (web and React
  Native), copied text, share links, App viewers, the inbox, push, Teams and
  Slack remove them when they show an answer.

Agents that read another session's events (`session_events`, `session_wait`,
a worker's final answer) see the clean text too.

## Tools

`web_search {query, maxResults?}` returns at most 10 results (default 5). Each
result has a title, URL, optional date, and a snippet of at most 400 characters.
A typical answer is about 1.5 KB.

`web_fetch {url, offset?, maxChars?}` returns one page as readable text or
Markdown:

- It returns a window of at most 50,000 characters (default 20,000), with
  `nextOffset` when more text remains.
- Pages are cached per attempt, so paging through a page is not fetched or
  billed again.
- The cache keeps at most 1,000,000 characters per page and 16 pages.

Both results stay well under the 1 MiB model-visible tool-result limit, so they
never spill.

`web_fetch` accepts only public `http`/`https` URLs. It refuses credentials in
the URL, IP literals in private, loopback, link-local or metadata ranges,
single-label hosts, and `.local`/`.internal`/`.lan` names. The provider makes
the request, not the worker. These refusals protect a self-hosted reader that
may sit inside a private network.

Provider failures, timeouts, rate limits and billing refusals come back as tool
errors with a short reason, never as a failed turn, and only after every
provider of the slot failed. The provider key never reaches a sandbox or a
Connected Machine.

## Failover

Each call tries the slot's providers in order and returns the first answer.
A provider that fails in a way that will repeat moves behind the healthy
providers of its slot for a while:

- HTTP 401, 402 or 403 (rejected key or exhausted quota): 10 minutes;
- a rate limit (429), a 5xx, a timeout or an unreachable provider: 1 minute.

Other failures, such as a page a reader could not extract, move that one call
to the next provider without a cooldown. Health is kept per worker process.
A cooling provider is never skipped outright: when every provider is cooling,
they are tried in their configured order.

A typical paid setup puts a free provider first and a paid one behind it, so
the paid provider is only called (and billed) when the free one is rate
limited or down:

```bash
OPENGENI_WEB_SEARCH_PROVIDER=tinyfish,parallel
OPENGENI_WEB_FETCH_PROVIDER=tinyfish,parallel
```

## Providers

Adapters live in `packages/runtime/src/web-search/providers.ts`. Each one maps
its API to `WebSearchProvider` and `WebFetchProvider`
(`packages/runtime/src/web-search/types.ts`). The provider catalog
(`WEB_SEARCH_PROVIDER_CATALOG` in `packages/config/src/web-search.ts`) records
what each provider can do, its default endpoints and its list prices.

To add a provider:

1. Add its catalog entry and id in `packages/config/src/web-search.ts`.
2. Write one search adapter, and optionally one fetch adapter.
3. Add its `OPENGENI_WEB_<PROVIDER>_API_KEY` and `_BASE_URL` to
   `WEB_SEARCH_PROVIDER_PASSTHROUGH_ENV` in `packages/deployment`.

Prices were checked on 2026-10-10.

| Provider | Search | Fetch | Key | Built-in list price (search / fetch) | Free tier |
| --- | --- | --- | --- | --- | --- |
| `tinyfish` | yes | yes | required | $0 / $0 | Free at any balance, no paid tier; per account 30 searches/min and 500/hour, 150 fetches/min and 1,000/day; higher limits by contract |
| `parallel` | yes (`fast` mode) | yes (`/v1/extract`, full content) | required | $1 / $1 per 1k | 5,000 requests/month |
| `perplexity` | yes (Search API, `search_type: fast`) | no | required | $1 per 1k | none |
| `exa` | yes (`auto`, highlights) | yes (`/contents`) | required | $8 / $1 per 1k; reported `costDollars` is billed when present | $10 credit/month |
| `tavily` | yes (`basic`) | yes (`/extract`) | required | $8 / $1.60 per 1k; reported `usage.credits` × $0.008 is billed | 1,000 credits/month |
| `firecrawl` | yes (`/v2/search`) | yes (`/v2/scrape`) | required | $6.40 / $3.20 per 1k (Hobby; set the price JSON for your plan) | 1,000 credits/month |
| `brave` | yes | no | required | $5 per 1k | $5 credit/month, card required |
| `jina` | yes (`s.jina.ai`, key required) | yes (`r.jina.ai` or a self-hosted reader, keyless allowed) | search only | $0.50 / $0.25 per 1k; keyless fetch $0 | 10M tokens per new key |
| `searxng` | yes (self-hosted JSON API) | no | none | $0 | Self-hosted |

Brave's terms forbid storing results beyond transient use without an
enterprise plan. Search results enter session history, so check your plan
before choosing Brave.

### Recommended default

Set a free **TinyFish** key: it is the default provider for search and fetch,
so the deployment pays nothing and needs no credit billing.

TinyFish's free limits are per account: 30 searches a minute and 500 an hour,
and 150 fetches a minute and 1,000 a day. When a deployment outgrows them, add
a $1-per-1,000 provider behind it (Parallel for both slots, or Perplexity for
search), so the paid provider only takes the overflow and outages. Exa and
Tavily cost more per call but report their exact cost.

Self-hosters who want zero external accounts can run SearXNG for search and
the open-source Jina reader for pages (`ghcr.io/jina-ai/reader:oss`, Apache
2.0, a headless Chrome service; point `OPENGENI_WEB_JINA_BASE_URL` at it).
Hosted keyless Jina reading also works but is limited to about 20 requests per
minute per IP.

## Configuration

All settings are environment variables read by the worker and the API. The
deployment generator passes them through (`WEB_SEARCH_PROVIDER_PASSTHROUGH_ENV`
in `packages/deployment`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENGENI_WEB_SEARCH_PROVIDER` | `tinyfish` (on once its key is set) | Comma-separated failover list from `tinyfish`, `parallel`, `perplexity`, `exa`, `tavily`, `firecrawl`, `brave`, `jina`, `searxng`; or `none` |
| `OPENGENI_WEB_FETCH_PROVIDER` | the search providers that can read pages | Comma-separated list from `tinyfish`, `parallel`, `exa`, `tavily`, `firecrawl`, `jina`; or `none` |
| `OPENGENI_WEB_<PROVIDER>_API_KEY` | unset | That provider's key, for example `OPENGENI_WEB_TINYFISH_API_KEY` (optional for `jina` reading and `searxng`) |
| `OPENGENI_WEB_<PROVIDER>_BASE_URL` | provider default | Required for `searxng`; a self-hosted Jina reader or a proxy for others |
| `OPENGENI_WEB_SEARCH_PREFER` | `native` | `native` or `provider` |
| `OPENGENI_WEB_SEARCH_PRICING_JSON` | built-in | One price for every provider, `{"searchMicros":5000,"fetchMicros":1000,"marginBps":500}`, or per provider, `{"parallel":{"searchMicros":1000,"fetchMicros":1000}}` (USD micros per call) |
| `OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE` | unset | Optional integer from `0` to `10000`; replaces built-in and per-provider margins for credit charges. Unset preserves the pricing entry's margin or the 5% default. |
| `OPENGENI_WEB_SEARCH_REQUEST_TIMEOUT_MS` | `20000` | Per provider request |

The earlier single-provider variables still work: `OPENGENI_WEB_SEARCH_API_KEY`
and `OPENGENI_WEB_SEARCH_BASE_URL` configure the first named search provider,
and `OPENGENI_WEB_FETCH_API_KEY` and `OPENGENI_WEB_FETCH_BASE_URL` the first
named reader. A per-provider variable wins over them.

A provider that is named but cannot work keeps the tools unoffered. For
example, a missing key for any listed provider, a SearXNG URL that is not
http(s), or malformed pricing JSON. The worker logs `web search provider is
misconfigured` with the reason at startup. It never offers a tool that cannot
run.

Examples:

```bash
# Recommended: free search and fetch (TinyFish is the default provider).
OPENGENI_WEB_TINYFISH_API_KEY=...

# Free first, $1 per 1,000 calls when TinyFish is rate limited or down.
OPENGENI_WEB_SEARCH_PROVIDER=tinyfish,parallel
OPENGENI_WEB_FETCH_PROVIDER=tinyfish,parallel
OPENGENI_WEB_TINYFISH_API_KEY=...
OPENGENI_WEB_PARALLEL_API_KEY=...

# No external account: self-hosted SearXNG and a self-hosted Jina reader.
OPENGENI_WEB_SEARCH_PROVIDER=searxng
OPENGENI_WEB_SEARXNG_BASE_URL=http://searxng.internal:8080
OPENGENI_WEB_FETCH_PROVIDER=jina
OPENGENI_WEB_JINA_BASE_URL=http://jina-reader.internal:8080
```

SearXNG must have the JSON format enabled (`search.formats: [html, json]` in
`settings.yml`).

## Metrics

The worker counts every provider call that reaches the provider or is refused
by billing:

- `opengeni_web_search_calls_total{operation, provider, outcome}`, where
  `operation` is `search` or `fetch` and `outcome` is `ok`, `provider_error`,
  `provider_retryable` (timeouts, 429, 5xx), `billing_refused`, or `error`
  (an unexpected exception);
- `opengeni_web_search_call_duration_seconds{operation, provider}`.

A call that fails over is counted once per provider it reached. Labels never
include the query, URL or session. A provider failure also logs `web search
provider call failed` with the provider, HTTP status, message, and whether
another provider was tried next.

## Billing

Credit billing is active when `OPENGENI_BILLING_MODE=stripe` or
`OPENGENI_USAGE_LIMITS_MODE=managed`. `packages/core/src/domain/web-search-billing.ts`
follows the same pattern as paid Knowledge queries and voice input.

**Admission.** Each provider is admitted for its own price just before it is
called. A call with a positive price needs a positive general credit balance.
It also needs the workspace and initiating member allowances to have room.
Admission is a read, not a reservation. Free calls are never refused; a
refused paid provider is skipped and the next provider is tried.

**Settlement.** Only the provider that answered is billed. After it answers,
one transaction records:

- a `web_search.cost` usage receipt with the session, turn and attempt;
- an idempotent `web_search_debit` ledger entry (source `web_search`,
  `<attemptId>:<operationId>`).

The debit carries `turnId`, so the allowance trigger charges the turn's
initiating human from the immutable turn receipt. No migration was needed.

**Price.** The charge is `ceil(providerCost × (10000 + marginBps) / 10000)`,
with a default margin of 500 bps (+5%). The provider cost is chosen in this
order:

1. the operator's pricing JSON;
2. the cost the provider reported for this call;
3. the built-in list price.

The basis and provider cost are kept in the ledger metadata.

Every call, billed or not, records a `web_search.search_requests` or
`web_search.fetch_requests` usage event, so self-hosters can see provider volume.

If settlement fails after the provider answered, the model still gets its
result and the worker logs `web search usage settlement failed`.

### Hosted search on turns Opengeni pays for

Paid tools always cost credit. On a turn whose model Opengeni pays for (cost
class `credits`) while credit billing is active, hosted search would otherwise
run free, so one check point, `paidHostedToolsChargeCredits` in
`packages/config/src/settings/deployment-policies.ts`, switches such turns to billed tools:

- **Provider tools replace hosted search** whenever the turn gets them, as
  with `OPENGENI_WEB_SEARCH_PREFER=provider`.
- **Without a provider tool, hosted search stays and is charged.** Each model
  response's hosted searches (Claude's reported count, OpenAI's
  `web_search_call` items) cost $10 per 1,000 plus the web-search margin, as a
  separate idempotent `web_search_debit` (source `hosted:<turnId>:<response>`).
  A cost the Gateway reported already includes search and is not charged
  again.
- **OpenAI hosted image generation on the deployment's own key is not
  offered.** The turn uses the priced Gateway image tool instead, so it has no
  image tool unless the managed Gateway image credential or the workspace's
  own Gateway key is configured.

Plan credit pays first, the Free plan's monthly credit included whatever
models its scope lists, then grants that list the turn's model, then general
credit. API work pays from credits only. Turns on the user's own keys or
subscriptions, free models, billing-off deployments and legacy billing
accounts (`OPENGENI_BILLING_LEGACY_ACCOUNT_IDS`) keep free hosted search and
images. `OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false` (default `true`)
restores that for every turn, for example while the Gateway image credential
is not set.

## Evaluating providers

`scripts/web-search-eval.ts` compares hosted search with provider search on six
dated questions. The questions cover current events, releases and API pricing,
with references written on 2026-10-05.

Both arms use the same Responses model. A judge with no tools grades each
answer 0–2. The script reports latency, tool calls, tokens, model cost and
search cost:

```bash
OPENGENI_AZURE_OPENAI_BASE_URL=https://<resource>.openai.azure.com/openai/v1 \
OPENGENI_AZURE_OPENAI_API_KEY=... \
OPENGENI_WEB_TINYFISH_API_KEY=... \
bun scripts/web-search-eval.ts --model gpt-5.6-sol --json eval.json
```

`--arms retrieval` needs no model key. It runs the provider adapters alone and
reports:

- search latency;
- whether the reference facts appear in the snippets and in the three top
  fetched pages;
- the size of the model-visible output.

On 2026-10-05, a local SearXNG with keyless Jina fetch produced these results:

- All six reference facts appeared in the snippets.
- All six appeared in the top fetched pages.
- Search latency was 0.4–1.9 s.
- Fetch latency was about 1–10 s per page.
- Rendered results were about 1.1–1.7 KB, roughly 300–450 tokens.

A larger retrieval run on 2026-10-10 used 32 dated questions (versions,
fresh news, pricing pages, Norwegian-language queries and multi-hop facts)
and 24 hard pages for readers (JavaScript-heavy pricing pages, PDFs, forums,
package registries, social posts, news). Every search provider surfaced the
answer in its top five results or top three pages for nearly every question,
so the choice between them is mostly price, limits and reliability:

| Search | Answer in result 1 | Answer in top 5 | Median latency |
| --- | --- | --- | --- |
| TinyFish | 72% | 100% | 1.5 s |
| Exa | 81% | 97% | 1.5 s |
| You.com | 69% | 94% | 1.0 s |
| SearXNG (self-hosted) | 66% | 97% | 0.9 s |

| Reader | Pages read correctly | Median latency |
| --- | --- | --- |
| Exa | 21/24 | 0.3 s |
| TinyFish | 20/24 | 1.3 s |
| Jina reader, self-hosted | 20/24 | 3.6 s |
| Jina reader, hosted keyless | 19/24 | 0.6 s |
| Readability (local, no browser) | 16/24 | 0.4 s |

The model arms (hosted against provider search, graded by a judge) have not
been run yet. They need two things:

- a live Responses deployment with hosted `web_search`, such as
  `gpt-5.6-sol` on Azure (`OPENGENI_AZURE_OPENAI_BASE_URL` and
  `OPENGENI_AZURE_OPENAI_API_KEY`) or `OPENAI_API_KEY`;
- a provider key for the provider arm. A free TinyFish key works.
