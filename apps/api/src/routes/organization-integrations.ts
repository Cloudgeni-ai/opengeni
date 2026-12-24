import {
  CreateOrganizationWebhookRequest,
  CreateOrganizationWebhookResponse,
  GetOrganizationCredentialProviderResponse,
  ListOrganizationWebhookDeliveriesResponse,
  ListOrganizationWebhooksResponse,
  OrganizationCredentialProvider,
  OrganizationWebhook,
  PutOrganizationCredentialProviderRequest,
  PutOrganizationCredentialProviderResponse,
  RotateOrganizationCredentialProviderSecretResponse,
  RotateOrganizationWebhookSecretResponse,
  UpdateOrganizationWebhookRequest,
  type AccessContext,
} from "@opengeni/contracts";
import {
  accountScopedApiKeyWorkspaceAuthority,
  credentialWorkspaceLimit,
  accessGrantAuthorizationFromContext,
  holdsOrganizationAdministration,
  requireOrganizationAdministrationStamp,
  requireAccessContext,
  requireReachWithinLimit,
  requireCanonicalLocalAccountAdministrator,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  isVerifiedDelegatedHumanAuthorization,
  MissingPermissionRefusal,
} from "@opengeni/core";
import {
  createOrganizationWebhook,
  deleteOrganizationCredentialProvider,
  deleteOrganizationWebhook,
  encryptEnvironmentValue,
  getOrganizationCredentialProvider,
  getOrganizationWebhook,
  listOrganizationWebhookDeliveries,
  listOrganizationWebhooks,
  OrganizationIntegrationWorkspaceError,
  OrganizationWebhookLimitError,
  redeliverOrganizationWebhookDelivery,
  rotateOrganizationCredentialProviderSecret,
  rotateOrganizationWebhookSecret,
  updateOrganizationWebhook,
  upsertOrganizationCredentialProvider,
  withAccountRls,
  withCredentialProviderConfigurationLock,
  type Database,
  type OrganizationCredentialProviderRow,
  type OrganizationWebhookRow,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { organizationApiKeyAccess, requireOrganizationApiKeyControlPermission } from "./api-keys";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import {
  integrationDeliveryProjection as deliveryProjection,
  integrationProviderFields,
  integrationRouteConfiguration,
  integrationWebhookFields,
  isIntegrationAgent,
  newIntegrationSecret,
} from "./workspace-integrations";
import { integrationBody as body } from "./integration-body";

/**
 * The organization's owner or an admin, signed in as themselves (or a verified
 * agent acting as them with `account:admin` in its access), or a verified
 * full-access organization key; never workspace keys or agent attempts.
 */
export function requireOrganizationIntegrationAdmin(
  context: AccessContext,
  organizationId: string,
  authorization?: AccessGrantAuthorization,
): string {
  if (context.workspaceGrants.some(isIntegrationAgent)) {
    throw new HTTPException(403, {
      message: "Agent attempts cannot manage organization integrations",
    });
  }
  const grant = context.accountGrants.find(
    (candidate) =>
      candidate.accountId === organizationId && candidate.subjectId === context.subjectId,
  );
  if (!grant) {
    throw new MissingPermissionRefusal("account:admin");
  }
  if (context.subjectId.startsWith("api_key:")) {
    requireOrganizationApiKeyControlPermission(context, organizationId);
    const authority = accountScopedApiKeyWorkspaceAuthority(context);
    if (
      !authority ||
      authority.accountId !== organizationId ||
      organizationApiKeyAccess(authority.permissions) !== "full"
    ) {
      throw new HTTPException(403, { message: "organization API key authority required" });
    }
  } else {
    if (!holdsOrganizationAdministration(context, organizationId))
      throw new MissingPermissionRefusal("account:admin");
    if (
      !authorization ||
      !(
        authorization.canonicalManagedHumanSession ||
        authorization.canonicalLocalHumanSession ||
        isVerifiedDelegatedHumanAuthorization(authorization)
      ) ||
      authorization.grant.accountId !== organizationId ||
      authorization.authenticatedSubjectId !== context.subjectId ||
      context.workspaceGrants.some((candidate) => candidate.metadata?.delegated === true)
    ) {
      throw new HTTPException(403, { message: "Canonical organization administrator required" });
    }
    requireOrganizationAdministrationStamp(authorization);
  }
  return grant.subjectId;
}

function providerProjection(
  row: OrganizationCredentialProviderRow,
): OrganizationCredentialProvider {
  return OrganizationCredentialProvider.parse({
    ...integrationProviderFields(row),
    organizationId: row.accountId,
    workspaceFilter: row.workspaceFilter,
    allowPersonalWorkspaces: row.allowPersonalWorkspaces,
    allowedWorkspaceIds: row.allowedWorkspaceIds,
  });
}
function webhookProjection(row: OrganizationWebhookRow): OrganizationWebhook {
  return OrganizationWebhook.parse({
    ...integrationWebhookFields(row),
    organizationId: row.accountId,
    workspaceFilter: row.workspaceFilter,
    allowedWorkspaceIds: row.allowedWorkspaceIds,
  });
}

/** A picked workspace that isn't one of the organization's shared workspaces is a 422. */
async function withPickedWorkspaces<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof OrganizationIntegrationWorkspaceError)
      throw new HTTPException(422, { message: error.message });
    throw error;
  }
}

