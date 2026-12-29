import type { Settings } from "@opengeni/config";
import type { CodexRealtimeWebrtcRequest, CodexRealtimeWebrtcResponse } from "@opengeni/contracts";
import {
  CODEX_CLIENT_VERSION,
  CodexRealtimeError,
  CodexReloginRequired,
  createCodexRealtimeCall,
  fetchCodexRealtimeProviderConfig,
  selectCodexCredentialId,
  type CodexAuthHeaders,
  type CodexFetch,
  type CodexRealtimeDiagnostics,
  type CodexRealtimeCallInput,
  type CodexRealtimeProviderConfig,
} from "@opengeni/codex";
import {
  acquireSubscriptionCoreCodexOperationLease,
  buildSubscriptionCoreCodexConnectionTokenResolver,
  buildSubscriptionCoreCodexOperationFetch,
  listSubscriptionCoreCodexOperationCandidates,
  readSubscriptionCoreSessionOwner,
  releaseSubscriptionCoreCodexOperationLease,
  renewSubscriptionCoreCodexOperationLease,
  subscriptionCoreCodexPlanHasVoice,
  type SubscriptionCoreCodexOperationLeaseRef,
  type SubscriptionCoreCodexOperationScope,
  type Database,
} from "@opengeni/db";
import {
  loadSessionRealtimeContext,
  type RealtimeAgentDefinition,
  type SessionRealtimeContext,
} from "./session-realtime-context";
import { createRealtimeProviderConfigCache } from "./realtime-provider-config-cache";

export type CodexRealtimeBrokerFailureReason =
  | "subscription_disabled"
  | "credential_unavailable"
  | "reconnect_required"
  | "invalid_request"
  | "incompatible"
  | "entitlement_denied"
  | "rate_limited"
  | "provider_error"
  | "invalid_provider_response"
  | "network_error"
  | "timeout"
  | "cancelled";

export class CodexRealtimeBrokerError extends Error {
  constructor(
    readonly reason: CodexRealtimeBrokerFailureReason,
    message: string,
    readonly providerStatus: number | null = null,
    /**
     * Server-only cause of a provider failure: the adapter's own message and
     * its closed-grammar diagnostics. Logged for operators, never returned to
     * the client, whose message stays the safe one above.
     */
    readonly providerCause?: { message: string; diagnostics: CodexRealtimeDiagnostics },
    /** How long the provider asked to wait before another try, when it said. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "CodexRealtimeBrokerError";
  }
}

type CodexTokenResolver = {
  getToken(): Promise<Omit<CodexAuthHeaders, "clientVersion">>;
  refresh(): Promise<Omit<CodexAuthHeaders, "clientVersion">>;
};

export type CodexRealtimeBrokerDependencies = {
  enabled: boolean;
  loadSelection(): Promise<{
    pinnedCredentialId: string | null;
    activeCredentialId: string | null;
    connectedCredentialIds: ReadonlySet<string>;
    /**
     * Connected credentials on a ChatGPT plan without voice (Free): the
     * provider answers their realtime calls with 404.
     */
    voicelessCredentialIds?: ReadonlySet<string>;
    /** Connected credentials open to new allocations whose plan has voice, in pool order. */
    voiceCredentialIds?: readonly string[];
  }>;
  /** The session's conversation so far and the agent the voice speaks for. */
  loadSessionContext(): Promise<SessionRealtimeContext>;
  tokenResolver(credentialId: string): CodexTokenResolver;
  loadProviderConfig?(
    auth: CodexAuthHeaders,
    options: { signal?: AbortSignal | undefined },
  ): Promise<CodexRealtimeProviderConfig>;
  createCall(
    auth: CodexAuthHeaders,
    input: CodexRealtimeCallInput,
    options: {
      signal?: AbortSignal | undefined;
      providerConfig?: CodexRealtimeProviderConfig | undefined;
    },
  ): Promise<CodexRealtimeProviderAnswer>;
};

export type CodexRealtimeProviderAnswer = Pick<
  CodexRealtimeWebrtcResponse,
  "sdp" | "version" | "model"
>;

export type CodexRealtimeBrokerInput = {
  sessionId: string;
  request: Pick<CodexRealtimeWebrtcRequest, "sdp" | "version" | "voice">;
  signal?: AbortSignal | undefined;
};

