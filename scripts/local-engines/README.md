# Local chat engine trial

This development harness runs one person's Claude Code or Cursor Local conversations next to an ordinary local Opengeni stack. It does not enable Cursor Cloud, share credentials between users, or change an existing subscription connection. Local execution still sends prompts and tool results to the provider. Use synthetic text-only chats with no secrets.

## Start on Linux

Use Node 22.24 or later, Bun as pinned in the repository and the [local stack](../../docs/local-development.md) on the same machine. Run the following from the repository root. Install the optional dependencies separately:

```sh
npm install --prefix scripts/local-engines --ignore-scripts --no-audit --no-fund --package-lock=false
export LOCAL_CHAT_KEY="$(openssl rand -hex 32)"
```

Only the API, worker and this process need the same random `LOCAL_CHAT_KEY`. Do not put provider credentials in the worker environment. In a separate shell for the harness, configure one or both engines:

- Claude Code: install the official `claude` program. Sign in directly with `CLAUDE_CONFIG_DIR="$PWD/.agent/claude-profile" claude auth login` using a clean, dedicated profile. Check `claude auth status` with that same directory. The launcher gives the CLI the profile path, not a token or API key. Keep this profile private; Claude Code stores its own transcripts there.
- Cursor: set `CURSOR_FIRST` in the harness environment only, from the chosen account's credential store. The account must allow custom system prompts. The trial refuses to discard the host instructions if Cursor rejects them. Verify the model, included allowance and charges with the account owner first.

Choose model IDs and context limits supported by each account. Example configuration (remove unavailable entries):

```sh
export LOCAL_CHAT_MODELS='[{"id":"primary","engine":"claude","model":"sonnet","contextWindowTokens":200000,"configDir":".agent/claude-profile"},{"id":"second","engine":"cursor","model":"composer-2","contextWindowTokens":128000,"apiKeyEnv":"CURSOR_FIRST"}]'
node --experimental-strip-types scripts/local-engines/start.ts
```

Use separate IDs and profiles or environment names for separate accounts. There is no rotation or fallback. The listener binds to 127.0.0.1 on `LOCAL_CHAT_PORT` (default 4021). Add its printed JSON entries to the local API and worker's [provider registry](../../docs/model-providers.md#extra-openai-compatible-servers--opengeni_model_providers_json). Keep any existing entries. Start the local stack with environment and access mode `local`, then select the labelled model in a new chat. Stop the harness with Ctrl+C when finished and remove its registry entry. It is not part of the stack's startup or shutdown.

## What to verify

Run `bun test scripts/local-engines/bridge.test.ts apps/worker/test/prompt-cache-key.test.ts` and `node --experimental-strip-types scripts/local-engines/check-cursor.ts`. The latter loads the SDK but substitutes the agent at creation; neither check needs provider access. For a live check, request a harmless approval-gated tool on synthetic data. Reject it, then approve a new request. Confirm zero and one executions respectively in the host history, then ask a follow-up and inspect provider usage for cache reads and writes. Check billed usage separately.

## Boundaries

- Only two callbacks are advertised: `discover` and `invoke`. They cannot run a host tool. The latter returns a function call to the worker and waits for a matching tool result. The worker owns authorization, tool search, execution and persistence. Simultaneous callbacks are serialized. Native shell, file and agent tools are not offered.
- The worker keeps its original conversation. The harness tracks a digest of the prior projection, sends only appended messages to warm engines, and rebuilds from the text history on a changed model, catalog, prefix or lost process. A cold reconstruction is not native role or reasoning replay and may lose cache reuse. Do not infer a cache hit from an engine resuming.
- The harness retains a chat handle until shutdown or replacement. A suspended call can keep a process open while awaiting approval. Stop the harness to release abandoned calls. Its duplicate checks are in memory, not a durable execution ledger. If a turn failed ambiguously, check host receipts before continuing.
- No image, audio or file-part support, streaming partial replies, native internal event history or subscription balance reporting. Usage is reported when a run finishes, not per intermediate request; interrupted runs may be missing usage. Do not use for billing. No guarantee of hosted approval timeouts, distributed failover or equivalent context limits.
