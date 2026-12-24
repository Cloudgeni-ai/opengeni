# The agent loop

Calls the model, runs the tools it asks for, and goes on until the model
answers, a tool ends the run, or a call needs a person's approval. `run.ts` is
the place to start reading.

It began as a copy of the loop in `@openai/agents-core` 0.14.3 (MIT, see
`LICENSE`). Agents, tools, model clients, MCP and sandboxes still come from that
package. Only its public entries are used, because hosts install
`@opengeni/runtime` with the SDK as published.

## The history of a run

`RunState.history` is one list that only grows. The loop adds a model response in
one place, as one unit: an answer before its items are announced, a response with
calls once every call has its result. What is in the list is never changed, moved
or removed, because requests have sent it and the worker has saved it. Tests freeze
every item to keep it so (`scripts/test/frozen-history.ts`).

## Helpers that repeat the SDK's

The SDK doesn't export these. Compare them with the named file, under
`packages/agents-core/src/runner` in the SDK's repository, when the SDK is
upgraded.

| Here | In the SDK 0.14.3 |
| --- | --- |
| `cancellation.ts` | `siblingCancellation.ts`; `isAbortError` in `../utils/abortSignals.ts` |
| `conversation.ts`: `applyCallModelInputFilter` | `conversation.ts` |
| `items.ts` | `items.ts` |
| `model-outputs.ts`: `processModelResponse` | `modelOutputs.ts` |
| `model-settings.ts` | `modelSettings.ts` |
| `streaming.ts`: `getRunItemStreamEventName` | `streaming.ts` |
| `tool-execution.ts`: `executeFunctionToolCalls`, `getToolCallOutputItem`, `checkForFinalOutputFromTools` | `toolExecution.ts` |
| `tool-identity.ts`: `serializeTool` | `../utils/serialize.ts` |
| `tool-output-normalization.ts` | `toolOutputNormalization.ts` |
| `tool-result-correlation.ts` | `toolResultCorrelation.ts` |
| `tool-search.ts` | `toolSearch.ts` |
| `tracing.ts`: spans and their usage | `tracing.ts`, `usageTracking.ts` |
| `turn-resolution.ts`: `resolveTurnAfterModelResponse` | `turnResolution.ts` |

## What the SDK's loop does and this one doesn't

Left out on purpose, because no turn uses it:

- **Refused before the first model call:** handoffs, agent-level input and output
  guardrails, an output type, a stored prompt, and stopping at a tool by name.
  Input guardrails on a single tool do run.
- **The run fails if the model asks for it:** computer, shell and program calls.
- **History elsewhere:** sessions, and conversations the provider keeps
  (`conversationId`, `previousResponseId`). The caller owns the history and sends
  all of it.
- **Saved runs:** a run can't be serialized and resumed. A paused turn starts a
  new run from the stored history.
- **Retrying a model call** (`modelSettings.retry`). The model clients and the
  worker decide what is sent again.
- **Clearing `toolChoice` after a tool ran** (`resetToolChoice`). No turn forces a
  tool.
- **Telling the provider about calls that were open when a run was stopped.** Only
  a history kept by the provider needs it; the worker closes open calls in ours.
- **Runs that don't stream**, and the SDK's `agent_start` and agent-level events.
- **Tools made with `toolNamespace()`.**
