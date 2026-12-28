import { dbSearchPath, getSettings } from "@opengeni/config";
import {
  claimOrganizationRetentionDeletion,
  completeOrganizationRetentionDeletion,
  createDb,
  failOrganizationRetentionDeletion,
  finalizeOrganizationRetentionDeletion,
  listOrganizationRetentionDeletionObjects,
  nestedErrorRecords,
  nestedPostgresMessage,
  previewOrganizationRetentionDeletions,
  recordOrganizationRetentionObjectDeleted,
  type DbClient,
} from "@opengeni/db";
import type {
  OrganizationRetentionDeletionClaim,
  OrganizationRetentionDatabaseFinalization,
  OrganizationRetentionDeletionObject,
  OrganizationRetentionDeletionPreview,
  OrganizationRetentionDeletionResult,
} from "@opengeni/contracts";
import { deleteKnowledgeFileText } from "@opengeni/core";
import { createObjectStorage } from "@opengeni/storage";
import { dropSiteSqlDatabases } from "./site-sql/manage";

export type OrganizationRetentionSweepPorts = Readonly<{
  preview: (input: {
    organizationId: string;
    limit: number;
  }) => Promise<OrganizationRetentionDeletionPreview[]>;
  claim: (input: {
    organizationId: string;
    operationId: string;
    excludedMembershipIds: string[];
  }) => Promise<OrganizationRetentionDeletionClaim | null>;
  listObjects: (input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectBucket: string;
    limit: number;
  }) => Promise<OrganizationRetentionDeletionObject[]>;
  deleteObject: (input: { objectBucket: string; objectKey: string }) => Promise<void>;
  deleteSiteSql?: (siteId: string) => Promise<"dropped" | "not_configured">;
  recordObjectDeleted: (input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectKind: OrganizationRetentionDeletionObject["objectKind"];
    sourceId: string;
    objectBucket: string;
    objectKey: string;
    siteSqlHandled?: boolean;
  }) => Promise<boolean>;
  finalizeDatabase: (input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectBucket: string;
  }) => Promise<OrganizationRetentionDatabaseFinalization>;
  complete: (input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    objectBucket: string;
  }) => Promise<OrganizationRetentionDeletionResult>;
  fail: (input: {
    organizationId: string;
    membershipId: string;
    operationId: string;
    reasonCode: string;
  }) => Promise<boolean>;
  newOperationId: () => string;
}>;

export type OrganizationRetentionSweepFailure = {
  membershipId: string;
  operationId: string;
  reasonCode: string;
  detail?: string;
};

export async function runOrganizationRetentionSweep(
  input: { organizationId: string; limit: number; dryRun: boolean; objectBucket?: string },
  ports: OrganizationRetentionSweepPorts,
): Promise<
  | { dryRun: true; organizationId: string; candidates: OrganizationRetentionDeletionPreview[] }
  | {
      dryRun: false;
      organizationId: string;
      completed: OrganizationRetentionDeletionResult[];
      failed: OrganizationRetentionSweepFailure[];
    }
