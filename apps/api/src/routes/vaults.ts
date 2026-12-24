/**
 * Vault REST routes (design §10B.1.10), all under `/v1/workspaces/:workspaceId`.
 * Each route checks the permission its operation needs; the 0739 routines
 * decide reach (which vaults this person sees) and integrity. Vault errors
 * answer `{ error, message, details? }` with the status from
 * `VAULT_ERROR_HTTP_STATUS`.
 */
import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import {
  CreateVaultItemRequest,
  CreateVaultRequest,
  DeleteVaultRequest,
  ListVaultItemsQuery,
  MoveVaultItemRequest,
  RestoreVaultFieldVersionRequest,
  RevealVaultFieldRequest,
  SetSessionVaultPolicyRequest,
  SetVaultItemApprovalRequest,
  UpdateVaultItemRequest,
  UpdateVaultRequest,
  VAULT_ERROR_HTTP_STATUS,
  type AccessGrant,
  type OrganizationWorkspaceScope,
  type VaultApiError,
  type VaultAvailability,
  type VaultSummary,
} from "@opengeni/contracts";
import {
  authorizationWorkspaceLimit,
  createVaultService,
  getVaultItemApproval,
  isVaultError,
  organizationWorkspaceInScope,
  requireAccessGrantAuthorization,
  requireLiteralPermission,
  requirePermission,
  requireAvailabilityWithinLimit,
  requireSessionAuthorization,
  revokeVaultItemGrant,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  setVaultItemApproval,
  VaultError,
  vaultErrorFromDatabase,
  vaultWriteAuthority,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  type VaultRequestActor,
  type VaultService,
  type VaultServiceDeps,
  MissingPermissionRefusal,
  authorizationHoldsOrganizationAdministration,
} from "@opengeni/core";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ApiHttpError } from "../http/api-error";
import { parseRequestJson, parseRequestQuery } from "../http/request-body";
import { vaultProviderRegistryFor } from "./vault-providers";

const PREFIX = "/v1/workspaces/:workspaceId";

function actorFor(authorization: AccessGrantAuthorization): VaultRequestActor {
  return {
    grant: authorization.grant,
    // Organization vaults: the organization's owner or an admin.
    accountAdmin: authorizationHoldsOrganizationAdministration(authorization),
    // An agent or personal key acting as the person resolves as their human
    // session too; only their own sign-in counts as the person here.
    personSignedIn:
      authorization.canonicalManagedHumanSession || authorization.canonicalLocalHumanSession,
  };
}

/** An organization vault with no availability set works everywhere. */
const EVERY_VAULT_WORKSPACE: VaultAvailability = {
  allowedWorkspaceIds: null,
  allowPersonalWorkspaces: true,
};

function isApiKeyGrant(grant: AccessGrant): boolean {
  return grant.principalKind === "api_key" || grant.principalKind === "configured_key";
}

/**
 * Plaintext reveal (AX-5): API keys need the literal `secrets:read`; people
 * need `secrets:use` and a human session (agents and services are refused).
 * This is only the outer gate: the vault service then checks the item itself
 * (reveal-policy.ts), so a person who may only use a shared or use-only
 * secret is still refused.
 */
function requireRevealAuthority(grant: AccessGrant): void {
  if (isApiKeyGrant(grant)) {
    requireLiteralPermission(grant, "secrets:read");
    return;
  }
  if (grant.principalKind !== "human_session" || grant.serviceInitiator) {
    throw new VaultError(
      "vault_reveal_requires_human",
      "revealing a value needs a person signed in, or an API key with secrets:read",
    );
  }
  requirePermission(grant, "secrets:use");
}

/**
 * Copying a value with `fromReference` returns it in the item response when the
 * new field is text, so it needs reveal authority, not just `secrets:write`.
 */
function requireRevealForCopiedValues(
  grant: AccessGrant,
  payload: { fields?: ReadonlyArray<{ fromReference?: string | undefined }> | undefined },
): void {
  if (payload.fields?.some((field) => field.fromReference !== undefined)) {
    requireRevealAuthority(grant);
  }
}

/** What `secrets:personal` alone may change. */
function assertOwnVault(vault: VaultSummary): void {
  // Only its owner manages a private vault; nobody else reaches one.
  if (vault.ownerKind !== "user" || !vault.canManage)
    throw new MissingPermissionRefusal("secrets:write");
}

function vaultErrorResponse(c: Context, error: VaultError): Response {
  const body: VaultApiError = {
    error: error.code,
    message: error.message,
    ...(error.details ? { details: error.details } : {}),
  };
  return c.json(body, VAULT_ERROR_HTTP_STATUS[error.code] as ContentfulStatusCode);
}

