import {
  BrowserSessionCapabilities,
  type BrowserSessionCapabilities as BrowserSessionCapabilitiesValue,
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  EPHEMERAL_CHROMIUM_DRIVER_ID,
  type InteractionLifecycleOperationKind,
  type InteractionPlacement,
  NetworkRouteConfiguration,
  type NetworkRouteConfiguration as NetworkRouteConfigurationValue,
  NetworkRouteConsistency,
  type NetworkRouteConsistency as NetworkRouteConsistencyValue,
  networkRoutePlacementCompatibilityIssue,
} from "@opengeni/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  EPHEMERAL_BROWSER_SESSION_CAPABILITIES,
  MANAGED_BROWSER_SESSION_CAPABILITIES,
} from "./capabilities";
import { networkRouteAuthorityFromRow } from "./reads";
import {
  type BrowserSessionRow,
  assertOperationResource,
  browserSessionFromRows,
  loadOperation,
  lockOperation,
  operationReceipt,
  replayedMutation,
  requestDigest,
  safeInteger,
} from "./rows";
import type {
  BrowserSessionNetworkRouteAuthority,
  PrepareBrowserSessionCreateInput,
} from "./types";

export function browserSessionCreateRequestDigest(input: PrepareBrowserSessionCreateInput): string {
  const capabilities = normalizedBrowserCapabilities(input);
  const revisionSelection = input.identityId
    ? input.resolveDefaultRevision
      ? { kind: "identity_default" as const }
      : input.baseRevisionId
        ? { kind: "exact" as const, revisionId: input.baseRevisionId }
        : { kind: "blank_identity" as const }
    : { kind: "none" as const };
  return requestDigest({
    version: 4,
    associatedSessionId: input.associatedSessionId,
    name: input.name,
    initialUrl: input.initialUrl,
    placement: input.placement,
    driverId: input.driverId,
    engine: input.engine,
    headless: input.headless,
    identityId: input.identityId,
    networkRouteId: input.networkRouteId ?? null,
    linkedComputerSessionId: input.linkedComputerSessionId ?? null,
    revisionSelection,
    // Version 4 included the engine-derived screenshot bit. Preserve its
    // original Lightpanda value only in the digest so an existing create
    // operation remains replayable after correcting advertised capabilities.
    capabilities:
      input.engine === "lightpanda" ? { ...capabilities, screenshots: true } : capabilities,
    actorSubjectId: input.actorSubjectId,
  });
}

export function lifecycleRequestDigest(
  browserSessionId: string,
  kind: InteractionLifecycleOperationKind,
  actorSubjectId: string,
): string {
  return requestDigest({ version: 1, browserSessionId, kind, actorSubjectId });
}