> {
  if (input.dryRun) {
    return {
      dryRun: true,
      organizationId: input.organizationId,
      candidates: await ports.preview({
        organizationId: input.organizationId,
        limit: input.limit,
      }),
    };
  }
  if (!input.objectBucket) {
    throw new Error("Object storage bucket is required for destructive retention");
  }
  const completed: OrganizationRetentionDeletionResult[] = [];
  const failed: OrganizationRetentionSweepFailure[] = [];
  const attemptedMembershipIds: string[] = [];
  for (let index = 0; index < input.limit; index += 1) {
    const operationId = ports.newOperationId();
    const claim = await ports.claim({
      organizationId: input.organizationId,
      operationId,
      excludedMembershipIds: attemptedMembershipIds,
    });
    if (!claim) break;
    attemptedMembershipIds.push(claim.membershipId);
    let reasonCode = "operator_execution_failed";
    try {
      await ports.finalizeDatabase({
        organizationId: input.organizationId,
        membershipId: claim.membershipId,
        operationId,
        objectBucket: input.objectBucket,
      });
      for (;;) {
        const objects = await ports.listObjects({
          organizationId: input.organizationId,
          membershipId: claim.membershipId,
          operationId,
          objectBucket: input.objectBucket,
          limit: 100,
        });
        if (objects.length === 0) break;
        for (const object of objects) {
          if (object.objectBucket !== input.objectBucket) {
            throw new Error("Retention object bucket does not match configured storage");
          }
          if (object.objectKind === "site_sql") {
            if ((await ports.deleteSiteSql?.(object.objectKey)) !== "dropped") {
              reasonCode = "site_sql_gateway_not_configured";
              throw new Error("Site SQL cleanup is not configured");
            }
          } else {
            await ports.deleteObject({
              objectBucket: object.objectBucket,
              objectKey: object.objectKey,
            });
          }
          await ports.recordObjectDeleted({
            organizationId: input.organizationId,
            membershipId: claim.membershipId,
            operationId,
            objectKind: object.objectKind,
            sourceId: object.sourceId,
            objectBucket: object.objectBucket,
            objectKey: object.objectKey,
            ...(object.objectKind === "site_sql" ? { siteSqlHandled: true } : {}),
          });
        }
      }
      completed.push(
        await ports.complete({
          organizationId: input.organizationId,
          membershipId: claim.membershipId,
          operationId,
          objectBucket: input.objectBucket,
        }),
      );
    } catch (error) {
      // The database names what is left by kind and number only. Of any other
      // refusal only the key's own name is told: the message can hold a row.
      const constraint = [...nestedErrorRecords(error)]
        .map((record) => record.constraint_name)
        .find((name): name is string => typeof name === "string" && /^\w{1,63}$/.test(name));
      const incomplete = constraint === "retention_deletion_incomplete";
      if (incomplete) reasonCode = "retention_deletion_incomplete";
      const detail = incomplete
        ? nestedPostgresMessage(error)
        : constraint
          ? `database constraint: ${constraint}`
          : null;
      await ports
        .fail({
          organizationId: input.organizationId,
          membershipId: claim.membershipId,
          operationId,
          reasonCode,
        })
        .catch(() => false);
      failed.push({
        membershipId: claim.membershipId,
        operationId,
        reasonCode,
        ...(detail ? { detail } : {}),
      });
    }
  }
  return { dryRun: false, organizationId: input.organizationId, completed, failed };
}

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

async function main(): Promise<void> {
  const organizationId = argument("--organization-id");
  if (!organizationId || !/^[0-9a-f-]{36}$/i.test(organizationId)) {
    throw new Error("--organization-id <uuid> is required");
  }
  const rawLimit = argument("--limit") ?? "10";
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("--limit must be an integer from 1 to 100");
  }
  const dryRun = process.argv.includes("--dry-run");
  const settings = getSettings();
  const searchPath = dbSearchPath(settings);
  const client: DbClient = createDb(settings.databaseUrl, {
    serviceName: "sweep-organization-retention",
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
    max: 2,
  });
  try {
    const storage = dryRun ? null : createObjectStorage(settings);
    if (!dryRun && !storage)
      throw new Error("Object storage is required for destructive retention");
    const result = await runOrganizationRetentionSweep(
      {
        organizationId,
        limit,
        dryRun,
        ...(storage ? { objectBucket: storage.bucket } : {}),
      },
      {
        preview: async (request) => await previewOrganizationRetentionDeletions(client.db, request),
        claim: async (request) => await claimOrganizationRetentionDeletion(client.db, request),
        listObjects: async (request) =>
          await listOrganizationRetentionDeletionObjects(client.db, request),
        deleteObject: async ({ objectBucket, objectKey }) => {
          if (objectBucket !== storage!.bucket) {
            throw new Error("Retention object bucket does not match configured storage");
          }
          await deleteKnowledgeFileText(storage!, objectKey);
          await storage!.deleteObject(objectKey);
        },
        recordObjectDeleted: async (request) =>
          await recordOrganizationRetentionObjectDeleted(client.db, request),
        deleteSiteSql: async (siteId) => {
          const erased = await dropSiteSqlDatabases({ settings }, [siteId]);
          if (erased.status === "not_configured") {
            console.warn("[organization-retention] Site SQL cleanup awaits a configured gateway", {
              siteId,
            });
            return "not_configured";
          }
          if (!erased.dropped.includes(siteId))
            throw new Error("Site SQL cleanup did not complete");
          return "dropped";
        },
        finalizeDatabase: async (request) =>
          await finalizeOrganizationRetentionDeletion(client.db, request),
        complete: async (request) =>
          await completeOrganizationRetentionDeletion(client.db, request),
        fail: async (request) => await failOrganizationRetentionDeletion(client.db, request),
        newOperationId: () => crypto.randomUUID(),
      },
    );
    console.log(JSON.stringify(result, null, 2));
    if (!result.dryRun && result.failed.length > 0) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

if (import.meta.main) await main();
