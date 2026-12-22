import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { ConnectionMetadataWithVerification } from "../connection-metadata";
import {
  type CreateConnectionInput,
  type UpdateConnectionInput,
  createConnectionInScope,
  revokeConnectionAuditedInScope,
  updateConnectionInScope,
} from "../connections/connections";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import type { DisconnectAuditActor } from "../disconnect-audit";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  SlackInstallationBindingConflictError,
  inspectSlackInstallationBindingInScope,
} from "./installations";

export class SlackBotLifecycleSuccessAuditError extends Error {
  constructor() {
    super("Opengeni Slack bot lifecycle success audit failed");
    this.name = "SlackBotLifecycleSuccessAuditError";
  }
}

type SlackBotLifecycleSuccessAuditInput = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  credentialRole: string;
  credentialLabel: string;
  slackTeamId: string;
};

export type PersistSlackBotInstallationInput = SlackBotLifecycleSuccessAuditInput & {
  requestedConnectionId?: string;
  requestedConnectionVersion?: number;
  credentialEncrypted: string;
  grantedScopes: string[];
  verifiedInstallAt: Date;
  metadata: Record<string, unknown> & {
    slackTeamId: string;
    slackTeamName: string;
    botId: string;
    botUserId: string;
  };
};

async function insertSlackBotLifecycleSuccessAuditInScope(
  db: Database,
  input: SlackBotLifecycleSuccessAuditInput & {
    action: "slack_bot.connected" | "slack_bot.reinstalled" | "slack_bot.disconnected";
    connectionId: string;
  },
): Promise<void> {
  try {
    const [binding] = await db
      .select({ version: schema.slackInstallationBindings.version })
      .from(schema.slackInstallationBindings)
      .where(eq(schema.slackInstallationBindings.connectionId, input.connectionId))
      .limit(1);
    if (!binding) throw new Error("Slack lifecycle mutation omitted its installation binding");
    await db.insert(schema.auditEvents).values(
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          action: input.action,
          targetType: "connection",
          targetId: input.connectionId,
          metadata: {
            credentialRole: input.credentialRole,
            credentialLabel: input.credentialLabel,
            connectionId: input.connectionId,
            slackTeamId: input.slackTeamId,
            bindingVersion: binding.version,
            outcome: "succeeded",
          },
        },
        "metadata",
        "metadataCodecVersion",
      ),
    );
  } catch {
    // Do not leak a provider/database payload through the callback. Throwing from
    // the RLS transaction is what rolls the paired connection mutation back.
    throw new SlackBotLifecycleSuccessAuditError();
  }
}

export async function persistSlackBotInstallationWithSuccessAudit(
  db: Database,
  input: PersistSlackBotInstallationInput,
): Promise<ConnectionMetadataWithVerification> {
  return await withSlackBotLifecycleRls(db, input, async (scopedDb) => {
    const inspection = await inspectSlackInstallationBindingInScope(scopedDb, {
      slackTeamId: input.metadata.slackTeamId,
      botId: input.metadata.botId,
      botUserId: input.metadata.botUserId,
    });
    if (inspection.outcome !== "available" && inspection.outcome !== "same_binding") {
      throw new SlackInstallationBindingConflictError(inspection.outcome);
    }

    let action: "slack_bot.connected" | "slack_bot.reinstalled";
    let connection: ConnectionMetadataWithVerification | null;
    if (inspection.outcome === "same_binding") {
      if (!inspection.connectionId || !inspection.connectionVersion) {
        throw new Error("same Slack installation binding omitted its connection fence");
      }
      if (
        (input.requestedConnectionId && input.requestedConnectionId !== inspection.connectionId) ||
        (input.requestedConnectionVersion !== undefined &&
          input.requestedConnectionVersion !== inspection.connectionVersion)
      ) {
        throw new SlackInstallationBindingConflictError("stale_reinstall");
      }
      action = "slack_bot.reinstalled";
      connection = await updateConnectionInScope(scopedDb, {
        workspaceId: input.workspaceId,
        connectionId: inspection.connectionId,
        visibleToSubjectId: input.subjectId,
        expectedVersion: inspection.connectionVersion,
        subjectId: null,
        providerDomain: "slack.com",
        kind: "app_install",
        status: "active",
        credentialEncrypted: input.credentialEncrypted,
        grantedScopes: input.grantedScopes,
        expiresAt: null,
        verifiedInstallAt: input.verifiedInstallAt,
        verifiedInstallVersion: inspection.connectionVersion + 1,
        metadata: input.metadata,
        updatedBySubjectId: input.subjectId,
      });
    } else {
      if (input.requestedConnectionId || input.requestedConnectionVersion !== undefined) {
        throw new SlackInstallationBindingConflictError("stale_reinstall");
      }
      action = "slack_bot.connected";
      connection = await createConnectionInScope(scopedDb, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: null,
        providerDomain: "slack.com",
        kind: "app_install",
        credentialEncrypted: input.credentialEncrypted,
        grantedScopes: input.grantedScopes,
        expiresAt: null,
        verifiedInstallAt: input.verifiedInstallAt,
        verifiedInstallVersion: 1,
        metadata: input.metadata,
        createdBySubjectId: input.subjectId,
      });
    }
    if (!connection) throw new SlackInstallationBindingConflictError("stale_reinstall");
    await insertSlackBotLifecycleSuccessAuditInScope(scopedDb, {
      ...input,
      action,
      connectionId: connection.id,
    });
    return connection;
  });
}