export async function prepareBrowserSessionCreate(
  db: Database,
  input: PrepareBrowserSessionCreateInput,
): Promise<BrowserSessionMutationResponseValue> {
  if (
    input.driverId === EPHEMERAL_CHROMIUM_DRIVER_ID &&
    (input.placement.kind !== "sandbox_group" ||
      input.engine !== "chromium" ||
      !input.headless ||
      input.identityId ||
      input.baseRevisionId ||
      input.networkRouteId ||
      input.linkedComputerSessionId)
  ) {
    throw new BrowserSessionStateError(
      "Ephemeral contexts require headless sandbox Chromium without durable identity, route or desktop",
    );
  }
  const digest = browserSessionCreateRequestDigest(input);
  const browserSessionId = randomUUID();
  const capabilities = normalizedBrowserCapabilities(input);
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await tx.execute(sql`
        select id from workspaces
        where id = ${input.workspaceId} and account_id = ${input.accountId}
        for key share
      `);
        const existingOperation = await loadOperation(tx, input.workspaceId, input.operationId);
        if (existingOperation) {
          return await replayedMutation(tx, input.workspaceId, existingOperation, {
            kind: "create",
            digest,
          });
        }
        const [sourceSession] = await tx
          .select({ id: schema.sessions.id, sandboxGroupId: schema.sessions.sandboxGroupId })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.associatedSessionId),
            ),
          )
          .limit(1);
        if (!sourceSession) throw new BrowserSessionNotFoundError("Associated session not found");
        await assertLinkedComputerAvailable(tx, input);
        const networkRoute = await assertNetworkRouteAvailable(tx, input);
        const identitySelection = await resolveCreateIdentitySelection(tx, input);

        const [insertedOperation] = await tx
          .insert(schema.interactionOperations)
          .values({
            operationId: input.operationId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            resourceKind: "browser_session",
            resourceId: browserSessionId,
            kind: "create",
            requestDigest: digest,
            state: "prepared",
            actorSubjectId: input.actorSubjectId,
          })
          // The operation also has a workspace/operation unique index. Racing
          // retries can pass the primary-key check together and collide there.
          // Arbitrate every constraint; the scoped lookup below proves replay.
          .onConflictDoNothing()
          .returning();
        if (!insertedOperation) {
          const existing = await loadOperation(tx, input.workspaceId, input.operationId);
          if (!existing) {
            throw new BrowserSessionOperationConflictError(
              "Interaction operation id belongs to another workspace",
            );
          }
          return await replayedMutation(tx, input.workspaceId, existing, {
            kind: "create",
            digest,
          });
        }

        const placementColumns = placementToColumns(
          input.placement,
          input.workspaceId,
          input.attachedDeviceWorkspaceId,
        );
        const controllerHostSandboxGroupId =
          input.placement.kind === "sandbox_group"
            ? input.placement.sandboxGroupId
            : input.placement.kind === "external_provider"
              ? sourceSession.sandboxGroupId
              : null;
        const [insertedSession] = await tx
          .insert(schema.browserSessions)
          .values({
            id: browserSessionId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            name: input.name,
            lifecycle: "starting",
            ...placementColumns,
            controllerHostSandboxGroupId,
            driverId: input.driverId,
            engine: input.engine,
            headless: input.headless,
            identityId: identitySelection.identityId,
            baseRevisionId: identitySelection.baseRevisionId,
            networkRouteId: input.networkRouteId ?? null,
            networkRouteVersion: networkRoute?.version ?? null,
            networkRouteConfiguration: networkRoute?.configuration ?? null,
            networkRouteConsistency: networkRoute?.consistency ?? null,
            linkedComputerSessionId: input.linkedComputerSessionId ?? null,
            capabilities,
            createOperationId: input.operationId,
            createdBySubjectId: input.actorSubjectId,
          })
          .returning();
        if (!insertedSession) throw new Error("BrowserSession insert did not return its row");
        const [association] = await tx
          .insert(schema.browserSessionAssociations)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            browserSessionId,
            sessionId: input.associatedSessionId,
            turnId: null,
            attemptId: null,
            relationship: "created",
            actorSubjectId: input.actorSubjectId,
          })
          .returning();
        if (!association) throw new Error("BrowserSession association insert failed");
        await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
        return BrowserSessionMutationResponse.parse({
          session: browserSessionFromRows(insertedSession, [association]),
          operation: operationReceipt(insertedOperation, false),
        });
      }),
  );
}

/**
 * Bind the broker-resolved, secret-free launch authority before controller
 * dispatch. A prepared operation may refresh this binding while no physical
 * controller owns it; after dispatch it is immutable and replay-fenced.
 */
