# @opengeni/codex

## 6.61.1

### Patch Changes

- @opengeni/contracts@6.61.1
- @opengeni/network@6.61.1

## 6.61.0

### Patch Changes

- 2b3ea24: Update the Codex client to 0.179.0 and let GPT-6.3 Astra on a Codex subscription hear requested excerpts of recorded calls and dictations. This does not change the live voice model or recording settings.
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
  - @opengeni/contracts@6.61.0
  - @opengeni/network@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/network@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/contracts@6.59.1
- @opengeni/network@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0
  - @opengeni/network@6.59.0

## 6.58.0

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [412fd9f]
- Updated dependencies [7dcc7cc]
  - @opengeni/contracts@6.58.0
  - @opengeni/network@6.58.0

## 6.57.0

### Patch Changes

- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [944b52e]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [ee9a6ad]
- Updated dependencies [bfb4eda]
- Updated dependencies [d4f4399]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [f1a565d]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [7a5d1be]
  - @opengeni/contracts@6.57.0
  - @opengeni/network@6.57.0

## 6.56.1

### Patch Changes

- @opengeni/contracts@6.56.1
- @opengeni/network@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/contracts@6.56.0
- @opengeni/network@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/network@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0
  - @opengeni/network@6.55.0

## 6.54.0

### Patch Changes

- Updated dependencies [e93f90b]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0
  - @opengeni/network@6.54.0

## 6.53.1

### Patch Changes

- @opengeni/contracts@6.53.1
- @opengeni/network@6.53.1

## 6.53.0

### Minor Changes

- e046b81: Add GPT-6.3 Astra (`gpt-6.3-astra`) as the default built-in public OpenAI model and the first built-in Codex subscription choice (`codex/gpt-6.3-astra`). GPT-6.2 Astra remains selectable. Configured defaults and database-managed catalog membership are not rewritten.

  GPT-6.3 Astra supports Standard and Fast (2× Standard), not Ultrafast. Standard pricing is $8 input, $0.40 cached input, $10 for 30-minute cache writes and $40 output per million tokens; above 272,000 input tokens the whole request is priced at $16, $0.80, $20 and $60 respectively. Native audio and video input and Persistent mode are not added.

### Patch Changes

- 5c73aa3: Report Codex client version 0.177.1. The Codex backend serves GPT-6.3 Astra only to clients at 0.177.0 or newer, so with 0.167.1 the model never appeared in an account's model list.
- Updated dependencies [202ba39]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0
  - @opengeni/network@6.53.0

## 6.52.0

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0
  - @opengeni/network@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/contracts@6.51.1
- @opengeni/network@6.51.1

## 6.51.0

### Patch Changes

- Updated dependencies [68d6d49]
  - @opengeni/contracts@6.51.0
  - @opengeni/network@6.51.0

## 6.50.0

### Patch Changes

- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/network@6.50.0

## 6.49.0

### Patch Changes

- 30c013a: A model response stream now counts as progressing only when an event carries model output: a content delta (text, reasoning, tool-call arguments), a finished output item, a partial image, the end of the response, or untyped data such as a chat-completion chunk. Status, structural (`response.output_item.added`, part added or done) and unknown event types keep only the silence bound alive. Before, every event except seven keepalive names counted as progress, so a wedged Codex WebSocket response that kept sending such events ran until the 30-minute whole-request deadline instead of failing after the 10-minute progress bound. Codex HTTP SSE still keeps only the silence bound. Every stream timeout now records what the stream sent (event and progress counts, the latest event type, and the time since progress), and the worker logs each failed or timed-out model request (`model request did not complete`) under the attempt's hashed `correlationId`, with reviewed public fields for the timeout class, transport and stream counts.
- Updated dependencies [af6bda6]
- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
- Updated dependencies [30c013a]
  - @opengeni/network@6.49.0
  - @opengeni/contracts@6.49.0

## 6.48.0

### Patch Changes

- fca0257: Model request failures are now classified once, at the provider boundary, into a closed class (`classifyModelProviderFailure` in `@opengeni/runtime`), and the worker maps that class to its recovery policy instead of matching error text. An HTTP 408 with which a provider says it timed out before answering now retries the same turn within the ordinary provider recovery budget instead of failing it. The six-hour offline wait for an unreachable model endpoint now also requires the worker's own connectivity check to find the machine offline; an online machine whose endpoint refuses connections (for example a misconfigured custom endpoint) keeps the ordinary short budget and fails within about two minutes.
- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [01ca9c3]
- Updated dependencies [b5244bb]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [8397eb4]
- Updated dependencies [3b66823]
- Updated dependencies [b68265e]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
- Updated dependencies [062843d]
  - @opengeni/contracts@6.48.0
  - @opengeni/network@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0
  - @opengeni/network@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1
  - @opengeni/network@6.46.1

## 6.46.0

### Patch Changes

- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/contracts@6.46.0
  - @opengeni/network@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1
  - @opengeni/network@6.45.1

## 6.45.0

### Patch Changes

- Updated dependencies [1809c7c]
- Updated dependencies [f62bc67]
  - @opengeni/network@6.45.0
  - @opengeni/contracts@6.45.0

## 6.44.0

### Patch Changes

- Updated dependencies [639ec54]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [bf58405]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [e2ede0b]
  - @opengeni/contracts@6.44.0
  - @opengeni/network@6.44.0

## 6.43.0

### Patch Changes

