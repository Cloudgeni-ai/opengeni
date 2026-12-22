import type { ModelRequest } from "@openai/agents";
import { type ClaudeNativeModelProfile, claudeNativeModelProfile } from "@opengeni/config";
import { createHash } from "node:crypto";
import type { AnthropicRequestError } from "../anthropic-request-error";
import { anthropicSearchAccountScope } from "../anthropic-web-search";
import { isCompactionSummary } from "../context-compaction";
import { claudeSignedThinkingBlock, claudeThinkingFingerprint } from "../opaque-reasoning-replay";
import { artifactOrigin } from "../provider-history-adapter";
import type { ClaudeRequestProvider } from "./request";
import { type Json, type Message, object } from "./values";

/**
 * Claude refused a signed thinking block that the request replayed: its
 * signature is bound to a different prefix (system prompt, tools, earlier
 * messages), model, organization or platform than this request has.
 */
export const CLAUDE_REASONING_REPLAY_REJECTED = "anthropic_reasoning_replay_rejected";

export const REASONING_REPLAY_REJECTION =
  /\binvalid\W+(?:signature|data)\W+in\W+(?:redacted_)?thinking\W+block\b|\bthinking\W+block\b[^.]{0,80}\bbound to a different\b/i;

/**
 * The binding a signed thinking block issued for this request is valid under,
 * recorded on it and compared on every later request (see
 * opaque-reasoning-replay). Anthropic binds a signature to the organization,
 * platform and model that issued it; a prefix-bound model's signature also
 * binds the system prompt, which a session can change between turns (for
 * example a repository Skill added mid-chat); that is what Claude's refusal
 * names. Tools are left out: loading a tool changes them between requests of
 * one turn. Earlier messages change only through compaction, which resets the
 * prefix explicitly. Any other refusal is caught by the one retry. A digest
 * keeps credentials and prompt text out of stored history. A prefix-bound
 * model's binding keeps the system prompt as its own last part, so a later
 * request can tell a block issued under another system prompt of the same
 * model and account (which Claude's `drop_block` covers) from one issued
 * under another model or account (which Claude refuses).
 */
export function claudeReplayScope(
  request: Pick<ModelRequest, "systemInstructions">,
  model: string,
  provider: ClaudeRequestProvider,
  profile: ClaudeNativeModelProfile | undefined = claudeNativeModelProfile(model),
): string {
  const account = claudeAccountScope(model, provider);
  return profile?.prefixBoundThinking
    ? `${account}:${digest22(createHash("sha256").update(request.systemInstructions ?? ""))}`
    : account;
}

/** The model, platform and account part of `claudeReplayScope`. */
export function claudeAccountScope(model: string, provider: ClaudeRequestProvider): string {
  return `claude:${model}:${digest22(accountBinding(provider))}`;
}

/**
 * The single-digest binding recorded before the system prompt became its own
 * part, still matched so blocks recorded under it keep rendering as before.
 */
export function legacyClaudeReplayScope(
  request: Pick<ModelRequest, "systemInstructions">,
  model: string,
  provider: ClaudeRequestProvider,
  profile: ClaudeNativeModelProfile | undefined,
): string | undefined {
  if (!profile?.prefixBoundThinking) return undefined;
  const binding = accountBinding(provider)
    .update("\0")
    .update(request.systemInstructions ?? "");
  return `claude:${model}:${digest22(binding)}`;
}

function accountBinding(provider: ClaudeRequestProvider) {
  return createHash("sha256")
    .update(provider.baseUrl ?? "https://api.anthropic.com/v1")
    .update("\0")
    .update(anthropicSearchAccountScope(provider) ?? `provider:${provider.id}`);
}

function digest22(hash: ReturnType<typeof createHash>): string {
  return hash.digest("base64url").slice(0, 22);
}

/**
 * Whether Claude itself receives `drop_block` as sent: Claude's own API does
 * (production reports the blocks it drops); a gateway may strip it, and
 * Bedrock may refuse its beta, so neither is counted on.
 */