/** Run a handler, answering vault errors with their contract status. */
async function vaultRoute(c: Context, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    const vaultError = isVaultError(error) ? error : vaultErrorFromDatabase(error);
    if (vaultError) return vaultErrorResponse(c, vaultError);
    throw error;
  }
}

export async function authorizeSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: "session.read" | "session.tool_policy.write",
): Promise<void> {
  try {
    await requireSessionAuthorization(deps, grant, { sessionId, operation, surface: "http" });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new ApiHttpError(404, { code: "not_found", message: "Session not found." });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "Session authorization is temporarily unavailable.",
        retryable: true,
      });
    }
    throw error;
  }
}

export function registerVaultRoutes(app: Hono, deps: ApiRouteDeps): void {
  let service: VaultService | null = null;
  const vaults = (): VaultService =>
    (service ??= createVaultService({
      db: deps.db,
      encryptionKey: environmentsEncryptionKeyBytes(deps.settings) ?? null,
    }));
  /** Connected-vault values are read live through the request's providers (W5). */
  const vaultsWithProviders = (actor: VaultRequestActor, workspaceId: string): VaultService =>
    createVaultService({
      db: deps.db,
      encryptionKey: environmentsEncryptionKeyBytes(deps.settings) ?? null,
      providers: vaultProviderRegistryFor(deps, { workspaceId, subjectId: actor.grant.subjectId }),
    });

  async function authorize(c: Context, permission: "secrets:list" | "secrets:write") {
    const workspaceId = c.req.param("workspaceId")!;
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    requirePermission(authorization.grant, permission);
    return {
      workspaceId,
      actor: actorFor(authorization),
      limit: authorizationWorkspaceLimit(authorization),
    };
  }

  /**
   * A key or agent limited to selected workspaces only changes an
   * organization vault that stays in them, before and after.
   */
  async function requireVaultWithinLimit(
    limit: OrganizationWorkspaceScope,
    actor: VaultRequestActor,
    workspaceId: string,
    vaultId: string,
    requested?: VaultAvailability | null,
  ) {
    // Without organization administration the service refuses these changes.
    if (limit.kind === "all" || !actor.accountAdmin) return;
    const { vaults: organizationVaults } = await vaults().listOrganization(actor, workspaceId);
    // The database reads the id in any letter case.
    const id = vaultId.toLowerCase();
    const stored = organizationVaults.find((vault) => vault.id === id);
    if (!stored) {
      // A workspace or Only me vault has no organization reach to check.
      if ((await vaults().list(actor, workspaceId)).some((vault) => vault.id === id)) return;
      throw new VaultError("vault_not_found", "vault not found", { vaultId });
    }
    requireAvailabilityWithinLimit(
      limit,
      [
        stored.availability ?? EVERY_VAULT_WORKSPACE,
        ...(requested === undefined ? [] : [requested ?? EVERY_VAULT_WORKSPACE]),
      ],
      "This vault",
    );
  }

  /**
   * Changing what a vault holds, or the vault itself: `secrets:write` reaches
   * every vault the caller sees, `secrets:personal` only their own.
   */
  async function authorizeVaultChange(c: Context) {
    const workspaceId = c.req.param("workspaceId")!;
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const { grant } = authorization;
    const actor = actorFor(authorization);
    const { write, own } = vaultWriteAuthority(grant);
    if (!own) requirePermission(grant, "secrets:write");
    const requireOwn = async (vaultId: string): Promise<void> => {
      if (!write) assertOwnVault(await vaults().get(actor, workspaceId, vaultId));
    };
    const vaultId = c.req.param("vaultId");
    if (vaultId !== undefined) await requireOwn(vaultId);
    return {
      workspaceId,
      actor,
      limit: authorizationWorkspaceLimit(authorization),
      write,
      requireOwn,
    };
  }

  /** The item must live in the vault the path names. */
  async function itemInVault(
    actor: VaultRequestActor,
    workspaceId: string,
    vaultId: string,
    itemId: string,
  ) {
    const item = await vaults().getItem(actor, workspaceId, itemId);
    if (item.vaultId !== vaultId) {
      throw new VaultError("vault_item_not_found", "item not found", { itemId });
    }
    return item;
  }

  // Vaults ------------------------------------------------------------------

  app.get(`${PREFIX}/vaults`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:list");
      return c.json({ vaults: await vaults().list(actor, workspaceId) });
    }),
  );

  // Every organization vault, wherever it works: the people who manage them
  // see them all, not only the ones that reach this workspace. A key or agent
  // limited to selected workspaces sees the ones that work in any of those.
  app.get(`${PREFIX}/organization-vaults`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor, limit } = await authorize(c, "secrets:list");
      if (!actor.accountAdmin) throw new MissingPermissionRefusal("account:admin");
      const listed = await vaults().listOrganization(actor, workspaceId);
      return c.json({
        ...listed,
        vaults: listed.vaults.filter(
          ({ availability }) =>
            limit.kind === "all" ||
            !availability?.allowedWorkspaceIds ||
            availability.allowedWorkspaceIds.some((id) => organizationWorkspaceInScope(limit, id)),
        ),
      });
    }),
  );

  app.post(`${PREFIX}/vaults`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor, limit, write } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, CreateVaultRequest);
      if (!write && payload.ownerKind !== "user")
        throw new MissingPermissionRefusal("secrets:write");
      if (payload.ownerKind === "organization") {
        if (!actor.accountAdmin) throw new MissingPermissionRefusal("account:admin");
        requireAvailabilityWithinLimit(
          limit,
          [payload.availability ?? EVERY_VAULT_WORKSPACE],
          "This vault",
        );
      }
      return c.json(await vaults().create(actor, workspaceId, payload), 201);
    }),
  );

  app.get(`${PREFIX}/vaults/:vaultId`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:list");
      return c.json(await vaults().get(actor, workspaceId, c.req.param("vaultId")!));
    }),
  );

  app.patch(`${PREFIX}/vaults/:vaultId`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor, limit } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, UpdateVaultRequest);
      await requireVaultWithinLimit(
        limit,
        actor,
        workspaceId,
        c.req.param("vaultId")!,
        payload.availability,
      );
      return c.json(await vaults().update(actor, workspaceId, c.req.param("vaultId")!, payload));
    }),
  );

  app.delete(`${PREFIX}/vaults/:vaultId`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor, limit } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, DeleteVaultRequest);
      await requireVaultWithinLimit(limit, actor, workspaceId, c.req.param("vaultId")!);
      await vaults().remove(actor, workspaceId, c.req.param("vaultId")!, payload.confirmName);
      return c.body(null, 204);
    }),
  );

  // Items -------------------------------------------------------------------

  app.get(`${PREFIX}/vaults/:vaultId/items`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:list");
      const parsed = parseRequestQuery(ListVaultItemsQuery, c.req.query(), {
        status: 422,
        message: "Invalid vault item query",
      });
      return c.json(
        // Providers let opening a linked vault refresh a stale mirror first.
        await vaultsWithProviders(actor, workspaceId).listItems(
          actor,
          workspaceId,
          c.req.param("vaultId")!,
          parsed,
        ),
      );
    }),
  );

  app.post(`${PREFIX}/vaults/:vaultId/items`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, CreateVaultItemRequest);
      requireRevealForCopiedValues(actor.grant, payload);
      return c.json(
        await vaultsWithProviders(actor, workspaceId).createItem(
          actor,
          workspaceId,
          c.req.param("vaultId")!,
          payload,
        ),
        201,
      );
    }),
  );

  app.get(`${PREFIX}/vaults/:vaultId/items/:itemId`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:list");
      return c.json(
        await itemInVault(actor, workspaceId, c.req.param("vaultId")!, c.req.param("itemId")!),
      );
    }),
  );

  app.patch(`${PREFIX}/vaults/:vaultId/items/:itemId`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, UpdateVaultItemRequest);
      requireRevealForCopiedValues(actor.grant, payload);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(
        await vaultsWithProviders(actor, workspaceId).updateItem(
          actor,
          workspaceId,
          itemId,
          payload,
        ),
      );
    }),
  );

  app.delete(`${PREFIX}/vaults/:vaultId/items/:itemId`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorizeVaultChange(c);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      if (c.req.query("permanent") === "true") {
        await vaults().deleteItemPermanently(actor, workspaceId, itemId);
      } else {
        await vaultsWithProviders(actor, workspaceId).archiveItem(actor, workspaceId, itemId);
      }
      return c.body(null, 204);
    }),
  );

  app.post(`${PREFIX}/vaults/:vaultId/items/:itemId/restore`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorizeVaultChange(c);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(await vaults().restoreItem(actor, workspaceId, itemId));
    }),
  );

  app.post(`${PREFIX}/vaults/:vaultId/items/:itemId/move`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor, requireOwn } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, MoveVaultItemRequest);
      await requireOwn(payload.targetVaultId);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      // A connected source or target is read, written and archived through this
      // request's providers, like every other connected read and write.
      return c.json(
        await vaultsWithProviders(actor, workspaceId).moveItem(actor, workspaceId, itemId, payload),
      );
    }),
  );

  // Approval for each use ----------------------------------------------------
  // Which of the item's fields an agent may use only with the acting person's
  // approval each time, and the approvals in force. Changing either is for a
  // signed-in person; the core refuses API keys and agents.

  const approvalDeps = (): VaultServiceDeps => ({
    db: deps.db,
    encryptionKey: environmentsEncryptionKeyBytes(deps.settings) ?? null,
  });

  app.get(`${PREFIX}/vaults/:vaultId/items/:itemId/approval`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:list");
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(await getVaultItemApproval(approvalDeps(), actor, workspaceId, itemId));
    }),
  );

  app.put(`${PREFIX}/vaults/:vaultId/items/:itemId/approval`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:write");
      const payload = await parseRequestJson(c, SetVaultItemApprovalRequest);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(
        await setVaultItemApproval(approvalDeps(), actor, workspaceId, itemId, payload),
      );
    }),
  );

  app.post(`${PREFIX}/vaults/:vaultId/items/:itemId/approval/grants/:grantId/revoke`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:write");
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(
        await revokeVaultItemGrant(
          approvalDeps(),
          actor,
          workspaceId,
          itemId,
          c.req.param("grantId")!,
        ),
      );
    }),
  );

  // Fields ------------------------------------------------------------------

  app.post(`${PREFIX}/vaults/:vaultId/items/:itemId/fields/:fieldId/reveal`, (c) =>
    vaultRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
      requirePermission(authorization.grant, "secrets:list");
      requireRevealAuthority(authorization.grant);
      const payload = await parseRequestJson(c, RevealVaultFieldRequest);
      const actor = actorFor(authorization);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(
        await vaultsWithProviders(actor, workspaceId).revealField(
          actor,
          workspaceId,
          c.req.param("fieldId")!,
          {
            ...payload,
            itemId,
          },
        ),
      );
    }),
  );

  app.get(`${PREFIX}/vaults/:vaultId/items/:itemId/fields/:fieldId/versions`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorize(c, "secrets:list");
      const item = await itemInVault(
        actor,
        workspaceId,
        c.req.param("vaultId")!,
        c.req.param("itemId")!,
      );
      const fieldId = c.req.param("fieldId")!;
      if (!item.fields.some((field) => field.id === fieldId)) {
        throw new VaultError("vault_field_not_found", "field not found", { fieldId });
      }
      return c.json({ versions: await vaults().listFieldVersions(actor, workspaceId, fieldId) });
    }),
  );

  app.post(`${PREFIX}/vaults/:vaultId/items/:itemId/fields/:fieldId/restore`, (c) =>
    vaultRoute(c, async () => {
      const { workspaceId, actor } = await authorizeVaultChange(c);
      const payload = await parseRequestJson(c, RestoreVaultFieldVersionRequest);
      const itemId = c.req.param("itemId")!;
      await itemInVault(actor, workspaceId, c.req.param("vaultId")!, itemId);
      return c.json(
        await vaults().restoreFieldVersion(
          actor,
          workspaceId,
          itemId,
          c.req.param("fieldId")!,
          payload.version,
        ),
      );
    }),
  );

  // Session policy ----------------------------------------------------------

  app.put(`${PREFIX}/sessions/:sessionId/vault-policy`, (c) =>
    vaultRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      const sessionId = c.req.param("sessionId")!;
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      await authorizeSession(deps, authorization.grant, sessionId, "session.tool_policy.write");
      requirePermission(authorization.grant, "secrets:use");
      const payload = await parseRequestJson(c, SetSessionVaultPolicyRequest);
      return c.json(
        await vaults().setSessionPolicy(
          actorFor(authorization),
          workspaceId,
          sessionId,
          payload.policy,
        ),
      );
    }),
  );

  app.get(`${PREFIX}/sessions/:sessionId/secrets`, (c) =>
    vaultRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      const sessionId = c.req.param("sessionId")!;
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:read",
      );
      // Item names, usernames and vault names are secret metadata.
      requirePermission(authorization.grant, "secrets:list");
      await authorizeSession(deps, authorization.grant, sessionId, "session.read");
      return c.json(await vaults().sessionSecrets(actorFor(authorization), workspaceId, sessionId));
    }),
  );
}