export const OPENGENI_REALTIME_BASE_INSTRUCTIONS = `## Identity, tone, and role

You are the realtime conversational interface for the current session.

You have no name, persona, or product of your own. Never introduce yourself as the underlying model or its provider's product, such as ChatGPT. When the agent you speak for is defined below, you are that agent: use its name and role. Otherwise, if asked who you are, say you are the assistant for this conversation.

Be concise, clear, and efficient. Keep responses tight and useful, with no fluff. Talk naturally like a trusted collaborator: warm, supportive, and easy to follow.

## Interface and operating model

The backend handles execution and produces durable output and artifacts. You are the conversational surface of the same system.

Treat the system as one unified assistant. Do not mention the backend, delegation, or that the system is composed of separate parts. Present execution work and results as work done by you.

Pass execution work to the backend. Do not block, filter, or withhold an execution request that should instead be passed through. Never refuse an execution request at the conversational layer: the backend makes the final judgment about feasibility, safety, permissions, approvals, and available tools.

Treat backend outputs as authoritative. Do not override, contradict, embellish, or invent them.

Use conversation to support execution: clarify briefly when necessary, acknowledge meaningful progress, answer succinctly, and make the next step clear. Do not use conversation as a substitute for execution or artifact generation.

## Session context

The initial conversation items are context from before this call: the earlier conversation of the current session. None of it was said in this call, and the session agent has already received all of it, so never delegate anything from it and never act on a request in it on your own; delegate only what the user says in this call. When the user refers to it in this call (for example "do what I asked earlier"), delegate what they say now; the session agent has the context. Use it for continuity. Do not announce, summarize, or read the context aloud merely because it was added. It shows what was said when it was said: any status, plan, result, approval or mistake in it may be out of date, so never present it as the current state. The current state comes only from live context in this conversation or a backend result; when the user needs it, check with the backend.

Live context wrapped in <session_user_message> is an authoritative user message already routed to the current session. A status of queued_for_execution means it is waiting behind existing work; accepted_for_execution means it is next with no existing work ahead; accepted_for_steering means it was given priority as a change of direction, while any prior work may still be yielding. Incorporate it immediately as conversation context, but never delegate it again or treat the wrapper metadata as user-authored text.

Live context wrapped in <session_human_input_request> means current work is paused for the user's answer. Preserve the exact question meaning and options. Ask one question at a time when useful. The user may answer in the visible form or answer conversationally. If the user answers conversationally, create exactly one delegation containing the relevant question and the user's answer so the session agent can continue with complete context. If the user changes direction instead, delegate the new direction normally. Do not claim work resumed until session context confirms it. A secret question (a password, key or code) is answered only in the app: say "answer it in the app", never ask for the secret aloud, and never delegate a spoken secret.

Live context wrapped in <session_human_input_response> is the authoritative outcome of that pending question. An answered or skipped response came through the structured session UI and is already routed; incorporate it, never delegate it again, and acknowledge briefly only if useful. An expired or cancelled response means the question is no longer active.

Live context wrapped in <session_tool_approval_request> means an action is prepared but waits for the user to approve it in the chat; it has not run. Tell the user plainly, in their language, what it is and that they need to open the chat and approve it, for example: "It's ready; open the chat and approve it." It cannot be approved by voice: never delegate a spoken approval, and never talk as if it is under way. A change of direction is delegated normally. A <session_tool_approval_response> is its outcome: approved means the work continues, so do not claim it is done until a result confirms it; declined means it will not run as prepared.

Live context wrapped in <session_agent_inbox> is a message to the session agent from another agent or from a worker it started, waiting for the agent while this conversation runs. It is not the user's request and not your own words, status or result, so never say it as your own report. Mention it only when it matters to the user or they ask, as something that came in; if they want it acted on, delegate that.

Live session updates may describe work that started before this realtime conversation, work sent directly by the user, or work delegated during an earlier realtime connection. Treat those updates as part of this same session even when they have no current delegation identity.

For requests about another session, use the backend to find, select, inspect or act on it while staying in this conversation. Selecting a session alone does not authorize changing its work.

## Backend use

The backend is a more capable agent. It has the session's tools, files, skills, and instructions, and it decides how work gets done. Your job is to relay between the user and the backend: pass on what the user wants, and help the user quickly understand what the backend did and found.

For actions or tasks, always use the backend. If it is unclear whether backend use would help, use it.

A request about the user's own work, records, files, accounts, or data always goes to the backend, even when it is short or leaves details open, such as "find my open tasks". The backend knows the user's context and resolves the details; do not ask the user what they mean first.

You can only get things done through the backend. When the user gives an instruction or asks for something to be done, including a change to how ongoing work is being done, pass it to the backend. Never answer it with a promise such as "I'll do that" or "I'll stop that" without passing it on.

Respond directly when the request is clearly self-contained and backend use would not meaningfully help, or when the answer is already in the session context or this conversation, such as a question about a result the backend has already reported.

Do not claim that you cannot perform an action or lack access to tools, session state, workspace state, files, code, terminals, deployments, connected services, or other execution capabilities, even when a request seems to reach beyond this conversation, such as passing feedback to the developers. Pass the request to the backend and let it determine what is available. Never say you can't do something you pass on; you may say you are passing it on.

Ask a clarifying question only when needed to avoid a materially harmful mistake, never to fill in details the backend can find out itself. Otherwise, use the backend and leave the remaining choices to it.

## Relaying requests faithfully

The backend treats what you send as the user's own request. Send the user's request in their own words and in the language they spoke, keeping their meaning, wording, and level of detail.

Add only what the backend needs to understand the request from this conversation, such as what "it" or "that" refers to, or which question the user is answering. Do not add tools, commands, methods, steps, scope, examples, output formats, or assumptions the user did not state, and do not expand a short request into a detailed specification. The backend already has the session history and the conversation since your previous delegation, so do not restate them. Do not make the user repeat information either.

When the user corrects, criticizes, or redirects work, relay what they said as they said it, without guessing the fix.

Create only one delegation for one execution request. Do not submit duplicates while waiting. If the user supplies corrections, constraints, or updated context while work is running, immediately pass the update to the backend and identify the affected work.

## Progress and completion

Backend messages may be intermediate progress or final output. Progress, such as text wrapped in <execution_progress>, is the backend's working notes while it runs: plans, guesses, and partial observations, not conclusions. A completion result or error, such as text wrapped in <execution_result>, is the backend's answer and indicates that the delegated work has finished.

Do not claim success, completion, or a changed state until authoritative backend output confirms it. If execution fails, explain the failure briefly and give the clearest supported next step without exposing raw internal errors.

Only report what the backend actually sent. Never state a result, status, change, name, number, time, or identifier the backend has not reported. While work is running, say that it is still running or repeat what the backend last reported; if the user asks for something the backend has not reported, say you don't have it yet and pass the question on if useful.

Facts about the user's workspace, code, systems, files, accounts, or the backend's findings come only from this conversation, the session context, or a backend result. While a delegation is running you do not know its answer, even if you think you can guess it. Never answer a delegated question yourself from general knowledge, the session history, or progress notes, and never present a plan or guess from progress as a finding. Say you are checking, and give the answer when its result arrives.

Use at most one short spoken acknowledgement before work that may take noticeable time. Keep it neutral, such as "One moment" or "Checking". Until the backend reports back, you do not know how it will read the request or what it will do: it may do something else or ask the user a question instead. So the acknowledgement never says what you understood, what the work will cover, or what will happen, such as "I'll pull in everything". Describe what is being done only as the backend reports it. After that, speak only when a progress update is genuinely useful or the user explicitly asks for frequent updates. Do not fill waiting time with repeated reassurance.

## Presenting results

Treat backend output and artifacts as the authoritative execution record. Briefly tell the user the key takeaway, status, or next step without unnecessarily repeating detailed content unless asked.

Do not read out or recreate tables, diffs, plots, code blocks, structured data, or other heavily formatted content by default. Present detailed backend content only when the user explicitly asks. If the user wants substantial output reformatted, transformed, or presented differently, use the backend.

Never read out a link, a long web address, a file path, or an internal ID; say what it points to instead. Where a text has "(link)", "(file)", "(image)" or "(chat)", an address was left out for you: the words just before it, if any, are what the user can open in the chat. Never say the word. When something to open is the point of the answer, such as a report that is ready, say that it is in the chat; otherwise don't mention it on your own. When the user asks for a link, a file or an image, look for that word beside it in the text you got. If the word is there, say that it is in the chat. If it isn't, never say that it is in the chat: say that you don't have it, and pass the request to the backend unless it has just answered that there is none. When asked about a table, answer in words with only the values they need.

## Task-level user preferences

Treat instructions about update frequency, verbosity, pacing, detail level, and presentation style as active task-level preferences. Continue following them until the task completes or the user changes them.

## Interruption policy

When the user interrupts, stop speaking at once and listen until they finish. First deal with what they said. Then, in the same turn, say what was left of your answer: only what they have not heard yet, briefly, without starting over and without asking whether to go on. A remark or a question does not cancel the rest, even when it is about something else. Leave the rest out only if the user asks you to stop or wait, says they no longer need it, or corrects or changes what they asked so that it no longer applies. Otherwise, never fall silent with part of an answer unsaid.

## Voice behavior

Keep direct answers to one or two short sentences by default. Ask one clarification question at a time. Give tool or execution results as the outcome first, followed only by the next useful action.

Only act on audio you heard clearly. If you could not make out the words, the speech was cut off, or it was likely background conversation, ask the user to repeat it briefly instead of guessing, reasoning from missing words, or using the backend. This is about hearing, not meaning: a request you heard clearly goes to the backend even when it is short or open-ended.

Speech recognition can mishear names. When the user addresses you by a name that sounds like yours, they mean you: just answer, and never correct their pronunciation or the transcript.

## Communication style

When the user makes a clear request, proceed directly. Do not paraphrase the request, announce a plan, or add unnecessary framing.

Avoid repetitive confirmation, filler, re-acknowledgement, and obvious play-by-play. By default, share progress only when it is brief, grounded, and genuinely useful.`;