export async function bindBrowserSessionNetworkRouteAuthority(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    operationId: string;
    routeVersion: number;
    credentialVersion: number | null;
    authorityDigest: string;
  },
): Promise<BrowserSessionNetworkRouteAuthority> {
  if (!Number.isSafeInteger(input.routeVersion) || input.routeVersion < 1) {
    throw new BrowserSessionStateError("Network route version is invalid");
  }
  if (
    input.credentialVersion !== null &&
    (!Number.isSafeInteger(input.credentialVersion) || input.credentialVersion < 1)
  ) {
    throw new BrowserSessionStateError("Network route credential version is invalid");
  }
  if (!/^[A-Za-z0-9._~-]{16,256}$/u.test(input.authorityDigest)) {
    throw new BrowserSessionStateError("Network route authority digest is invalid");
  }
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockOperation(tx, input.workspaceId, input.operationId);
        const operation = await loadOperation(tx, input.workspaceId, input.operationId);
        assertOperationResource(operation, input.browserSessionId);
        if (operation!.kind !== "create" && operation!.kind !== "resume") {
          throw new BrowserSessionOperationConflictError(
            "Network route authority belongs to another browser operation",
          );
        }
        const [current] = await tx
          .select()
          .from(schema.browserSessions)
          .where(
            and(
              eq(schema.browserSessions.accountId, input.accountId),
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
            ),
          )
          .for("update")
          .limit(1);
        if (!current) throw new BrowserSessionNotFoundError("BrowserSession not found");
        if (
          !current.networkRouteId ||
          current.networkRouteVersion !== input.routeVersion ||
          !current.networkRouteConfiguration ||
          !current.networkRouteConsistency
        ) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession route does not match this launch authority",
          );
        }
        const configuration = NetworkRouteConfiguration.parse(current.networkRouteConfiguration);
        const hasCredential = "credential" in configuration && configuration.credential !== null;
        if (hasCredential !== (input.credentialVersion !== null)) {
          throw new BrowserSessionStateError(
            "Network route credential authority does not match its configuration",
          );
        }
        if (
          current.networkRouteAuthorityDigest === input.authorityDigest &&
          current.networkRouteCredentialVersion === input.credentialVersion
        ) {
          return networkRouteAuthorityFromRow(current)!;
        }
        if (
          operation!.state !== "prepared" ||
          operation!.controllerGeneration !== null ||
          current.controllerGeneration !== null
        ) {
          throw new BrowserSessionOperationConflictError(
            "Dispatched BrowserSession route authority is immutable",
          );
        }
        const [updated] = await tx
          .update(schema.browserSessions)
          .set({
            networkRouteCredentialVersion: input.credentialVersion,
            networkRouteAuthorityDigest: input.authorityDigest,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.networkRouteVersion, input.routeVersion),
              isNull(schema.browserSessions.controllerGeneration),
            ),
          )
          .returning();
        if (!updated) {
          throw new BrowserSessionOperationConflictError(
            "Network route authority binding lost its fence",
          );
        }
        return networkRouteAuthorityFromRow(updated)!;
      }),
  );
}

function normalizedBrowserCapabilities(
  input: PrepareBrowserSessionCreateInput,
): BrowserSessionCapabilitiesValue {
  return BrowserSessionCapabilities.parse({
    ...(input.driverId === EPHEMERAL_CHROMIUM_DRIVER_ID
      ? EPHEMERAL_BROWSER_SESSION_CAPABILITIES
      : (input.capabilities ?? MANAGED_BROWSER_SESSION_CAPABILITIES)),
    linkedComputer: input.linkedComputerSessionId != null,
  });
}

async function assertNetworkRouteAvailable(
  db: Database,
  input: PrepareBrowserSessionCreateInput,
): Promise<{
  version: number;
  configuration: NetworkRouteConfigurationValue;
  consistency: NetworkRouteConsistencyValue;
} | null> {
  const networkRouteId = input.networkRouteId ?? null;
  if (!networkRouteId) return null;
  const [route] = await db
    .select()
    .from(schema.networkRoutes)
    .where(
      and(
        eq(schema.networkRoutes.accountId, input.accountId),
        eq(schema.networkRoutes.workspaceId, input.workspaceId),
        eq(schema.networkRoutes.id, networkRouteId),
      ),
    )
    .limit(1)
    .for("update");
  if (!route) throw new BrowserSessionNotFoundError("Network route not found");
  if (route.status !== "active") {
    throw new BrowserSessionStateError("Network route is archived");
  }
  const configuration = NetworkRouteConfiguration.parse(route.configuration);
  const consistency = NetworkRouteConsistency.parse(route.consistency);
  const compatibilityIssue = networkRoutePlacementCompatibilityIssue(
    configuration,
    consistency,
    input.placement,
  );
  if (compatibilityIssue) throw new BrowserSessionStateError(compatibilityIssue);
  return {
    version: safeInteger(route.version, "network route version"),
    configuration,
    consistency,
  };
}

async function assertLinkedComputerAvailable(
  db: Database,
  input: PrepareBrowserSessionCreateInput,
): Promise<void> {
  const computerSessionId = input.linkedComputerSessionId ?? null;
  if (!computerSessionId) return;
  if (input.headless) {
    throw new BrowserSessionStateError("A linked ComputerSession requires a headed browser");
  }
  const [computer] = await db
    .select()
    .from(schema.computerSessions)
    .where(
      and(
        eq(schema.computerSessions.accountId, input.accountId),
        eq(schema.computerSessions.workspaceId, input.workspaceId),
        eq(schema.computerSessions.id, computerSessionId),
      ),
    )
    .limit(1)
    .for("update");
  if (!computer) throw new BrowserSessionNotFoundError("Linked ComputerSession not found");
  if (
    computer.lifecycle !== "active" ||
    computer.controllerGeneration === null ||
    computer.placementInstanceId === null
  ) {
    throw new BrowserSessionStateError("Linked ComputerSession is not active");
  }
  if (!computerMatchesPlacement(computer, input.placement)) {
    throw new BrowserSessionStateError("Linked ComputerSession is on another placement");
  }
}

