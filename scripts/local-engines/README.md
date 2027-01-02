# Local engines

This service runs a provider's own agent software behind Opengeni's chat. It has three uses:

- **Connected Cursor accounts.** Opengeni keeps the accounts, chooses one per chat and sends its key with each request. See [Cursor subscription](../../docs/model-providers.md#cursor-subscription-experimental-disabled-by-default). `docker/local-engines.Dockerfile` and the chart's `localEngines` deploy it. `LOCAL_CHAT_HOST`, `LOCAL_CHAT_PORT` and `LOCAL_CHAT_ROOT` set the address and the folder for open chats. `LOCAL_CHAT_PROCESSES` (the chart's `localEngines.processes`, 1 by default) shares the chats among several processes in the same container. One process uses at most about one processor core, which makes many busy chats wait for each other. A chat always stays with the same process, and a process that ends is started again without stopping the others. Changing the number ends open chats' processes, and Opengeni's history rebuilds them.
- **Claude Code on connected Claude accounts.** Opengeni sends Claude's own Messages requests here with the leased account's token. See [Claude Code engine](../../docs/model-providers.md#claude-code-engine-experimental-disabled-by-default).
- **A local trial**, described below, where you configure the accounts on the service itself.

## Local trial

The trial runs one person's Claude Code CLI or Cursor SDK Local conversations next to a local Opengeni stack. It does not launch Cursor Cloud Agents, share credentials between users, or change an existing subscription connection. Local execution still sends prompts, images and tool results to the provider. Use synthetic chats with no secrets, billing disabled and additional usage off in the provider account.

## Start on Linux

Use Node 22.24 or later, Bun as pinned in the repository and the [local stack](../../docs/local-development.md) on the same machine. Run the following from the repository root. Install the optional dependencies separately:

```sh
npm install --prefix scripts/local-engines --ignore-scripts --no-audit --no-fund --package-lock=false
export LOCAL_CHAT_KEY="$(openssl rand -hex 32)"
```

Only the API, worker and this process need the same random `LOCAL_CHAT_KEY`. Do not put provider credentials in the worker environment. In a separate shell for the harness, configure one or both engines:

- Claude Code: install the official `claude` program. Sign in directly with `CLAUDE_CONFIG_DIR="$PWD/.agent/claude-profile" claude auth login --claudeai` using a clean, dedicated profile. The launcher checks `claude auth status --json` for a first-party Pro or Max account at startup and whenever it starts a chat's process. It gives the CLI the profile path, not a token or API key. A sign-in check cannot verify remaining allowance or whether extra usage is enabled.
- Cursor: set `CURSOR_FIRST` in the harness environment only, from the chosen account's credential store. Use a CLI/SDK key. The default `instructions: "system"` requires account access to custom prompts. The separate `instructions: "project"` option puts host instructions in an always-on rule in an in-memory project. This **keeps Cursor's own system prompt**. The two modes do not give the host equal priority. There is no automatic fallback.

Choose model IDs and context limits supported by each account. Example configuration (remove unavailable entries):

```sh
export LOCAL_CHAT_MODELS='[{"id":"primary","engine":"claude","model":"claude-sonnet-5-5","contextWindowTokens":200000,"configDir":".agent/claude-profile"},{"id":"second","engine":"cursor","model":"composer-2.5","contextWindowTokens":128000,"apiKeyEnv":"CURSOR_FIRST","instructions":"project"}]'
node --experimental-strip-types scripts/local-engines/start.ts
```

Use separate IDs and profiles or environment names for separate accounts. Accounts configured here have no rotation or fallback. The listener binds to 127.0.0.1 on `LOCAL_CHAT_PORT` (default 4021). Add its printed JSON entries to the local API and worker's [provider registry](../../docs/model-providers.md#extra-openai-compatible-servers--opengeni_model_providers_json). Keep any existing entries. Start the local stack with environment and access mode `local`, then select the labelled model in a new chat. Stop the harness with Ctrl+C when finished and remove its registry entry. It is not part of the stack's startup or shutdown.

## What to verify

Run `bun test scripts/local-engines/bridge.test.ts apps/worker/test/prompt-cache-key.test.ts` and `node --experimental-strip-types scripts/local-engines/check-cursor.ts`. The latter loads the SDK but substitutes the agent at creation; neither check needs provider access. For a live check, request a harmless approval-gated tool on synthetic data. Reject it, then approve a new request. Confirm zero and one executions respectively in the host history, then ask a follow-up and inspect provider usage for cache reads and writes. Check billed usage separately.

## Boundaries

- Only two callbacks are advertised: `discover` and `invoke`. They cannot run a host tool. The latter returns a function call to the worker and waits for a matching tool result. The worker owns authorization, tool search, execution and persistence. Simultaneous callbacks are serialized. Native shell, file and agent tools are not offered.
- The worker stores user messages, visible assistant output and host tool calls and results. Deltas stream while the request is open. Goals, timers and schedules stay in the host. Vendor reasoning, local schema lookups and internal summaries are not a second host chat.
- Each active Claude Code chat is one open CLI process holding one conversation. Host Steer interrupts the current answer and sends the new message to that same process. When the person steers while a tool runs, the message goes in together with the tool's receipt, and parallel requests the host has not seen yet do not run. Cursor's agent also stays open after an interruption, but usually forgets the message it was answering and cannot take a message mid-turn, so the service stops the turn and sends the unanswered messages, and any tool receipt, as its next turn.
- User and host tool images travel as native blocks, including on cold replay. Only inline PNG, JPEG, GIF and WebP data URLs are accepted. Remote image URLs, audio and arbitrary file parts are unsupported. Cold reconstruction projects history into a labelled transcript with separate images, not native roles.
- The host's history is the only source of truth. A matching account, model, instructions, loopback key, session and completed host prefix allow the engine to continue its own conversation; otherwise the chat is rebuilt from host history. After ten idle seconds the process ends, and the next message resumes the same conversation. Files of a chat unused for an hour are removed. Nothing is copied or forked. A missing native record can fail the current request; a later host retry rebuilds. Never infer a cache hit from resume alone.
- An approval can keep a process open. If the process is lost, the host can supply the paired receipt on restart. During recovery the first exact repeat of that last call returns the saved receipt; asked for again, it is a new call. A process that waits for a tool or an approval for more than an hour is closed, and the host's history rebuilds the chat when the result comes. This does not guarantee exactly-once effects when an action ran but the host did not record the result. Check receipts before retrying ambiguous failures.

## Measurements and cleanup

The bridge returns counts since the last host reply, including cache reads and writes, reported write lifetimes and reasoning tokens. `usage.jsonl` separates native `call` records from `reply` totals and the last observed `interrupted` snapshot. Do not add these together. Interrupted counts can be partial or absent. A single host reply can include multiple provider calls. The local, billing-disabled registry uses explicit Claude model names for list comparisons and separates five-minute and one-hour writes. Connected accounts' Cursor models always run at standard speed, Claude with the largest context (same price per token) and the others with the smallest; Cursor's own default can be a faster or longer variant at a higher price. SDK counters and provider export totals can differ. Matched SDK receipts are separate from estimates. Missing receipts are not zero. These comparisons must not be used to debit a user or infer remaining subscription quota.

Stop the harness before cleaning up. Its private `.agent/local-engines` directory holds checkpoints, SDK history, instructions and diagnostics. Claude keeps its own session files in the dedicated profile. Sign out with `claude auth logout` scoped to that profile, revoke any temporary Cursor key, then remove only the test directories you created. Do not commit them.