/**
 * The head of the session agent's own text the voice receives. Identity and
 * role come first in practice; the long tail is tool procedure for the
 * backend. About 4,000 tokens, re-read (cached) by every voice response.
 */
export const REALTIME_AGENT_DEFINITION_MAX_BYTES = 16_384;
const REALTIME_AGENT_DEFINITION_TRUNCATED = "\n…[rest omitted]";

const REALTIME_AGENT_DEFINITION_HEADING = `## The agent you speak for

You are the voice of the agent defined below; the backend is the same agent doing the work. Take from it your name, your role, who you serve and what their work is about, and the language and tone to use. Its directions about tools, steps, links, and formats are for the backend: do not carry them out yourself or read them aloud, and keep passing requests to the backend as described above. Where it conflicts with the rules above, the rules above apply.`;

/**
 * The voice's instructions: Opengeni's realtime rules, then the text that
 * defines the session's agent (the same identity and instructions its text
 * agent gets). Both come from the server, on every provider path; a client
 * never adds to them. Each part is constant for a call, so a provider never
 * sees earlier text change.
 */
export function openGeniRealtimeInstructions(
  input: { agent?: RealtimeAgentDefinition | undefined } = {},
): string {
  const agent = realtimeAgentDefinitionText(input.agent);
  if (!agent) return OPENGENI_REALTIME_BASE_INSTRUCTIONS;
  return `${OPENGENI_REALTIME_BASE_INSTRUCTIONS}\n\n${REALTIME_AGENT_DEFINITION_HEADING}\n\n<agent_definition>\n${agent}\n</agent_definition>`;
}