- e4b5533: A Codex WebSocket response that keeps sending only status events (such as `response.in_progress`) after the model stops making progress now fails within 10 minutes as a `progress_stream` timeout, and the turn recovers, instead of running to the 30-minute whole-request deadline. Status-only frames no longer count as progress; reasoning, output and tool-call events do. HTTP responses keep only the 5-minute silence bound. The SSE progress scanner the OpenAI-compatible idle timeout uses moves to `@opengeni/network/stream-progress` so both share it.
- 31d82e7: Persistent Responses WebSockets now send a protocol ping as each request starts and every 30 seconds while it streams, and record the answers. Each request's transport receipt carries `liveness` (pings sent, pongs received, time since the socket's last pong, socket age and the idle gap before a reused socket's request), and a Codex response timeout carries the same record as `socketLiveness` and `socketReused`. This is measurement only: a missing pong never closes, retires or retries a socket, a failed ping is ignored, and pongs never count as response progress or reset any timeout.
- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [5932b7c]
- Updated dependencies [bbb0e01]
- Updated dependencies [047fd2a]
  - @opengeni/contracts@6.43.0
  - @opengeni/network@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/contracts@6.42.1
- @opengeni/network@6.42.1

## 6.42.0

### Patch Changes

- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/contracts@6.42.0
  - @opengeni/network@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0
  - @opengeni/network@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0
  - @opengeni/network@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/network@6.39.0

## 6.38.0

### Patch Changes

- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0
  - @opengeni/network@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3
  - @opengeni/network@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2
  - @opengeni/network@6.37.2

## 6.37.1

### Patch Changes

- @opengeni/contracts@6.37.1
- @opengeni/network@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/contracts@6.37.0
  - @opengeni/network@6.37.0

## 6.36.0

### Patch Changes

- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [4e1a07f]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/network@6.36.0

## 6.35.0

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
  - @opengeni/contracts@6.35.0
  - @opengeni/network@6.35.0

## 6.34.0

### Patch Changes

- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0
  - @opengeni/network@6.34.0

## 6.33.0

### Minor Changes

- a204fd7: Tool results no longer lose data. One result now shows the model up to 25,000 tokens (100,000 bytes) of text by default, up from 10,000 tokens (about 48 KB), the same as Claude Code's default MCP output limit. A larger result is stored whole as a workspace File and the model sees its start (shell output: its head and tail), the total size and the exact `tool_result_read {"resultId","offset"}` call that reads the rest from durable storage, with or without a sandbox. This replaces both the head/tail cut that dropped the middle of results between about 48 KB and 1 MiB and the separate over-1 MiB spill. `tool_result_read` is never in a first-request tool list: the model loads it by exact name through tool search, so no session's tool list changes. Only newly produced results change; history already sent replays byte for byte.

### Patch Changes

- d6b29a4: A Responses WebSocket response that contains a hosted web search, file search or code interpreter call no longer starts a continuation chain. The backend keeps those calls' results with the response it holds but leaves them out of the output item, so a continued chain caches the results while every later full request of the chat (a remote compaction checkpoint, a new connection) replays the item without them and misses the prompt cache from the first such call onwards. The next request now replays the call once, which misses only from that call, and every later request and checkpoint matches the cache again. `SERVER_HELD_RESULT_ITEM_TYPES` and `holdsServerOnlyResults` in `@opengeni/network/responses-replay` define the types.
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
- Updated dependencies [d6b29a4]
  - @opengeni/contracts@6.33.0
  - @opengeni/network@6.33.0

## 6.32.0

### Patch Changes

- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/network@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/contracts@6.31.1
- @opengeni/network@6.31.1

## 6.31.0

### Patch Changes

- 8e1f06d: A request on a Responses WebSocket now continues the previous response after any item type, including hosted web searches, image generation, file search, code interpreter, computer, shell, apply_patch and MCP calls, instead of resending the whole input. The continuation check used to recognize only a fixed list of types, so every response containing another type ended the chain, and the backend's different rendering of the full input missed the prompt cache from the first differing item. One shared function (`replayedResponsesItem` in `@opengeni/network/responses-replay`) now defines what replay strips, a provider id and an output-only status. The Codex request normalizer applies it on replay, and the continuation check applies it to both sides before comparing. A real difference in content, action, arguments or a required status still sends the full request. The replay-status list moves to the same module; `@opengeni/codex` re-exports it unchanged.
- Updated dependencies [c2fe398]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
- Updated dependencies [8e1f06d]
  - @opengeni/contracts@6.31.0
  - @opengeni/network@6.31.0

## 6.30.1

### Patch Changes

- @opengeni/contracts@6.30.1
- @opengeni/network@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0
  - @opengeni/network@6.30.0

## 6.29.2

### Patch Changes

- @opengeni/contracts@6.29.2
- @opengeni/network@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/network@6.29.1

## 6.29.0

### Minor Changes

- 6581a0f: GPT-6.2 Astra (`gpt-6.2-astra`) and GPT-6.2 Sol (`gpt-6.2-sol`) replace GPT-6 Astra as Opengeni's default models. The built-in OpenAI defaults are now `OPENGENI_OPENAI_MODEL=gpt-6.2-astra` and `OPENGENI_OPENAI_ALLOWED_MODELS=gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna`, and the built-in Codex subscription models are GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Sol and GPT-6 Luna. Both new models offer Fast and, where OpenAI serves it, Ultrafast, and get compact labels ("6.2 Astra", "6.2 Sol").

  Their OpenAI list prices per million tokens: GPT-6.2 Astra $8 input, $0.40 cached input, $10 cache write and $40 output; GPT-6.2 Sol $2, $0.10, $2.50 and $10. Above 272K input tokens the whole request pays twice the input and cache rates and 1.5 times the output rate. Ultrafast is priced at OpenAI's launch rate of 3 times Standard, which OpenAI raises to 6 times on 1 March 2027.

  GPT-6 Astra is no longer offered by default. Deployments that list it explicitly keep it, and it keeps its price, so Azure deployments of it, accepted turns and recorded usage stay priced. Chats on it keep their history and ask for another model on the next message; database-mode catalogs retire it with `retired: true` as before. GPT-6.1 Sol is unchanged.