/**
 * The organization an owner or admin manages through this request (see
 * requireOrganizationIntegrationAdmin); browser mutations must be same-origin.
 */
export async function requireOrganizationIntegrationScope(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string | undefined,
): Promise<{ accountId: string; subjectId: string; context: AccessContext }> {
  const id = z.string().uuid().safeParse(organizationId);
  if (!id.success) throw new HTTPException(422, { message: "invalid organization id" });
  const context = await requireAccessContext(c, deps);
  const accountId = id.data.toLowerCase();
  let authorization: AccessGrantAuthorization | undefined;
  if (!accountScopedApiKeyWorkspaceAuthority(context)) {
    if (deps.settings.productAccessMode === "local") {
      authorization = (await requireCanonicalLocalAccountAdministrator(c, deps, accountId))
        .authorization;
    } else {
      const grant = context.workspaceGrants.find((candidate) => candidate.accountId === accountId);
      if (grant) authorization = accessGrantAuthorizationFromContext(context, grant);
    }
  }
  const subjectId = requireOrganizationIntegrationAdmin(context, accountId, authorization);
  if (!accountScopedApiKeyWorkspaceAuthority(context) && !["GET", "HEAD"].includes(c.req.method))
    requireSameOriginBrowserMutation(c, deps);
  c.header("cache-control", "private, no-store");
  return { accountId, subjectId, context };
}