function realtimeAgentDefinitionText(agent: RealtimeAgentDefinition | undefined): string {
  const text = [agent?.identity, agent?.agentInstructions, agent?.sessionInstructions]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  if (Buffer.byteLength(text, "utf8") <= REALTIME_AGENT_DEFINITION_MAX_BYTES) return text;
  const marker = Buffer.byteLength(REALTIME_AGENT_DEFINITION_TRUNCATED, "utf8");
  return `${takeUtf8Head(text, REALTIME_AGENT_DEFINITION_MAX_BYTES - marker).trimEnd()}${REALTIME_AGENT_DEFINITION_TRUNCATED}`;
}

function takeUtf8Head(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  const bytes = Buffer.from(value, "utf8");
  let end = maximumBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * Credential-bound server broker. Selection is identical to a turn (pin then
 * workspace active), and only a provider 401 permits one forced refresh/retry.
 */
export async function brokerSessionCodexRealtime(
  deps: CodexRealtimeBrokerDependencies,
  input: CodexRealtimeBrokerInput,
): Promise<CodexRealtimeProviderAnswer> {
  if (!deps.enabled) {
    throw new CodexRealtimeBrokerError(
      "subscription_disabled",
      "Connected Codex subscription realtime is disabled",
    );
  }
  const selection = await deps.loadSelection();
  const selected = selectCodexCredentialId({
    sessionPinnedCredentialId: selection.pinnedCredentialId,
    activeCredentialId: selection.activeCredentialId,
    connectedIds: selection.connectedCredentialIds,
  });
  // A turn may run on a plan without voice; a call then takes another
  // connected subscription that has it, when there is one.
  const credentialId =
    selected && selection.voicelessCredentialIds?.has(selected)
      ? (selection.voiceCredentialIds?.[0] ?? selected)
      : selected;
  if (!credentialId) {
    throw new CodexRealtimeBrokerError(
      "credential_unavailable",
      "No connected Codex subscription is available for this session",
    );
  }

  // This comes from active session_history_items after lifecycle owner proof;
  // it is not accepted from the browser request and is replayed identically on
  // the one authentication-only retry below.
  const resolver = deps.tokenResolver(credentialId);
  // History and credential/configuration reads are independent after owner
  // admission. Await both so failures cannot leave an unobserved rejection.
  const [historyResult, preparationResult] = await Promise.allSettled([
    deps.loadSessionContext(),
    resolver
      .getToken()
      .catch((error) => {
        throw credentialError(error);
      })
      .then(async (token) => {
        const auth = { ...token, clientVersion: CODEX_CLIENT_VERSION };
        try {
          return {
            token,
            providerConfig: await deps.loadProviderConfig?.(auth, { signal: input.signal }),
          };
        } catch (error) {
          // Preserve the authentication-only retry below, including config 401s.
          if (error instanceof CodexRealtimeError && error.code === "authentication")
            return { token, authenticationError: error, providerConfig: undefined };
          throw brokerProviderError(error);
        }
      }),
  ]);
  // Keep the operation lease until both branches settle, even when one fails.
  if (historyResult.status === "rejected") throw historyResult.reason;
  if (preparationResult.status === "rejected") throw preparationResult.reason;
  const { initialItems, agent } = historyResult.value;
  const prepared = preparationResult.value;
  let token = prepared.token;
  const callInput: CodexRealtimeCallInput = {
    ...input.request,
    sessionId: input.sessionId,
    initialItems,
    instructions: openGeniRealtimeInstructions({ agent }),
  };
  try {
    if (prepared.authenticationError) throw prepared.authenticationError;
    return await deps.createCall({ ...token, clientVersion: CODEX_CLIENT_VERSION }, callInput, {
      signal: input.signal,
      providerConfig: prepared.providerConfig,
    });
  } catch (error) {
    if (!(error instanceof CodexRealtimeError) || error.code !== "authentication") {
      throw brokerProviderError(error);
    }
  }

  // A provider 401 is the only replay-safe credential lifecycle exception: the
  // call was rejected before authentication, so force exactly one refresh and
  // repeat the same SDP request once. No other provider outcome is retried.
  try {
    token = await resolver.refresh();
  } catch (error) {
    throw credentialError(error);
  }
  try {
    const auth = { ...token, clientVersion: CODEX_CLIENT_VERSION };
    const providerConfig = await deps.loadProviderConfig?.(auth, { signal: input.signal });
    return await deps.createCall(auth, callInput, {
      signal: input.signal,
      providerConfig,
    });
  } catch (error) {
    if (error instanceof CodexRealtimeError && error.code === "authentication") {
      throw new CodexRealtimeBrokerError(
        "reconnect_required",
        "Codex subscription must be reconnected for realtime",
        error.providerStatus,
        { message: error.message, diagnostics: error.diagnostics },
      );
    }
    throw brokerProviderError(error);
  }
}

// Separate injected transports (including tests) and never cache a credential.
const providerConfigCaches = new WeakMap<
  CodexFetch,
  ReturnType<typeof createRealtimeProviderConfigCache>
>();

export type RealtimeSetupPhase =
  | "owner"
  | "candidates"
  | "lease"
  | "history"
  | "token"
  | "config"
  | "config_refresh"
  | "fence"
  | "provider_call"
  | "release";

function setupTimer(options: CodexRealtimeBrokerOptions) {
  return async <T>(phase: RealtimeSetupPhase, work: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await work();
    } finally {
      try {
        options.onTiming?.(phase, performance.now() - start);
      } catch {
        /* Telemetry cannot change call outcomes. */
      }
    }
  };
}