### Patch Changes

- @opengeni/contracts@6.29.0
- @opengeni/network@6.29.0

## 6.28.0

### Patch Changes

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
  - @opengeni/contracts@6.28.0
  - @opengeni/network@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1
  - @opengeni/network@6.27.1

## 6.27.0

### Patch Changes

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/contracts@6.27.0
  - @opengeni/network@6.27.0

## 6.26.0

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
  - @opengeni/contracts@6.26.0
  - @opengeni/network@6.26.0

## 6.25.0

### Patch Changes

- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/network@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [5fd2c21]
  - @opengeni/contracts@6.24.1
  - @opengeni/network@6.24.1

## 6.24.0

### Patch Changes

- 24104b1: Codex usage reads no longer fail when ChatGPT reports `null` for optional fields. The usage response now carries `credits.balance: null` for accounts without purchased credits, which the parser rejected, so every quota read for those accounts returned status `error`: the quota bars showed nothing, quota cooldowns could not be confirmed over, and the production acceptance quota check could not run. Optional fields now accept `null`, a malformed plan label or credit balance no longer discards the quota windows, and feature limits in the current nested `additional_rate_limits` shape are read. A malformed quota window still fails closed.
- Updated dependencies [c0248a5]
  - @opengeni/contracts@6.24.0
  - @opengeni/network@6.24.0

## 6.23.0

### Patch Changes

- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
  - @opengeni/contracts@6.23.0
  - @opengeni/network@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [d50092b]
  - @opengeni/contracts@6.22.0
  - @opengeni/network@6.22.0

## 6.21.0

### Patch Changes

- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
  - @opengeni/contracts@6.21.0
  - @opengeni/network@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/contracts@6.20.1
- @opengeni/network@6.20.1

## 6.20.0

### Patch Changes

- 6c10a4d: Switching a chat to a Codex subscription after the model edited files with native apply_patch no longer fails with `400 missing_required_parameter: input[N].status`. The Responses input schema requires `status` on apply_patch, computer, local shell and program-output items, as well as on hosted search, code interpreter and image-generation calls, but history and the Codex request normalizer kept it only for hosted calls. All of these item types now keep their status in stored history and in every request, and a type check against the OpenAI SDK fails when that list goes stale. Chats that already failed this way after apply_patch work again on Retry, without changes to stored history.

  Reasoning is also never resent as text after a model, provider or billing switch. Reasoning that the new route can't accept natively (another provider's encrypted reasoning, Claude thinking on another API, including Claude progress updates stored as assistant messages, Chat reasoning, or unsigned reasoning on Claude Chat routes) is left out of the request. Before, it was sent as "[Historical reasoning from another model]" or "[Historical reasoning without a provider signature]" assistant text, which could trip a provider's safety systems. Stored history is unchanged, so switching back to the issuing provider still replays it natively.

- Updated dependencies [ae3972e]
- Updated dependencies [e37485b]
- Updated dependencies [9c17a87]
  - @opengeni/contracts@6.20.0
  - @opengeni/network@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [a85adef]
  - @opengeni/contracts@6.19.0
  - @opengeni/network@6.19.0

## 6.18.0

### Patch Changes

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
- Updated dependencies [917393e]
  - @opengeni/contracts@6.18.0
  - @opengeni/network@6.18.0

## 6.17.0

### Patch Changes

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
  - @opengeni/contracts@6.17.0
  - @opengeni/network@6.17.0

## 6.16.0

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
  - @opengeni/contracts@6.16.0
  - @opengeni/network@6.16.0

## 6.15.0

### Patch Changes

- 19ab8c3: Update the Codex client identity to 0.167.1: the backend now refuses GPT-6.1 Sol turns from older clients.
- cd033ae: A Codex model gated above the client version Opengeni presents no longer strands turns. The version refusal ("requires a newer version of Codex") now fails the turn with `codex_client_version_rejected` and is never treated as a plan refusal, even when it carries an upgrade code. When the backend hides a model from every connected account's live model list, home-provider placement no longer waits behind another account's unrelated quota reset: it runs on capacity, and the provider's answer decides. Nothing is written against the account, so service returns as soon as the presented version is new enough.
- 850b4d5: When a model refuses encrypted reasoning that another model or account left in the chat, the failed-turn banner now says "This model can’t read earlier reasoning in this chat." and points at the model picker, instead of "The session stopped unexpectedly." Retry stays, and the provider's exact text stays behind Details. The runtime's recovery and the banner share one rule for recognising this refusal (`@opengeni/contracts/encrypted-reasoning-refusal`).
- Updated dependencies [708848c]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [dfeab20]
- Updated dependencies [9885d37]
- Updated dependencies [f22647a]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0
  - @opengeni/network@6.15.0

## 6.14.0

### Patch Changes

- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [91320a4]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0
  - @opengeni/network@6.14.0

## 6.13.0

### Patch Changes

- Updated dependencies [1c7aa2a]
  - @opengeni/contracts@6.13.0
  - @opengeni/network@6.13.0

## 6.12.0

### Patch Changes