export function registerOrganizationIntegrationRoutes(app: Hono, deps: ApiRouteDeps): void {
  const scope = async (c: Context) => {
    const { accountId, subjectId } = await requireOrganizationIntegrationScope(
      c,
      deps,
      c.req.param("organizationId"),
    );
    return { accountId, subjectId };
  };
  /**
   * The same, for a change: a webhook receives chat events and a credential
   * provider answers for chats, so a key or agent limited to selected
   * workspaces only changes one that stays inside them, before and after.
   */
  const changeScope = async (c: Context) => {
    const { accountId, subjectId, context } = await requireOrganizationIntegrationScope(
      c,
      deps,
      c.req.param("organizationId"),
    );
    const limit = credentialWorkspaceLimit(context);
    const requireWebhook = (webhook: Pick<OrganizationWebhookRow, "allowedWorkspaceIds">) =>
      requireReachWithinLimit(limit, webhook.allowedWorkspaceIds, "This webhook");
    const requireProvider = (
      provider: Pick<
        OrganizationCredentialProviderRow,
        "allowedWorkspaceIds" | "allowPersonalWorkspaces"
      >,
    ) =>
      requireReachWithinLimit(
        limit,
        provider.allowPersonalWorkspaces ? null : provider.allowedWorkspaceIds,
        "This credential provider",
      );
    return {
      target: { accountId, subjectId },
      requireWebhook,
      requireProvider,
      /** Change one webhook, held still while a limited credential's reach is checked. */
      webhook: async <T>(webhookId: string, change: (db: Database) => Promise<T>): Promise<T> => {
        if (limit.kind === "all") return await change(deps.db);
        return await withAccountRls(deps.db, accountId, async (tx) => {
          const existing = await getOrganizationWebhook(
            tx,
            { accountId, webhookId },
            { forUpdate: true },
          );
          if (existing) requireWebhook(existing);
          return await change(tx);
        });
      },
      /** The same for the credential provider, under its configuration lock. */
      provider: async <T>(change: (db: Database) => Promise<T>): Promise<T> => {
        if (limit.kind === "all") return await change(deps.db);
        return await withCredentialProviderConfigurationLock(deps.db, { accountId }, async (tx) => {
          const existing = await getOrganizationCredentialProvider(tx, { accountId });
          if (existing) requireProvider(existing);
          return await change(tx);
        });
      },
    };
  };
  const { requireKey, requireDeployableUrl: requireUrl } = integrationRouteConfiguration(
    deps,
    "organization",
  );
  const encrypted = (secret: string): string => encryptEnvironmentValue(requireKey(), secret);
  const webhookId = (c: Context): string => {
    const id = z.string().uuid().safeParse(c.req.param("webhookId"));
    if (!id.success) throw new HTTPException(404, { message: "Webhook not found" });
    return id.data;
  };
  const base = "/v1/organizations/:organizationId";
  app.get(`${base}/credential-provider`, async (c) => {
    const target = await scope(c);
    const row = await getOrganizationCredentialProvider(deps.db, target);
    return c.json(
      GetOrganizationCredentialProviderResponse.parse({
        provider: row ? providerProjection(row) : null,
      }),
    );
  });
  app.put(`${base}/credential-provider`, async (c) => {
    const { target, requireProvider } = await changeScope(c);
    const request = await body(c, PutOrganizationCredentialProviderRequest, 422);
    requireUrl(request.url);
    const {
      row: providerRow,
      secret: signingSecret,
      created,
    } = await withPickedWorkspaces(() =>
      withCredentialProviderConfigurationLock(deps.db, target, async (tx) => {
        const existing = await getOrganizationCredentialProvider(tx, target);
        if (existing) requireProvider(existing);
        requireProvider({
          allowPersonalWorkspaces: request.allowPersonalWorkspaces ?? false,
          allowedWorkspaceIds:
            request.allowedWorkspaceIds === undefined
              ? (existing?.allowedWorkspaceIds ?? null)
              : request.allowedWorkspaceIds,
        });
        const secret = existing ? undefined : newIntegrationSecret("ogcp");
        const row = await upsertOrganizationCredentialProvider(tx, {
          accountId: target.accountId,
          url: request.url,
          enabled: request.enabled ?? true,
          timeoutMs: request.timeoutMs ?? 10_000,
          workspaceFilter: request.workspaceFilter,
          allowPersonalWorkspaces: request.allowPersonalWorkspaces ?? false,
          ...(request.allowedWorkspaceIds !== undefined
            ? { allowedWorkspaceIds: request.allowedWorkspaceIds }
            : {}),
          createdBySubjectId: target.subjectId,
          ...(secret ? { secretEncrypted: encrypted(secret) } : {}),
        });
        return { row, secret, created: !existing };
      }),
    );
    return c.json(
      PutOrganizationCredentialProviderResponse.parse({
        provider: providerProjection(providerRow),
        ...(signingSecret ? { secret: signingSecret } : {}),
      }),
      created ? 201 : 200,
    );
  });
  app.delete(`${base}/credential-provider`, async (c) => {
    const { target, provider } = await changeScope(c);
    await provider((db) => deleteOrganizationCredentialProvider(db, target));
    return c.body(null, 204);
  });
  app.post(`${base}/credential-provider/rotate-secret`, async (c) => {
    const { target, provider } = await changeScope(c);
    const secret = newIntegrationSecret("ogcp");
    const row = await provider((db) =>
      rotateOrganizationCredentialProviderSecret(db, {
        ...target,
        secretEncrypted: encrypted(secret),
      }),
    );
    if (!row) throw new HTTPException(404, { message: "Credential provider not found" });
    return c.json(
      RotateOrganizationCredentialProviderSecretResponse.parse({
        provider: providerProjection(row),
        secret,
      }),
    );
  });
  app.get(`${base}/webhooks`, async (c) => {
    const rows = await listOrganizationWebhooks(deps.db, await scope(c));
    return c.json(
      ListOrganizationWebhooksResponse.parse({ webhooks: rows.map(webhookProjection) }),
    );
  });
  app.post(`${base}/webhooks`, async (c) => {
    const { target, requireWebhook } = await changeScope(c);
    const request = await body(c, CreateOrganizationWebhookRequest, 422);
    requireWebhook({ allowedWorkspaceIds: request.allowedWorkspaceIds ?? null });
    requireUrl(request.url);
    const secret = newIntegrationSecret("whsec");
    try {
      const row = await withPickedWorkspaces(() =>
        createOrganizationWebhook(deps.db, {
          accountId: target.accountId,
          url: request.url,
          secretEncrypted: encrypted(secret),
          eventTypes: request.eventTypes,
          enabled: request.enabled ?? true,
          description: request.description ?? null,
          workspaceFilter: request.workspaceFilter,
          allowedWorkspaceIds: request.allowedWorkspaceIds ?? null,
          createdBySubjectId: target.subjectId,
        }),
      );
      return c.json(
        CreateOrganizationWebhookResponse.parse({ webhook: webhookProjection(row), secret }),
        201,
      );
    } catch (error) {
      if (error instanceof OrganizationWebhookLimitError)
        throw new HTTPException(409, { message: error.message });
      throw error;
    }
  });
  app.get(`${base}/webhooks/:webhookId`, async (c) => {
    const target = await scope(c);
    const row = await getOrganizationWebhook(deps.db, {
      accountId: target.accountId,
      webhookId: webhookId(c),
    });
    if (!row) throw new HTTPException(404, { message: "Webhook not found" });
    return c.json(webhookProjection(row));
  });
  app.patch(`${base}/webhooks/:webhookId`, async (c) => {
    const { target, requireWebhook, webhook } = await changeScope(c);
    const request = await body(c, UpdateOrganizationWebhookRequest, 422);
    if (request.url) requireUrl(request.url);
    const { allowedWorkspaceIds } = request;
    if (allowedWorkspaceIds !== undefined) requireWebhook({ allowedWorkspaceIds });
    const id = webhookId(c);
    const row = await withPickedWorkspaces(() =>
      webhook(id, (db) =>
        updateOrganizationWebhook(db, {
          accountId: target.accountId,
          webhookId: id,
          ...(request.url !== undefined ? { url: request.url } : {}),
          ...(request.eventTypes !== undefined ? { eventTypes: request.eventTypes } : {}),
          ...(request.enabled !== undefined ? { enabled: request.enabled } : {}),
          ...(request.description !== undefined ? { description: request.description } : {}),
          ...(request.workspaceFilter !== undefined
            ? { workspaceFilter: request.workspaceFilter }
            : {}),
          ...(allowedWorkspaceIds !== undefined ? { allowedWorkspaceIds } : {}),
        }),
      ),
    );
    if (!row) throw new HTTPException(404, { message: "Webhook not found" });
    return c.json(webhookProjection(row));
  });
  app.delete(`${base}/webhooks/:webhookId`, async (c) => {
    const { target, webhook } = await changeScope(c);
    const id = webhookId(c);
    if (!(await webhook(id, (db) => deleteOrganizationWebhook(db, { ...target, webhookId: id })))) {
      throw new HTTPException(404, { message: "Webhook not found" });
    }
    return c.body(null, 204);
  });
  app.post(`${base}/webhooks/:webhookId/rotate-secret`, async (c) => {
    const { target, webhook } = await changeScope(c);
    const secret = newIntegrationSecret("whsec");
    const id = webhookId(c);
    const row = await webhook(id, (db) =>
      rotateOrganizationWebhookSecret(db, {
        ...target,
        webhookId: id,
        secretEncrypted: encrypted(secret),
      }),
    );
    if (!row) throw new HTTPException(404, { message: "Webhook not found" });
    return c.json(
      RotateOrganizationWebhookSecretResponse.parse({
        webhook: webhookProjection(row),
        secret,
      }),
    );
  });
  app.get(`${base}/webhooks/:webhookId/deliveries`, async (c) => {
    const target = { ...(await scope(c)), webhookId: webhookId(c) };
    if (!(await getOrganizationWebhook(deps.db, target)))
      throw new HTTPException(404, { message: "Webhook not found" });
    const limit = z.coerce.number().int().min(1).max(200).catch(50).parse(c.req.query("limit"));
    const rows = await listOrganizationWebhookDeliveries(deps.db, { ...target, limit });
    return c.json(
      ListOrganizationWebhookDeliveriesResponse.parse({ deliveries: rows.map(deliveryProjection) }),
    );
  });
  app.post(`${base}/webhooks/:webhookId/deliveries/:deliveryId/redeliver`, async (c) => {
    const { target, webhook } = await changeScope(c);
    const deliveryId = z.string().uuid().safeParse(c.req.param("deliveryId"));
    if (!deliveryId.success) throw new HTTPException(404, { message: "Delivery not found" });
    const id = webhookId(c);
    const row = await webhook(id, (db) =>
      redeliverOrganizationWebhookDelivery(db, {
        ...target,
        webhookId: id,
        deliveryId: deliveryId.data,
      }),
    );
    if (!row)
      throw new HTTPException(409, {
        message: "Only a delivered or failed delivery can be redelivered",
      });
    return c.json(deliveryProjection(row));
  });
}