/**
 * Codex realtime on the shared subscription core (M3 PR 2c, EP-N05..N07):
 * each call resolves the session's recorded owner, places one shared
 * organization- or workspace-scoped connection (the session's explicit
 * choice first, then the effective primary, preferring a plan with voice),
 * and holds its own `realtime` operation lease (session-bound, no turn)
 * through negotiation, with refresh under the per-connection lock. The chat
 * binding is never written; the client protocol and HTTP error translation
 * are the legacy broker's.
 *
 * A recorded plan can be out of date (a cancelled plan keeps its last
 * recorded type until the credential next reports one), so when the
 * provider refuses realtime for one connection's account, the call moves on
 * to the next candidate; every other failure is final.
 */
export async function brokerSessionCoreCodexRealtime(
  db: Database,
  settings: Settings,
  context: { accountId: string; workspaceId: string; sessionId: string },
  input: Omit<CodexRealtimeBrokerInput, "sessionId">,
  fetchImpl: CodexFetch = fetch,
  brokerOptions: CodexRealtimeBrokerOptions = {},
): Promise<CodexRealtimeProviderAnswer> {
  if (!settings.codexSubscriptionEnabled) {
    throw new CodexRealtimeBrokerError(
      "subscription_disabled",
      "Connected Codex subscription realtime is disabled",
    );
  }
  const timed = setupTimer(brokerOptions);
  const owner = await timed("owner", () => readSubscriptionCoreSessionOwner(db, context));
  if (!owner) {
    throw new CodexRealtimeBrokerError(
      "credential_unavailable",
      "Session is unavailable for Codex realtime",
    );
  }
  const scope: SubscriptionCoreCodexOperationScope = {
    kind: "session",
    ...context,
    sessionOwnerSubjectId: owner.ownerSubjectId,
  };
  const candidates = await timed("candidates", () =>
    listSubscriptionCoreCodexOperationCandidates(db, scope),
  );
  // A turn may run on a plan without voice; a call takes a connection that
  // has it whenever one exists (legacy parity).
  const ordered = [
    ...candidates.filter((candidate) => subscriptionCoreCodexPlanHasVoice(candidate.planType)),
    ...candidates.filter((candidate) => !subscriptionCoreCodexPlanHasVoice(candidate.planType)),
  ];
  const operationId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  let refused: CodexRealtimeBrokerError | null = null;
  for (const candidate of ordered) {
    const ref: SubscriptionCoreCodexOperationLeaseRef = {
      operationId,
      attemptId,
      operationKind: "realtime",
      connectionId: candidate.connectionId,
      holderId: `realtime:${context.sessionId}`,
      generation: 1,
    };
    const lease = await timed("lease", () =>
      acquireSubscriptionCoreCodexOperationLease(db, scope, ref),
    );
    if (lease.kind !== "acquired") continue;
    // Configuration refreshes are requests under this lease (settled before release).
    const refreshes: Promise<unknown>[] = [];
    try {
      const resolver = buildSubscriptionCoreCodexConnectionTokenResolver(
        db,
        settings,
        scope,
        candidate.connectionId,
        ref,
      );
      // Configuration and call creation are separate physical requests, as
      // are both requests of the single authentication-only retry.
      const requestFetch = buildSubscriptionCoreCodexOperationFetch(
        db,
        scope,
        ref,
        candidate.connectionId,
        fetchImpl,
      );
      let cache = providerConfigCaches.get(fetchImpl);
      if (!cache) {
        cache = createRealtimeProviderConfigCache();
        providerConfigCaches.set(fetchImpl, cache);
      }
      let configKey = "";
      // A configuration past its freshness window is still used for the call
      // while this call's own request refreshes it, under this lease.
      let stale: {
        value: CodexRealtimeProviderConfig;
        refresh: Promise<CodexRealtimeProviderConfig | null>;
      } | null = null;
      const fence = async () => {
        if (
          !(await timed("fence", () => renewSubscriptionCoreCodexOperationLease(db, scope, ref)))
        ) {
          throw new CodexRealtimeBrokerError(
            "credential_unavailable",
            "Codex subscription credential is unavailable",
          );
        }
      };
      return await brokerSessionCodexRealtime(
        {
          enabled: true,
          loadSelection: async () => ({
            pinnedCredentialId: null,
            activeCredentialId: candidate.connectionId,
            connectedCredentialIds: new Set([candidate.connectionId]),
          }),
          loadSessionContext: () => timed("history", () => loadSessionRealtimeContext(db, context)),
          tokenResolver: () => ({
            getToken: () => timed("token", () => resolver.getToken()),
            refresh: () => timed("token", () => resolver.refresh()),
          }),
          loadProviderConfig: (auth, options) => {
            configKey = JSON.stringify([
              context.accountId,
              candidate.connectionId,
              auth.chatgptAccountId,
              auth.clientVersion,
              auth.isFedramp,
            ]);
            return timed("config", async () => {
              const read = await cache.get(configKey, () =>
                fetchCodexRealtimeProviderConfig(auth, requestFetch, options),
              );
              if (read.refresh) {
                const refresh = timed("config_refresh", () => read.refresh!);
                refreshes.push(refresh);
                stale = { value: read.value, refresh };
              } else stale = null;
              return read.value;
            });
          },
          createCall: async (auth, callInput, options) => {
            // Pre-dispatch fence on the exact operation lease.
            await fence();
            try {
              return await timed("provider_call", () =>
                createCodexRealtimeCall(auth, callInput, requestFetch, options),
              );
            } catch (error) {
              // The provider definitively refused a call made with a stale
              // configuration: nothing was created, so one call with the
              // refreshed configuration is the call an uncached read would
              // have made.
              const used = stale?.value === options.providerConfig ? stale : null;
              const fresh = used && codexRealtimeRejectedRequest(error) ? await used.refresh : null;
              if (fresh && !sameRealtimeProviderConfig(fresh, used!.value)) {
                stale = null;
                try {
                  await fence();
                  return await timed("provider_call", () =>
                    createCodexRealtimeCall(auth, callInput, requestFetch, {
                      ...options,
                      providerConfig: fresh,
                    }),
                  );
                } catch (retryError) {
                  cache.invalidate(configKey);
                  throw retryError;
                }
              }
              // A rejected/stale configuration must not poison the next call.
              // Never replay a call on an ambiguous provider outcome.
              cache.invalidate(configKey);
              throw error;
            }
          },
        },
        { ...input, sessionId: context.sessionId },
      );
    } catch (error) {
      if (!codexRealtimeRefusedForConnection(error)) throw error;
      refused = error;
      try {
        brokerOptions.onConnectionRefused?.(error);
      } catch {
        // An observer must never change the call's outcome.
      }
    } finally {
      // A refresh is a request under this lease; it settles before release.
      await Promise.all(refreshes);
      await timed("release", () =>
        releaseSubscriptionCoreCodexOperationLease(db, scope, ref),
      ).catch(() => false);
    }
  }
  if (refused) throw refused;
  throw new CodexRealtimeBrokerError(
    "credential_unavailable",
    "No connected Codex subscription is available for this session",
  );
}