- Updated dependencies [64fd53f]
- Updated dependencies [281af3a]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [913e2b4]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/contracts@6.12.0
  - @opengeni/network@6.12.0

## 6.11.0

### Patch Changes

- a0b081b: A session switched to another Responses provider (for example from a Codex model to an xAI model, including a turn that was waiting for capacity) now continues instead of failing with "Could not decrypt the provided encrypted_content". Encrypted reasoning can be read only by the provider that issued it, so each such reasoning item now records its issuing provider, and a request to any other provider carries the readable summary in its place ("[Historical reasoning from another model]", as Claude and Chat models already got) instead of the ciphertext. The issuing provider still receives exactly the same request bytes as before. Reasoning stored before this change has no record; if a provider refuses it, that request is sent once more with the summaries, and later requests to that provider send the summaries directly. `classifyEncryptedArtifactRejection` recognizes that refusal from any provider.
- Updated dependencies [9bb1b56]
- Updated dependencies [7e92bda]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [a505ce8]
- Updated dependencies [06606ef]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [11550b6]
- Updated dependencies [d96bc4d]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
  - @opengeni/contracts@6.11.0
  - @opengeni/network@6.11.0

## 6.10.0

### Patch Changes

- 232e713: Subscription voice no longer refuses to start when the Codex realtime remote configuration advertises a protocol version other than V3. That version is the desktop client's preference, not a requirement of the call endpoint, so the call now uses the pinned V3 model and architecture (as the Codex CLI does). A refused realtime negotiation now writes one server log line with the provider status, the failing stage, identifier-shaped provider error fields, and the call parameters with their source; the client still gets only the safe message.
- 2a27f11: Subscription voice calls are created at `/wham/realtime/calls`, with a per-call voice session id in the `Voice-Session-Id` header and `session.voice_session_id`, as the official Codex desktop app does. The fallback model used when the remote configuration is unavailable is now `gpt-live-1.1-codex`.
- Updated dependencies [c9e5547]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [b5201d5]
- Updated dependencies [b089060]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/contracts@6.10.0
  - @opengeni/network@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/contracts@6.9.0
  - @opengeni/network@6.9.0

## 6.8.0

### Patch Changes

- feaecf8: Send never does nothing without saying why. The new chat and open chat composers share one Send guard; whenever it blocks Send and no other notice already explains it, one short line under the composer says why, with at most one action. A model choice whose reasoning level or speed the account can't run (for example a saved Ultrafast speed after connecting a ChatGPT Free account, which offers GPT-6 Luna only) shows "This model can't run with the selected reasoning level or speed." with "Use supported settings". When an unavailable model is replaced automatically, the speed now follows the replacement. A Codex refusal of a model the ChatGPT account can't use ("not supported when using Codex with a ChatGPT account") is now treated as a plan refusal: that account skips the model for a while and the chat shows the plan error. Connecting a Codex account now lists the Opengeni models it offers, and warns when it offers none (`CodexConnectPoll.models`). A new chat the server refuses to start now keeps the reason under the composer until the message, model, reasoning level or speed changes, instead of only a passing toast, and the reason is specific (the model policy, an unavailable model, or a speed the model can't run) rather than "Check your input and try again". Session create refusals keep a typed `details.code` for an unavailable model and are logged with their reason and a message fingerprint instead of "unclassified". A device-code sign-in that has waited a minute now shows "Still waiting?" on every Codex and SuperGrok connect surface, not only onboarding; for ChatGPT it names the "Enable device code sign-in for Codex" setting under Settings → Security and login, which ChatGPT checks on its own page without telling Opengeni. A refused new chat words the refusals a person can hit instead of showing developer text: a model that isn't available to them (including "model is not selectable", now typed `details.code: "model_unavailable"`), and the workspace model policy (new `details.code: "model_policy"` with `reason` "credits", "provider" or "model", from the new `ModelPolicyRefusedError` in `@opengeni/contracts`). A refusal that arrives after the composer changed (more typing, or a voice link that set the model) falls back to the toast, so it is never silent, and a model policy refusal no longer offers a retry that would be refused again: every API route now types it as a nonretryable 422 with `details.code: "model_policy"`, including Send in an open chat.
- Updated dependencies [58b04d1]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/network@6.8.0

## 6.7.0

### Patch Changes

- Updated dependencies [c08233e]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0
  - @opengeni/network@6.7.0

## 6.6.0

### Patch Changes

- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
  - @opengeni/contracts@6.6.0
  - @opengeni/network@6.6.0

## 6.5.1

### Patch Changes

- Updated dependencies [f1998df]
- Updated dependencies [3f9ef93]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/contracts@6.5.0
  - @opengeni/network@6.5.0

## 6.4.0

### Patch Changes

- Updated dependencies [1f918a4]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [cdb9d27]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0
  - @opengeni/network@6.4.0

## 6.3.1

### Patch Changes

- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [c35704f]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0
  - @opengeni/network@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/network@6.2.0

## 6.1.1

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/network@6.1.0

## 6.0.2

### Patch Changes

- Updated dependencies [e1ebd25]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [aa6b340]
- Updated dependencies [12b773f]
- Updated dependencies [7f627c9]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [09972b5]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [d166d88]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/network@6.0.0

## 5.5.1

### Patch Changes

- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [a4b57e6]
- Updated dependencies [729329e]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [9c8a5d5]
  - @opengeni/contracts@5.5.0
  - @opengeni/network@5.5.0

## 5.4.2

### Patch Changes

- Updated dependencies [931325b]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [a57cfa8]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [01188c9]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [5f332c1]
- Updated dependencies [24b71c6]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/network@5.4.0

