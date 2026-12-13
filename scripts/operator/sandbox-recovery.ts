import { dbSearchPath, getSettings } from "@opengeni/config";
import {
  authorizeHistoricalSandboxCheckpointRecovery,
  createDb,
  decidePortableWorkspaceRecovery,
  previewPortableWorkspaceRecovery,
  readSandboxLeaseReaperHoldTarget,
  readSandboxWorkspaceRecoveryAsOperator,
  recoverSandboxWorkspaceAsOperator,
} from "@opengeni/db";
import { SandboxRecoveryRequest } from "@opengeni/contracts";
import { z } from "zod";
import { errorMessage } from "@opengeni/contracts/values";

const scopeSchema = z.object({
  accountId: z.uuid(),
  workspaceId: z.uuid(),
  sandboxGroupId: z.uuid(),
});
const authorizationSchema = scopeSchema.extend({
  expectedEpoch: z.number().int().nonnegative(),
  expectedWorkspaceGeneration: z.number().int().nonnegative(),
  expectedArchiveGeneration: z.number().int().nonnegative(),
  selectedRevision: z.string().min(1),
  operationId: z.uuid(),
  subjectId: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(2000),
  acceptHistoricalCheckpoint: z.literal(true),
});

const workspaceScopeSchema = z.object({
  accountId: z.uuid(),
  workspaceId: z.uuid(),
  sessionId: z.uuid(),
  subjectId: z.string().trim().min(1),
});

export async function main(): Promise<void> {
  const [mode, path] = process.argv.slice(2);
  if (
    (mode !== "preview" &&
      mode !== "authorize" &&
      mode !== "apply" &&
      mode !== "preview-copy" &&
      mode !== "decide-copy") ||
    !path
  ) {
    throw new Error(
      "Usage: bun scripts/operator/sandbox-recovery.ts preview|apply|authorize|preview-copy|decide-copy <private-input.json>",
    );
  }
  const raw: unknown = await Bun.file(path).json();
  const workspaceScope = workspaceScopeSchema.safeParse(raw);
  const settings = getSettings();
  const searchPath = dbSearchPath(settings);
  const client = createDb(settings.databaseUrl, {
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
    max: 1,
  });
  try {
    if (mode === "preview-copy" || mode === "decide-copy") {
      try {
        const result =
          mode === "preview-copy"
            ? await previewPortableWorkspaceRecovery(client.db, raw)
            : await decidePortableWorkspaceRecovery(client.db, raw);
        console.log(JSON.stringify(result));
      } catch {
        throw new Error(
          "Portable recovery refused or outcome unknown. Preview the private scope and check the audit before retrying.",
        );
      }
      return;
    }
    if (workspaceScope.success) {
      if (mode === "preview") {
        console.log(
          JSON.stringify(
            await readSandboxWorkspaceRecoveryAsOperator(client.db, workspaceScope.data),
          ),
        );
        return;
      }
      const input = workspaceScopeSchema.extend({ request: SandboxRecoveryRequest }).parse(raw);
      if (mode !== "apply" || !("action" in input.request))
        throw new Error(
          "Workspace recovery uses apply with the exact preview target and retry or continue_fresh action",
        );
      console.log(
        JSON.stringify(
          await recoverSandboxWorkspaceAsOperator(client.db, {
            ...input,
            request: input.request,
          }),
        ),
      );
      return;
    }
    const scope = scopeSchema.parse(raw);
    if (mode === "apply")
      throw new Error("Workspace recovery requires a session and operator subject");
    if (mode === "authorize") {
      const result = await authorizeHistoricalSandboxCheckpointRecovery(
        client.db,
        authorizationSchema.parse(raw),
      );
      console.log(JSON.stringify(result));
      if (!result.authorized) process.exitCode = 2;
      return;
    }
    const lease = await readSandboxLeaseReaperHoldTarget(client.db, scope);
    console.log(
      JSON.stringify(
        lease
          ? {
              ...scope,
              expectedEpoch: lease.leaseEpoch,
              liveness: lease.liveness,
              expectedWorkspaceGeneration: lease.workspaceGeneration,
              expectedArchiveGeneration: lease.archiveGeneration,
              selectedRevision: lease.recovery.archive.current?.revision ?? null,
              restoreStatus: lease.recovery.restore.status,
            }
          : { found: false },
      ),
    );
  } finally {
    await client.close();
  }
}

if (import.meta.main)
  main().catch((error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
