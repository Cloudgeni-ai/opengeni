import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { submitTestHumanPrompt } from "../../../test/integration/helpers/session-control";
import type { AccessGrant } from "@opengeni/contracts";
import {
  type AppendEventInput,
  type SessionEventMutationInput,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  mutateAndAppendSessionEventsForTurnAttempt,
} from "../src/index";

export type ClaimedAttempt = Awaited<
  ReturnType<Awaited<ReturnType<typeof startAttemptWaitsFixture>>["attempt"]>
>;

/** A database behind a proxy that counts waits, and chats with a claimed attempt in it. */
export async function startAttemptWaitsFixture(name: string) {
  const shared = await acquireSharedTestDatabase(name);
  if (!shared) throw new Error("PostgreSQL test database unavailable");
  const proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  const client = createDb(proxy.url, { max: 1 });

  async function attempt(withParent = false) {
    const id = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: id,
      accountName: "Attempt waits",
      workspaceExternalSource: "test",
      workspaceExternalId: id,
      workspaceName: "Attempt waits",
      subjectId: id,
    });
    return await attemptIn(access.workspaceGrants[0]!, withParent);
  }

  /** A claimed attempt in another chat of `grant`'s workspace. */
  async function attemptIn(grant: AccessGrant, withParent = false) {
    const session = async (parentSessionId?: string) =>
      await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        ...(parentSessionId ? { parentSessionId } : {}),
        initialMessage: "Message",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
    const { id: sessionId } = await session(withParent ? (await session()).id : undefined);
    await submitTestHumanPrompt(client.db, {
      ...grant,
      sessionId,
      text: "Message",
      resources: [],
      tools: [],
      reasoningEffortFallback: "medium",
    });
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId,
      attemptId,
      dispatchId: crypto.randomUUID(),
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Missing fixture claim");
    const { accountId, workspaceId } = grant;
    return {
      grant,
      accountId,
      workspaceId,
      sessionId,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
      append: (
        events: AppendEventInput[],
        {
          db = client.db,
          by = attemptId,
          mutate,
        }: {
          db?: typeof client.db;
          by?: string;
          mutate?: SessionEventMutationInput;
        } = {},
      ) =>
        mutateAndAppendSessionEventsForTurnAttempt(
          db,
          workspaceId,
          sessionId,
          claim.turn.id,
          claim.turn.executionGeneration,
          by,
          events,
          mutate,
        ),
    };
  }

  /** What `run` costs once every statement it uses is prepared on the connection. */
  async function measured<T>(run: () => Promise<T>) {
    await run();
    await run();
    // Slow enough that statements which do not wait for each other overlap.
    proxy.setDelayMs(40);
    proxy.reset();
    const result = await run();
    proxy.setDelayMs(0);
    return {
      result,
      waits: proxy.serialWaits(),
      statements: proxy
        .statements()
        .map((text) => text.replace(/\s+/g, " ").trim().toLowerCase())
        .map((text) =>
          text.startsWith("with parent")
            ? "scope"
            : text.startsWith("select pg_advisory_xact_lock_shared")
              ? "advisory lock"
              : text.startsWith("savepoint")
                ? "savepoint"
                : text.startsWith("select case when coalesce(current_setting")
                  ? "tenant proof"
                  : text.endsWith("as audience")
                    ? "voice audience"
                    : text.startsWith("with recursive")
                      ? "ancestry"
                      : text.includes("opengeni.session_event_raw_cursor_range_v1")
                        ? "range"
                        : (/ for (?:no key update|key share|update|share)/.test(text)
                            ? "lock "
                            : "") +
                            (/(?:^update|from|into) "?(?:opengeni_private\.)?(\w+)/.exec(
                              text,
                            )?.[1] ?? "") || text,
        ),
    };
  }

  return {
    shared,
    proxy,
    client,
    attempt,
    attemptIn,
    measured,
    close: async () => {
      await client.close();
      await proxy.close();
      await shared.release();
    },
  };
}

/** The statements every attempt fence starts with (`measured`). */
export const FENCE_START = [
  "begin",
  "scope",
  "advisory lock",
  "lock workspace_inference_controls",
  "lock workspaces",
  "lock sessions",
  "lock session_event_cursors",
];

/** The fence of an append that is more than streamed text. */
export const SEMANTIC_FENCE = [
  ...FENCE_START,
  "lock session_turns",
  "lock session_turn_attempts",
  "session_attempt_interruptions",
];