## 5.3.1

### Patch Changes

- Updated dependencies [c8ddf55]
- Updated dependencies [1988e97]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [cccd692]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [392db50]
- Updated dependencies [31bca3c]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [627b2f1]
- Updated dependencies [c307566]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [f9f0607]
- Updated dependencies [cc319f3]
- Updated dependencies [3b1d8c1]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/network@5.3.0

## 5.2.1

### Patch Changes

- e1126c2: Include bounded, content-free failure causes in Codex request audit events so operators can distinguish caller aborts, transport errors, stream resets, and consumer cancellation.
- Updated dependencies [fb72b9d]
  - @opengeni/contracts@5.2.0
  - @opengeni/network@5.2.0

## 5.1.2

### Patch Changes

- @opengeni/contracts@5.1.0
- @opengeni/network@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/contracts@5.0.0
  - @opengeni/network@5.0.0

## 4.8.0

### Patch Changes

- Updated dependencies [85fb89e]
  - @opengeni/contracts@4.8.0
  - @opengeni/network@4.8.0

## 4.7.2

### Patch Changes

- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
  - @opengeni/contracts@4.7.2
  - @opengeni/network@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/contracts@4.7.1
- @opengeni/network@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [31095f1]
  - @opengeni/contracts@4.7.0
  - @opengeni/network@4.7.0

## 4.6.1

### Patch Changes

- @opengeni/contracts@4.6.0
- @opengeni/network@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [f838cb7]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
  - @opengeni/contracts@4.5.0
  - @opengeni/network@4.5.0

## 4.4.1

### Patch Changes

- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [84b1a18]
  - @opengeni/contracts@4.4.0
  - @opengeni/network@4.4.0

## 4.3.1

### Minor Changes

- 9976132: Add pooled weekly subscription utilization, estimated plan-size weighting and reset-aware forecasts with one total remaining bar. Retain observed limit history; organization pools cover organization accounts and workspace pools cover all visible accounts available to that workspace, using each account's total usage. Show five-hour limits only when blocking an account; keep individual account details in the account list.
- 67262de: Adds the Ultrafast speed for GPT-6 Astra and GPT-6.1 Sol. When a model offers it, the model picker replaces the Fast toggle with a Speed choice (Standard, Fast, Ultrafast) and shows what the faster speeds cost: 8× usage on a ChatGPT/Codex plan, or the rate multiple on metered routes. A Codex account offers Ultrafast only when its own model list advertises the tier, so the picker shows it only when some account serving the workspace can run it, and an Ultrafast turn is placed only on such an account. Ultrafast requests use `service_tier: "ultrafast"`, and a response served at a lower tier is not counted as Ultrafast. Turns accepted before a model declared Ultrafast keep running unchanged.

### Patch Changes

- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [d1de8b4]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [23fed2a]
- Updated dependencies [e4915c1]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [724b529]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [b95784c]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/contracts@4.3.0
  - @opengeni/network@4.3.0

## 4.2.0

### Patch Changes

- Updated dependencies [641e179]
- Updated dependencies [e018445]
- Updated dependencies [5715a3e]
- Updated dependencies [47eeb80]
  - @opengeni/contracts@4.2.0
  - @opengeni/network@4.2.0

## 4.1.3

### Patch Changes

- @opengeni/contracts@4.1.2
- @opengeni/network@4.1.2

## 4.1.1

### Patch Changes

- 84688e2: Reuse familiar Codex prompt prefixes across sessions for the same person in a workspace by separating Responses cache affinity from session identity. Keep request bodies, per-session cache keys, conversation sockets, and continuation chains unchanged.
- Updated dependencies [afff3f9]
- Updated dependencies [57e3a3e]
- Updated dependencies [9be9a82]
  - @opengeni/contracts@4.1.0
  - @opengeni/network@4.1.0

## 4.0.4

### Patch Changes

- 958d157: A Codex response whose connection breaks mid-stream (a reset HTTP body or a WebSocket that closes before the response finishes) now fails as the same typed interrupted stream as one that ends without a terminal event, so the turn recovers instead of failing.
- b4a3b7f: Codex subscription requests now actually use the Responses WebSocket. The model client sends its request body as a stream, which the socket transport treated as ineligible, so every request silently went over HTTP.
- 88459ff: A Codex turn now opens its conversation's Responses WebSocket while the rest of the turn prepares, so the first model request no longer waits for the handshake (about half a second on a new connection). A request that arrives while that handshake is still in progress waits for it instead of opening a second connection, and the model SDK's own telemetry headers no longer split a conversation's connection.
- 1d24639: Reserve persistent Responses sockets for explicitly scoped conversation requests so title side requests cannot displace a warmed main connection or continuation chain. Add immutable request-receipt snapshots of local dispatch/socket timing and allowlisted response-scoped server timing, without changing model request content, prewarming, retries, or custody.
- 7bac0d9: A conversation whose Responses WebSocket drops mid-response twice within ten minutes uses HTTP for the next 30 minutes, as the Codex CLI falls back to HTTPS after repeated WebSocket failures. A completed response clears the count. Those requests report `http; reason=stream_dropped`.
- a34aebb: Responses WebSocket requests continue the previous response on the same connection: when a request extends the last completed response exactly, it sends `previous_response_id` and only the new input items, and falls back to the full request otherwise or when the provider no longer holds that response. The transport now serves the OpenAI API (`/v1/responses`) and Azure OpenAI's v1 API (`/openai/v1/responses`) as well as the Codex subscription, with one connection per conversation (`OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED`, default on). Other OpenAI-compatible hosts stay on HTTP. Each request's transport label and the model-request phase metrics say whether the input was full or incremental.

  Share lifecycle and failure policy in the network package. Use the JavaScript WebSocket implementation to release sent buffers, retain only continuation fingerprints, coalesce concurrent handshakes, and retire idle connections when credentials change. The existing durable model-step retry budget owns dropped responses; its final retry uses HTTP, with no additional retry budget or timer-based cooldown. HTTP remains selected through turn recovery and subsequent successful steps, but a new turn tries the socket again. Definitive continuation refusal settles and re-admits request custody before a full-input resend. Transport diagnostics distinguish first-request cache behavior and final-prefix startup overlap; no speculative model prewarm is sent.