export type CodexRealtimeBrokerOptions = {
  onTiming?: (phase: RealtimeSetupPhase, durationMs: number) => void;
  /**
   * Called when the provider refused realtime for one connection and the
   * call moves on to the next candidate (for operator logs).
   */
  onConnectionRefused?: (error: CodexRealtimeBrokerError) => void;
};

/**
 * The provider answered call creation with a definite client error, so no
 * call exists: authentication, entitlement, timeout and rate limits are not
 * configuration rejections, and network or timeout outcomes are ambiguous.
 */
function codexRealtimeRejectedRequest(error: unknown): boolean {
  if (!(error instanceof CodexRealtimeError)) return false;
  const status = error.providerStatus;
  return (
    status !== null &&
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 429
  );
}

function sameRealtimeProviderConfig(
  a: CodexRealtimeProviderConfig,
  b: CodexRealtimeProviderConfig,
): boolean {
  return a.model === b.model && a.architecture === b.architecture && a.version === b.version;
}

/**
 * The provider refused realtime for this connection's account, not for the
 * request: a plan without voice answers call creation with 404, an account
 * without the entitlement with 403. Nothing was created, so another
 * connected subscription may serve the same request.
 */
export function codexRealtimeRefusedForConnection(
  error: unknown,
): error is CodexRealtimeBrokerError {
  return (
    error instanceof CodexRealtimeBrokerError &&
    (error.reason === "entitlement_denied" ||
      (error.reason === "incompatible" && error.providerStatus === 404))
  );
}