export function honorsDropBlock(provider: ClaudeRequestProvider): boolean {
  if (provider.bedrock) return false;
  try {
    return new URL(provider.baseUrl ?? "https://api.anthropic.com/v1").host === "api.anthropic.com";
  } catch {
    return false;
  }
}

/**
 * Whether a request carries Claude's `drop_block` (see `prepare`): a
 * prefix-bound model's request that thinks, or that holds a reset prefix
 * without forcing a tool.
 */
export function claudeDropsStaleThinking(
  profile: ClaudeNativeModelProfile | undefined,
  request: { thinking: boolean; resetsPrefix: boolean; forcesTool: boolean },
): boolean {
  return (
    profile?.prefixBoundThinking === true &&
    (request.thinking || (request.resetsPrefix && !request.forcesTool))
  );
}

/** A request whose history a compaction checkpoint replaced. */
export function resetsThinkingPrefix(
  request: Pick<ModelRequest, "input" | "modelSettings">,
): boolean {
  return (
    request.modelSettings.providerData?.opengeni_portable_compaction === true ||
    (Array.isArray(request.input) && request.input.some(isCompactionSummary))
  );
}

/**
 * Which signed thinking goes back natively. The rule is append-stable: whether
 * a block is sent depends only on the block, the messages before it and
 * request-wide settings that reset the cached prefix anyway (model, account,
 * system prompt, thinking mode, a compaction summary), never on messages after
 * it. So appending a message (a new user turn, a machine continuation, a
 * checkpoint's prompt) never changes how an earlier request's history renders.
 *
 * A block goes back natively when it was issued under this request's binding
 * (`claudeReplayScope`), or under another system prompt of the same model and
 * account while the request carries Claude's `drop_block`: Claude itself then
 * leaves out a block whose prefix no longer matches, keeps it when it does,
 * and the prefix stays what the earlier request sent. Otherwise (another model
 * or account, which Claude refuses, or another system prompt without
 * `drop_block`) the block is left out, wherever it sits. Claude binds every
 * block to the prefix before it, so once a block of a turn is left out, the
 * later blocks of that turn are too; a user message that is not only tool
 * results starts the next turn. A refusal is still caught by the retry.
 *
 * Thinking is never resent as readable text: Claude's own reasoning shown
 * back to it as assistant text can trip Claude's safety systems, which refuse
 * the whole request and every retry of it (a turn "blocked by Claude's safety
 * systems"). Native blocks do not: Claude reads or drops them itself.
 */
export function omitThinkingUnderOtherBinding(
  messages: Message[],
  origins: ReadonlyMap<string, string>,
  binding: {
    scope: string;
    legacyScope: string | undefined;
    /** Set when the request carries `drop_block`: this model and account's scope. */
    dropsStaleBlocksFor: string | undefined;
  },
): void {
  if (!origins.size) return;
  const native = (origin: string | undefined) =>
    origin === undefined ||
    origin === binding.scope ||
    origin === binding.legacyScope ||
    (binding.dropsStaleBlocksFor !== undefined &&
      origin.startsWith(`${binding.dropsStaleBlocksFor}:`));
  let omitted = false;
  for (const message of messages) {
    if (message.role === "user" && message.content.some((block) => block.type !== "tool_result"))
      omitted = false;
    if (message.role !== "assistant") continue;
    message.content = message.content.filter((block) => {
      const fingerprint = claudeThinkingFingerprint(block);
      if (!fingerprint) return true;
      if (!omitted && native(origins.get(fingerprint))) return true;
      omitted = true;
      return false;
    });
  }
}

/**
 * Messages with no content left (an assistant message that held only thinking
 * that was left out) are removed, and the neighbours they separated are joined
 * when they share a role, as Claude would join them. This depends only on the
 * messages themselves, so every later request reproduces the same prefix.
 */
export function withoutEmptyMessages(messages: Message[]): Message[] {
  const kept: Message[] = [];
  for (const message of messages) {
    if (!message.content.length) continue;
    const previous = kept.at(-1);
    if (previous?.role === message.role) previous.content.push(...message.content);
    else kept.push(message);
  }
  return kept;
}