- Updated dependencies [e7113e3]
- Updated dependencies [35dcfa0]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2a81601]
- Updated dependencies [b1b51e2]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [79ec9fd]
- Updated dependencies [1d24639]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
  - @opengeni/contracts@4.0.0
  - @opengeni/network@4.0.0

## 3.4.0

### Patch Changes

- 42caae1: Each Codex model request now reports how it was carried: over a new or reused Responses WebSocket, or over HTTP with the reason the socket did not carry it (not a streaming request, connection busy, handshake failed or backing off, or no socket transport in the path). The request audit event carries it as `transport`, and the model-request phase metrics gain a bounded `transport` label, so per-step latency can be compared by transport.
- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0
  - @opengeni/network@3.4.0

## 3.3.0

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/contracts@3.3.0
  - @opengeni/network@3.3.0

## 3.2.2

### Patch Changes

- Updated dependencies [a0c35a1]
  - @opengeni/contracts@3.2.0
  - @opengeni/network@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies [17d61c6]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
  - @opengeni/contracts@3.1.0
  - @opengeni/network@3.1.0

## 3.0.0

### Patch Changes

- Updated dependencies [501bb83]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/contracts@3.0.0
  - @opengeni/network@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [2ea5f7b]
  - @opengeni/contracts@2.0.1
  - @opengeni/network@2.0.1

## 2.0.0

### Patch Changes

- 4532435: Codex Apps keeps working when a workspace routes models through its organization's Codex accounts. The workspace's designated Apps account now loads, and its token refreshes persist, through the Apps designation itself instead of the model-routing pool; that authority still reaches only the designated account, owned by this workspace and its current owner. Turning Apps off (`DELETE /v1/workspaces/:workspaceId/codex/apps`) now works in every routing mode, so `apps.canDisable` is accurate.

  Apps no longer posts an authorization card every time it sets up a turn. A card appears only when an Apps tool call needs one, at most once per turn, and an unusable designated account is reported with the new `tool.auth_needed` reason `designated_credential_unavailable` instead of `refresh_failed`. Clients should treat unknown reasons generically, as before.

- 851cbdc: Protect Codex extra credits by default, add revocable per-account spending consent with included-allowance-first rotation, and allow organization accounts to pause without disconnecting. Preserve unknown balances as null in usage responses.
- d393b9b: A Codex turn survives a brief provider 5xx again. An HTTP 5xx answer from the provider (for example a 503 after an upstream reset) is now recorded as a definite refusal rather than an unknown outcome, so the client's normal retry can send a new request instead of the whole turn failing. Timeouts (408, 504), conflicts (409) and missing responses stay ambiguous and are not replayed.
- 6d5f287: Wait for Codex stream-failure request settlement before exposing the provider error to the worker, including a final buffered failure without a trailing blank separator. Preserve the provider diagnostic when terminal auditing or settlement rejects. A slow refusal receipt previously made transient overload skip same-turn recovery; failed settlement still prevents replay.
- 0eae048: Treat a failure the provider declares inside a Codex response stream (`response.failed`, `error`, `response.incomplete`, for example "servers are currently overloaded") as a definite answer when no completed output preceded it, the same as an HTTP 5xx status. Previously only account refusals were definite, so a transient overload recorded the request as an unresolved outcome and failed the turn as non-retryable. A failure after completed output, or a stream that ends without any terminal event, stays unresolved.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [e03f1ff]
- Updated dependencies [c2f4153]
- Updated dependencies [de2d721]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [6861501]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [f96605f]
- Updated dependencies [496ce55]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [ce7b403]
- Updated dependencies [445baf4]
- Updated dependencies [5b4a738]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [c13d080]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [8e878ac]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [4cb80a9]
- Updated dependencies [eb68b58]
- Updated dependencies [38b1ba1]
- Updated dependencies [6960770]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [63bf721]
- Updated dependencies [3a4a435]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [71c42bf]
- Updated dependencies [a390b9e]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [7ce535f]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [a91718c]
  - @opengeni/contracts@2.0.0
  - @opengeni/network@2.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [6384dbd]
  - @opengeni/contracts@1.4.4
  - @opengeni/network@1.4.4

## 1.4.3

### Patch Changes

- @opengeni/contracts@1.4.3
- @opengeni/network@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/contracts@1.4.2
- @opengeni/network@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [9145bad]
- Updated dependencies [f290348]
  - @opengeni/contracts@1.4.1
  - @opengeni/network@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [bd9521c]
- Updated dependencies [08ce841]
- Updated dependencies [673bb53]
  - @opengeni/contracts@1.4.0
  - @opengeni/network@1.4.0

## 1.3.0

### Patch Changes