export async function assertWorkspaceAccountPairInScope(
  db: Database,
  accountId: string,
  workspaceId: string,
): Promise<void> {
  const [workspace] = await db
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.accountId, accountId)))
    .limit(1);
  if (!workspace) {
    throw new Error("Workspace does not belong to the expected account");
  }
}

async function withSlackBotLifecycleRls<T>(
  db: Database,
  input: Pick<SlackBotLifecycleSuccessAuditInput, "accountId" | "workspaceId" | "subjectId">,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      await assertWorkspaceAccountPairInScope(scopedDb, input.accountId, input.workspaceId);
      return await fn(scopedDb);
    },
  );
}

export async function createConnectionWithSlackBotSuccessAudit(
  db: Database,
  input: SlackBotLifecycleSuccessAuditInput & {
    connection: CreateConnectionInput;
  },
): Promise<ConnectionMetadataWithVerification> {
  if (
    input.connection.accountId !== input.accountId ||
    input.connection.workspaceId !== input.workspaceId
  ) {
    throw new Error("Slack bot connection and lifecycle audit tenant must match");
  }
  return await withSlackBotLifecycleRls(db, input, async (scopedDb) => {
    const connection = await createConnectionInScope(scopedDb, input.connection);
    await insertSlackBotLifecycleSuccessAuditInScope(scopedDb, {
      ...input,
      action: "slack_bot.connected",
      connectionId: connection.id,
    });
    return connection;
  });
}

export async function updateConnectionWithSlackBotSuccessAudit(
  db: Database,
  input: SlackBotLifecycleSuccessAuditInput & {
    connection: UpdateConnectionInput;
  },
): Promise<ConnectionMetadataWithVerification | null> {
  if (input.connection.workspaceId !== input.workspaceId) {
    throw new Error("Slack bot connection and lifecycle audit workspace must match");
  }
  return await withSlackBotLifecycleRls(db, input, async (scopedDb) => {
    const connection = await updateConnectionInScope(scopedDb, input.connection);
    if (!connection) return null;
    if (connection.accountId !== input.accountId) {
      throw new Error("Slack bot connection and lifecycle audit account must match");
    }
    await insertSlackBotLifecycleSuccessAuditInScope(scopedDb, {
      ...input,
      action: "slack_bot.reinstalled",
      connectionId: connection.id,
    });
    return connection;
  });
}

export async function revokeConnectionWithSlackBotSuccessAudit(
  db: Database,
  input: SlackBotLifecycleSuccessAuditInput & {
    connectionId: string;
    expectedVersion: number;
    /** Also record the generic `connection.disconnected` row as this actor. */
    audit?: DisconnectAuditActor | null;
  },
): Promise<ConnectionMetadataWithVerification | null> {
  return await withSlackBotLifecycleRls(db, input, async (scopedDb) => {
    const connection = await revokeConnectionAuditedInScope(
      scopedDb,
      input.workspaceId,
      input.connectionId,
      input.subjectId,
      input.expectedVersion,
      input.audit,
    );
    if (!connection) return null;
    if (connection.accountId !== input.accountId) {
      throw new Error("Slack bot connection and lifecycle audit account must match");
    }
    await insertSlackBotLifecycleSuccessAuditInScope(scopedDb, {
      ...input,
      action: "slack_bot.disconnected",
      connectionId: connection.id,
    });
    return connection;
  });
}

export type SlackBotInstallCallbackFailureStage =
  | "permission_check"
  | "nonce_consume"
  | "provider_denial"
  | "code_exchange"
  | "credential_verification"
  | "permission_recheck"
  | "principal_validation"
  | "persistence";

export type SlackBotInstallCallbackFailureReason =
  | "permission_lost"
  | "state_replayed"
  | "provider_denied"
  | "missing_code"
  | "exchange_failed"
  | "scope_mismatch"
  | "identity_mismatch"
  | "credential_verification_failed"
  | "connection_conflict"
  | "principal_mismatch"
  | "persistence_failed"
  | "success_audit_failed";

export async function recordSlackBotInstallCallbackFailure(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    callbackDigest: string;
    installMode: "connect" | "reinstall";
    stage: SlackBotInstallCallbackFailureStage;
    reason: SlackBotInstallCallbackFailureReason;
  },
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(input.callbackDigest)) {
    throw new Error("Slack callback digest must be a lowercase SHA-256 value");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      await assertWorkspaceAccountPairInScope(scopedDb, input.accountId, input.workspaceId);
      await scopedDb.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`slack-callback-failure:${input.workspaceId}:${input.callbackDigest}`}, 0))`,
      );
      const [existing] = await scopedDb
        .select({ id: schema.auditEvents.id })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.accountId, input.accountId),
            eq(schema.auditEvents.workspaceId, input.workspaceId),
            eq(schema.auditEvents.action, "slack_bot.install.callback.failed"),
            eq(schema.auditEvents.targetType, "slack_oauth_callback"),
            eq(schema.auditEvents.targetId, input.callbackDigest),
          ),
        )
        .limit(1);
      if (existing) return false;
      await scopedDb.insert(schema.auditEvents).values(
        withLosslessContentWriteVersion(
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
            action: "slack_bot.install.callback.failed",
            targetType: "slack_oauth_callback",
            targetId: input.callbackDigest,
            metadata: {
              outcome: "failed",
              installMode: input.installMode,
              stage: input.stage,
              reason: input.reason,
            },
          },
          "metadata",
          "metadataCodecVersion",
        ),
      );
      return true;
    },
  );
}