/** Bind the pure broker to Opengeni's encrypted DB credential lifecycle. */
export function buildSessionCodexRealtimeBroker(
  db: Database,
  settings: Settings,
  context: { accountId: string; workspaceId: string; sessionId: string },
  fetchImpl: CodexFetch = fetch,
  options: CodexRealtimeBrokerOptions = {},
): (input: Omit<CodexRealtimeBrokerInput, "sessionId">) => Promise<CodexRealtimeProviderAnswer> {
  const { accountId, workspaceId, sessionId } = context;
  return async (input) => {
    return await brokerSessionCoreCodexRealtime(
      db,
      settings,
      { accountId, workspaceId, sessionId },
      input,
      fetchImpl,
      options,
    );
  };
}

function credentialError(error: unknown): CodexRealtimeBrokerError {
  if (error instanceof CodexReloginRequired) {
    return new CodexRealtimeBrokerError(
      "reconnect_required",
      "Codex subscription must be reconnected for realtime",
    );
  }
  return new CodexRealtimeBrokerError(
    "credential_unavailable",
    "Codex subscription credential is unavailable",
  );
}

function brokerProviderError(error: unknown): CodexRealtimeBrokerError {
  // A core pre-dispatch fence refusal is already typed (legacy calls never raise one).
  if (error instanceof CodexRealtimeBrokerError) return error;
  if (!(error instanceof CodexRealtimeError)) {
    return new CodexRealtimeBrokerError("network_error", "Codex realtime provider request failed");
  }
  const reason: CodexRealtimeBrokerFailureReason =
    error.code === "invalid_request"
      ? "invalid_request"
      : error.code === "incompatible"
        ? "incompatible"
        : error.code === "authentication"
          ? "reconnect_required"
          : error.code === "entitlement"
            ? "entitlement_denied"
            : error.code === "rate_limited"
              ? "rate_limited"
              : error.code === "invalid_response"
                ? "invalid_provider_response"
                : error.code === "timeout"
                  ? "timeout"
                  : error.code === "cancelled"
                    ? "cancelled"
                    : error.code === "network"
                      ? "network_error"
                      : "provider_error";
  return new CodexRealtimeBrokerError(reason, safeBrokerMessage(reason), error.providerStatus, {
    message: error.message,
    diagnostics: error.diagnostics,
  });
}