- Updated dependencies [178b5ae]
- Updated dependencies [414d416]
  - @opengeni/contracts@1.3.0
  - @opengeni/network@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/contracts@1.2.0
  - @opengeni/network@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
  - @opengeni/contracts@1.1.0
  - @opengeni/network@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [4476ca7]
- Updated dependencies [e16aa17]
  - @opengeni/contracts@1.0.1
  - @opengeni/network@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 0.2.33

### Patch Changes

- Updated dependencies [aa41b15]
- Updated dependencies [af57cf9]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3cc26b5]
- Updated dependencies [3395acc]
- Updated dependencies [18216d2]
- Updated dependencies [746464c]
- Updated dependencies [6cdc0aa]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
  - @opengeni/contracts@5.8.0
  - @opengeni/network@0.3.2

## 0.2.32

### Patch Changes

- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [cbb3e36]
- Updated dependencies [479ec20]
- Updated dependencies [70af8bb]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0

## 0.2.31

### Patch Changes

- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0

## 0.2.30

### Patch Changes

- 04640d1: Use live Codex account catalogs for browser and agent model choices and automatic new-session defaults. Require exact model support on every permitted serving account, refresh expired credentials, and preserve provider unsupported-model explanations through the OpenAI SDK error envelope.
- Updated dependencies [a6ff780]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [fd5fb34]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [3545ca3]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
  - @opengeni/contracts@5.5.0

## 0.2.29

### Patch Changes

- 8019cac: A Codex request for a model the resolver doesn't recognize is sent unchanged, so the provider rejects it visibly. Previously it was silently rewritten to the first fallback model (`gpt-6-astra`). For example, a session set to `codex/gpt-6.1-sol` ran on Astra without any indication. The resolver now also matches against the active catalog's exact upstream slugs.
- e14db2a: Recognize a ChatGPT account whose plan no longer includes the requested Codex
  model (an explicit plan refusal, `usage_not_included`, or an empty HTTP 400).
  The worker re-checks the account's current plan, excludes that account for that
  model only, and moves the same turn to another eligible account, or fails with a
  typed `codex_plan_entitlement` or `codex_request_rejected` code and plain copy.
  Plan metadata now refreshes from token refreshes and usage reads, a plan change
  is recorded as lasting evidence, the remote compaction request takes the same
  path, and each exclusion expires after 24 hours. Codex accounts report
  `planCheckedAt`, `planChangedFrom`, `planChangedAt`, and `planExcludedModels`.
- e917ce3: Update the Codex client identity to 0.159.2 so model discovery and inference can access GPT-6.1 Sol.
- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [3f9c757]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [8669490]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [30414a0]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [bcd9988]
- Updated dependencies [d1f4724]
  - @opengeni/contracts@5.4.0

## 0.2.28

### Patch Changes

- Updated dependencies [1842911]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [3aab8f9]
  - @opengeni/contracts@5.3.0

## 0.2.27

### Patch Changes

- Updated dependencies [084616e]
- Updated dependencies [1a427e0]
- Updated dependencies [6eb431b]
- Updated dependencies [48a8774]
- Updated dependencies [e422b62]
- Updated dependencies [bd365b7]
  - @opengeni/contracts@5.2.0

## 0.2.26

### Patch Changes

- d0b5efd: Preserve provider-hosted tool call status through history persistence and Codex request normalization. Hosted search, code interpreter and image-generation calls require this field on replay; function and message annotations retain their existing compatibility behavior.
- Updated dependencies [23f4717]
  - @opengeni/contracts@5.1.1

## 0.2.25

### Patch Changes

- a642885: Update the reviewed Codex client version to stable 0.156.0, keeping discovery query and transport identity aligned.

## 0.2.24

### Patch Changes

- c387603: Classify streaming response completion after parsing the final SSE block, so successful responses without a trailing blank separator do not produce false failed-request telemetry. Preserve genuine missing-terminal and provider failures and exactly one terminal audit event per attempt.
- ac006ef: Add opt-in durable GPT-6 Astra reasoning effort updates with a stable request-level baseline, retry fencing, SDK replay, and explicit compaction restoration. Disabled by default pending live backend verification.

## 0.2.23

### Patch Changes

- 750060c: Support inline HTML visualizations, retained images, and embedded Sites in chat. Add a plain HTML Site client, preserve application request headers through the shared bridge, document visualization workflows, and use Image 2.5 Sunburst for Codex image generation.

## 0.2.22

### Patch Changes

- 694c1ff: Add GPT-6 Astra to the static Codex subscription catalog using the current Codex client version and the existing 272k context policy.
- Updated dependencies [52cf486]
- Updated dependencies [92cdc31]
  - @opengeni/network@0.3.1

## 0.2.21

### Patch Changes

- Updated dependencies [876396d]
  - @opengeni/network@0.3.0

## 0.2.20

### Patch Changes

- 4fb337b: Reconcile stale Codex quota cooldowns from authoritative live usage without clearing generic rate limits or concurrently newer refusals.

## 0.2.19

### Patch Changes

- Updated dependencies [16387c3]
  - @opengeni/network@0.2.3

## 0.2.18

### Patch Changes

- 1cd0eb0: Omit Responses output-only item `status` when persisting conversation history, and omit opaque `encrypted_content` from the portable compaction temporary copy, so SuperGrok-origin portable sessions can continue and compact on Codex. Keep the Codex wire strip as defense for already-stored rows and mid-turn SDK items. Durable history is not rewritten on a model switch.

## 0.2.17

### Patch Changes

- 944be7f: Reduce and attribute turn startup latency with lazy sandbox defaults for local development, bounded validator reuse, parallel durable input reads, exact stale-Docker recovery, and low-cardinality worker, runtime, credential, and provider preparation diagnostics.