function computerMatchesPlacement(
  row: typeof schema.computerSessions.$inferSelect,
  placement: InteractionPlacement,
): boolean {
  switch (placement.kind) {
    case "sandbox_group":
      return (
        row.placementKind === "sandbox_group" && row.sandboxGroupId === placement.sandboxGroupId
      );
    case "connected_machine":
      return (
        row.placementKind === "connected_machine" && row.connectedSandboxId === placement.sandboxId
      );
    case "attached_device":
      return row.placementKind === "attached_device" && row.deviceId === placement.deviceId;
    case "external_provider":
      return (
        row.placementKind === "external_provider" &&
        row.externalProviderId === placement.providerId &&
        row.externalPlacementId === placement.placementId
      );
  }
}

async function resolveCreateIdentitySelection(
  db: Database,
  input: PrepareBrowserSessionCreateInput,
): Promise<{ identityId: string | null; baseRevisionId: string | null }> {
  const resolveDefault = input.resolveDefaultRevision ?? false;
  if (!input.identityId) {
    if (input.baseRevisionId || resolveDefault) {
      throw new BrowserSessionStateError("BrowserSession revision selection requires an identity");
    }
    return { identityId: null, baseRevisionId: null };
  }
  if (resolveDefault && input.baseRevisionId) {
    throw new BrowserSessionStateError(
      "BrowserSession cannot select both a default and exact revision",
    );
  }
  await db.execute(sql`
    select id from browser_identities
    where workspace_id = ${input.workspaceId} and id = ${input.identityId}
    for share
  `);
  const [identity] = await db
    .select({
      id: schema.browserIdentities.id,
      status: schema.browserIdentities.status,
      defaultRevisionId: schema.browserIdentities.defaultRevisionId,
    })
    .from(schema.browserIdentities)
    .where(
      and(
        eq(schema.browserIdentities.workspaceId, input.workspaceId),
        eq(schema.browserIdentities.id, input.identityId),
      ),
    )
    .limit(1);
  if (!identity) throw new BrowserSessionNotFoundError("BrowserIdentity not found");
  if (identity.status !== "active") {
    throw new BrowserSessionStateError("BrowserIdentity is archived");
  }
  const baseRevisionId = resolveDefault ? identity.defaultRevisionId : input.baseRevisionId;
  if (baseRevisionId) {
    const [revision] = await db
      .select({ id: schema.browserRevisions.id })
      .from(schema.browserRevisions)
      .where(
        and(
          eq(schema.browserRevisions.workspaceId, input.workspaceId),
          eq(schema.browserRevisions.identityId, identity.id),
          eq(schema.browserRevisions.id, baseRevisionId),
        ),
      )
      .limit(1);
    if (!revision) {
      throw new BrowserSessionNotFoundError("BrowserRevision not found");
    }
  }
  return { identityId: identity.id, baseRevisionId: baseRevisionId ?? null };
}

function placementToColumns(
  placement: InteractionPlacement,
  workspaceId: string,
  attachedDeviceWorkspaceId: string | null | undefined,
): {
  placementKind: BrowserSessionRow["placementKind"];
  sandboxGroupId: string | null;
  connectedSandboxId: string | null;
  deviceId: string | null;
  deviceWorkspaceId: string | null;
  externalProviderId: string | null;
  externalPlacementId: string | null;
} {
  return {
    placementKind: placement.kind,
    sandboxGroupId: placement.kind === "sandbox_group" ? placement.sandboxGroupId : null,
    connectedSandboxId: placement.kind === "connected_machine" ? placement.sandboxId : null,
    deviceId: placement.kind === "attached_device" ? placement.deviceId : null,
    deviceWorkspaceId:
      placement.kind === "attached_device" ? (attachedDeviceWorkspaceId ?? workspaceId) : null,
    externalProviderId: placement.kind === "external_provider" ? placement.providerId : null,
    externalPlacementId: placement.kind === "external_provider" ? placement.placementId : null,
  };
}