/** The binding recorded on each signed thinking block of a request's history. */
export function recordedThinkingOrigins(input: ModelRequest["input"]): Map<string, string> {
  const origins = new Map<string, string>();
  if (typeof input === "string") return origins;
  for (const raw of input as unknown[]) {
    const item = object(raw);
    const block = claudeSignedThinkingBlock(item);
    const origin = block ? artifactOrigin(item) : undefined;
    if (block && origin !== undefined) origins.set(claudeThinkingFingerprint(block)!, origin);
  }
  return origins;
}

/** Fingerprints of the signed thinking blocks a request body sends natively. */
export function sentThinkingFingerprints(messages: readonly Message[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((block) => claudeThinkingFingerprint(block) ?? [])
      : [],
  );
}

/**
 * The signed thinking a request's history holds: every block, and those with
 * no recorded binding (stored before bindings were recorded, or carried on an
 * assistant message by older progress-update history).
 */
export function historyThinking(input: ModelRequest["input"]): { all: number; unbound: string[] } {
  let all = 0;
  const unbound: string[] = [];
  if (typeof input === "string") return { all, unbound };
  for (const raw of input as unknown[]) {
    const item = object(raw);
    const block = claudeSignedThinkingBlock(item);
    if (block) {
      all += 1;
      if (artifactOrigin(item) === undefined) unbound.push(claudeThinkingFingerprint(block)!);
      continue;
    }
    if (item.type !== "message" && item.type !== undefined) continue;
    if (item.role !== "assistant" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      const signed = part?.providerData?.anthropic?.block;
      const fingerprint = signed?.type === "thinking" ? claudeThinkingFingerprint(signed) : null;
      if (!fingerprint) continue;
      all += 1;
      unbound.push(fingerprint);
    }
  }
  return { all, unbound };
}

/**
 * The signed blocks a replay refusal implicates: the one it names
 * (`messages.N.content.M`) and every signed block after it, whose prefix was
 * built with the named block native.
 */
export function refusedBlockFingerprints(
  error: AnthropicRequestError,
  body: Json,
  sent: readonly string[],
): string[] {
  const at = /\bmessages\.(\d+)\.content\.(\d+)\b/.exec(String(error.detail ?? ""));
  if (!at) return [];
  const block = body.messages?.[Number(at[1])]?.content?.[Number(at[2])];
  const named = block && typeof block === "object" ? claudeThinkingFingerprint(block) : null;
  const from = named ? sent.indexOf(named) : -1;
  return from < 0 ? [] : sent.slice(from);
}

/**
 * How far a request fell back from replaying signed thinking natively:
 * `binding` leaves out blocks issued under another binding (or already
 * refused); `refused` additionally leaves out the blocks a refusal points at;
 * `plain` sends history with no opaque provider state.
 */
export type ThinkingReplay = "binding" | "refused" | "plain";

/**
 * Operator-only record of the thinking a fallback request left out.
 * The steady-state binding projection is not a fallback and is not recorded.
 */
export const REPLAY_TRANSFORMATION_REASON: Record<Exclude<ThinkingReplay, "binding">, string> = {
  refused: "opengeni_refused_replay",
  plain: "opengeni_plain_history",
};

export const replayTransformations = new WeakMap<Response, Json[]>();

/** A response's message, with the thinking its request left out recorded. */
export function withReplayTransformations(message: Json, response: Response): Json {
  const recorded = replayTransformations.get(response);
  if (!recorded?.length) return message;
  return {
    ...message,
    input_transformations: [
      ...(Array.isArray(message.input_transformations) ? message.input_transformations : []),
      ...recorded,
    ],
  };
}

export function thinkingDropCounts(transformations: unknown): Record<string, number> | undefined {
  if (!Array.isArray(transformations)) return undefined;
  const counts: Record<string, number> = {};
  for (const entry of transformations) {
    if (
      entry?.type !== "thinking_dropped" ||
      ![
        "prefix_binding_mismatch",
        "model_binding_mismatch",
        "organization_binding_mismatch",
        ...Object.values(REPLAY_TRANSFORMATION_REASON),
      ].includes(entry.reason)
    )
      continue;
    counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
  }
  return Object.keys(counts).length ? counts : undefined;
}
