import { createHash } from "node:crypto";
import { runSessionSecretRedaction, type secretRedactionMatcherForValue } from "@opengeni/core";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  type createDb,
  createSession,
  initializeSessionStartAtomically,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import type { SharedTestDatabase } from "@opengeni/testing/shared-pg";

/** Aged chats and an object storage in memory, for what leaves PostgreSQL once it is old. */

export type OldChat = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  sessionId: string;
  turnId: string;
};

type Sql = Parameters<Parameters<SharedTestDatabase["admin"]["begin"]>[1]>[0];

export function oldChats(shared: SharedTestDatabase, client: ReturnType<typeof createDb>) {
  /** A chat whose one turn left what `fill` adds, all `agedDays` ago. */
  async function agedChat(fill: (chat: OldChat) => Promise<void>, agedDays = 20): Promise<OldChat> {
    const suffix = crypto.randomUUID();
    const grant = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: suffix,
        accountName: "Old chats",
        workspaceExternalSource: "test",
        workspaceExternalId: suffix,
        workspaceName: "Old chats",
        subjectId: `subject-${suffix}`,
      })
    ).workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none" as const,
    });
    const scope = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
    };
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: scope.sessionId,
      workflowId: `session-${scope.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("turn was not claimed");
    const chat: OldChat = { ...scope, subjectId: grant.subjectId, turnId: claimed.turn.id };
    await fill(chat);
    await applySessionTurnSettlement(client.db, chat.workspaceId, {
      sessionId: chat.sessionId,
      turnId: chat.turnId,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "Done." } }],
    });
    await direct(async (sql) => {
      const age = `${agedDays} days`;
      await sql`update session_turns set created_at = created_at - ${age}::interval,
        updated_at = updated_at - ${age}::interval, finished_at = finished_at - ${age}::interval
      where session_id = ${chat.sessionId}`;
      await sql`update sessions set created_at = created_at - ${age}::interval,
        updated_at = updated_at - ${age}::interval where id = ${chat.sessionId}`;
      await sql`update session_events set created_at = created_at - ${age}::interval,
        occurred_at = occurred_at - ${age}::interval where session_id = ${chat.sessionId}`;
      await sql`update session_history_items set created_at = created_at - ${age}::interval
      where session_id = ${chat.sessionId}`;
      await sql`update session_workflow_wake_outbox set delivered_revision = wake_revision
      where session_id = ${chat.sessionId}`;
    });
    return chat;
  }

  /** Change rows as they would be after time has passed, without their triggers. */
  async function direct(body: (sql: Sql) => Promise<void>) {
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await body(sql);
    });
  }

  async function queuedObjects() {
    const rows = await shared.admin<{ key: string; due: boolean }[]>`
    select object_key as key, delete_after <= clock_timestamp() as due
    from opengeni_private.session_archive_object_deletions`;
    return new Map(rows.map((row) => [row.key, row.due]));
  }

  /** A scrub of the chat's stored history for one secret. */
  const scrub = (
    storage: object,
    matcher: ReturnType<typeof secretRedactionMatcherForValue>,
    chat: OldChat,
    dryRun: boolean,
  ) =>
    runSessionSecretRedaction(
      client.db,
      { accountId: chat.accountId, workspaceId: chat.workspaceId },
      {
        sessionIds: [chat.sessionId],
        matchers: [matcher!],
        dryRun,
        storage: storage as unknown as ObjectStorage,
      },
    );

  return { agedChat, direct, queuedObjects, scrub };
}

export function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  const versionOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const storage = {
    backend: "s3-compatible" as const,
    async putObjectStream(input: { key: string; chunks: AsyncIterable<Uint8Array> }) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.chunks) chunks.push(chunk);
      objects.set(input.key, Buffer.concat(chunks));
    },
    async headObject(key: string) {
      const bytes = objects.get(key);
      return bytes ? { ContentLength: bytes.length, VersionToken: versionOf(bytes) } : null;
    },
    async getObjectRange(input: { key: string; start: number; endInclusive: number }) {
      const bytes = objects.get(input.key);
      if (!bytes) return null;
      return {
        bytes: bytes.subarray(input.start, input.endInclusive + 1),
        versionToken: versionOf(bytes),
      };
    },
    async deleteObject(key: string) {
      objects.delete(key);
    },
  };
  return { objects, storage };
}