## 0.2.16

### Patch Changes

- 73d34d6: Fence provider model-request terminal outcomes and expose bounded request lifecycle diagnostics for headers, first byte, and semantic completion.

## 0.2.15

### Patch Changes

- Updated dependencies [2f4ce5e]
  - @opengeni/network@0.2.2

## 0.2.14

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.
- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
  - @opengeni/network@0.2.1

## 0.2.13

### Patch Changes

- 43d45c6: Keep saved voice recordings on their original retry deadline during live UI renders, and normalize connector tool results whose optional structured payload is null without changing tool routing.

## 0.2.12

### Patch Changes

- 30a0b9a: Preserve internal content exactly, replace heuristic rewriting with lossless persistence, and keep public telemetry on reviewed structural projections.

## 0.2.11

### Patch Changes

- 69bc207: Keep Codex history canonical across subscriptions and providers, separate optional owner-designated Codex Apps authority from inference allocation, and fence Apps authorization through each remote request.

## 0.2.10

### Patch Changes

- 4f15920: Add an authorized, server-mediated connected-Codex GPT-Live V3 WebRTC SDP path with credential-safe negotiation and browser lifecycle helpers.

## 0.2.9

### Patch Changes

- c52acc0: Ship Fast latency mode with turn-column inheritance, Codex ChatGPT honor-skip for response service_tier, and model picker UX polish.

## 0.2.8

### Patch Changes

- 6d167f4: Recover exact Codex encrypted-artifact rejections without deleting durable conversation truth, and make maintenance migration protocol activation part of the canonical migration transaction.

## 0.2.7

### Patch Changes

- bdd531c: Make Codex subscription response timeouts recoverable without blindly replaying partially observed model work. The transport now assigns a durable request identity, records attempt-fenced start/headers/first-byte/terminal metadata, enforces explicit headers, stream-idle, and whole-request deadlines, and retries once only before any response is observed. Exhausted or partial-stream timeouts retain a typed failure class and return the durable session to its existing retryable recovery path instead of hard-failing it with the opaque OpenAI SDK `Request timed out.` error. External cancellation remains authoritative, the SDK retry budget remains disabled, and Codex subscription turns keep their existing zero-credit billing path.

## 0.2.6

### Patch Changes

- 229902b: Add trustworthy per-subscription Codex quota/reset-credit overview and allocator OCC controls, plus an owning-human managed-cookie-only reset redemption flow with durable ambiguity-safe provider idempotency.

## 0.2.5

### Patch Changes

- Bound model-facing tool output, complete input accounting, compact session discovery,
  event and realtime projections, authorized evidence retrieval, and compaction failure
  convergence with explicit truncation and loss metadata throughout the output lifecycle.
  Session event `latest` lookups are now class-exclusive across REST, MCP, and SDK clients.
  Updated-order session discovery now uses a transactional workspace activity-revision fence,
  and the workspace-control bounds migration rewrites only historical cap violations.

## 0.2.4

### Patch Changes

- 14ce2e3: Bound model-facing textual tool output with Codex-compatible, replay-idempotent semantics, account
  for complete current model input, make compaction failure/progress transitions
  durable and convergent, and replace recursive session discovery with a compact
  paginated projection.

## 0.2.3

### Patch Changes

- 6882ff2: Reuse the failed turn identity across database and workflow child-terminal producers so one failure cannot enqueue two parent updates. Bind the Codex subscription client header and compaction documentation to latest stable Codex CLI 0.144.5.

## 0.2.2

### Patch Changes

- ec508d4: Proactive context compaction now actually fires on the codex-subscription path: codex models declare their real (empirically measured) context window instead of inheriting the 1.05M global default, and the default compaction trigger moves from 60% to 90% of the declared window — compact as late as possible now that the window base is honest, with the reactive compact-on-reject ladder absorbing any overshoot.
- 58c78c6: Send a stable `session_id` header on every codex-subscription request. This is the backend's sticky prompt-cache-routing key: measured with byte-identical ~99k-token gpt-5.6-sol requests on one idle account, repeat requests WITHOUT the header hit the prompt cache only ~50% of the time (a per-request routing lottery across cache shards — matching the production fleet's 48.6% token-weighted hit rate), while WITH a stable session_id 10/10 requests hit at the 99.0% ceiling. Codex CLI always sends this header (its own last-3-days token-weighted rate on the same account is 94%); `prompt_cache_key` in the body only influences routing and does not pin it. The worker supplies the OpenGeni sessionId — the same value already used for `prompt_cache_key` — so routing and cache key agree, and the compaction summarizer (same request context) rides the same warm shard. Requests without a session context are unchanged.
- faf1487: Add workspace-local, holder-fenced Codex subscription leases with deterministic
  fairness across worker replicas, explicit allocator eligibility, and
  failure-classified same-turn failover. All-exhausted active goals now persist one
  generation- and policy-fenced capacity waiter, wake from authoritative reset
  timers or revisioned capacity mutations, survive Temporal restart and
  continue-as-new, and enqueue at most one normal continuation without synthetic
  user messages, full-turn replay, provider/model rewriting, or automatic
  entitlement redemption.

  Expose a generic accepted-turn policy-scope and per-scope unavailable-diagnostic
  seam for future named pools while resolving exact live/frozen same-turn reuse
  before membership filtering. Preserve manual versus policy pin semantics and
  session-sharded cache affinity without moving an in-flight lease or the legacy
  workspace pointer for policy homes.

## 0.2.1

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.