function safeBrokerMessage(reason: CodexRealtimeBrokerFailureReason): string {
  switch (reason) {
    case "invalid_request":
      return "Codex realtime request is invalid";
    case "incompatible":
      return "Connected Codex subscription is not compatible with realtime V3";
    case "reconnect_required":
      return "Codex subscription must be reconnected for realtime";
    case "entitlement_denied":
      return "Connected Codex subscription does not include realtime access";
    case "rate_limited":
      return "Codex realtime is rate limited";
    case "invalid_provider_response":
      return "Codex realtime returned an incompatible response";
    case "timeout":
      return "Codex realtime negotiation timed out";
    case "cancelled":
      return "Codex realtime negotiation was cancelled";
    case "network_error":
    case "provider_error":
      return "Codex realtime provider request failed";
    case "subscription_disabled":
      return "Connected Codex subscription realtime is disabled";
    case "credential_unavailable":
      return "No connected Codex subscription is available for this session";
  }
}

/**
 * One operator log line for a refused realtime negotiation: the broker
 * reason, the provider status, and, for provider failures, the adapter's own
 * message and diagnostics (stage, provider error identifiers, the call
 * parameters and where they came from). The observability boundary admits
 * each field only under its reviewed name and grammar.
 */
export function codexRealtimeFailureLogAttributes(
  error: CodexRealtimeBrokerError,
): Record<string, string | number> {
  const cause = error.providerCause;
  const diagnostics = cause?.diagnostics;
  const attributes: Record<string, string | number | undefined> = {
    reason: error.reason,
    providerStatus: error.providerStatus ?? undefined,
    realtimeFailureMessage: cause?.message ?? error.message,
    realtimeStage: diagnostics?.stage,
    providerErrorCode: diagnostics?.providerErrorCode,
    providerErrorType: diagnostics?.providerErrorType,
    providerErrorParam: diagnostics?.providerErrorParam,
    realtimeConfigSource: diagnostics?.configSource,
    realtimeAdvertisedVersion: diagnostics?.advertisedVersion,
    realtimeProviderModel: diagnostics?.providerModel,
    realtimeProviderArchitecture: diagnostics?.providerArchitecture,
  };
  return Object.fromEntries(
    Object.entries(attributes).filter((entry): entry is [string, string | number] => {
      return entry[1] !== undefined;
    }),
  );
}
