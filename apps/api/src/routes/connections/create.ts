import { connectedModelPriceBasisFromReportedModel } from "@opengeni/config";
import {
  COMPATIBLE_MODEL_NO_API_KEY,
  ConnectionResponse,
  CreateConnectionRequest,
  DirectModelProviderMetadata,
  directModelBaseUrl,
} from "@opengeni/contracts";
import { normalizeConnectionLabel } from "@opengeni/contracts/connection-account-label";
import {
  type ApiRouteDeps,
  MissingPermissionRefusal,
  assertCompatibleModelBaseUrlAllowed,
  assertCompatibleModelCredentialAllowed,
  discoverCompatibleModelReasoning,
  externalContinuationCommitAuthorizer,
  requireAccessGrantAuthorization,
  requireEnvironmentEncryption,
  verifyDirectModelAccess,
} from "@opengeni/core";
import {
  ConnectionCreateIdempotencyError,
  type Database,
  createConnectionIdempotently,
  ownConnectionOAuthClient,
  setWorkspaceModelKeyListPriceInScope,
  storedOAuthClientValues,
  upsertWorkspaceProviderApiKeyConnection,
  withWorkspaceSubjectRls,
  workspaceProviderApiKeyConnectionSpec,
} from "@opengeni/db";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { modelEndpointFetch } from "@opengeni/network";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { offerClaudeDefaultModels } from "../../claude-default-models";
import {
  assertClaudeWorkspaceCredential,
  prepareClaudeWorkspaceCredential,
} from "../../claude-workspace-connection";
import { assertPersonalConnectionOwnerPrincipal } from "../../connection-ownership";
import { parseRequestJson } from "../../http/request-body";
import { canonicalProviderDomain } from "../../integrations/provider-domain";
import { storedConnectionIntegrationKey } from "../../integrations/stored-connection-integration-key";
import {
  assertBrokeredApiKeyCredential,
  assertNotDirectAtlassianOAuth,
  assertNotDirectGoogleDriveOAuth,
  assertNotDirectPersonalGitHubOAuth,
  assertNotDirectPersonalSlackOAuth,
  assertNotReservedApiIntegrationOAuthMetadata,
  assertNotReservedFikenMetadata,
  assertNotReservedOnePasswordMetadata,
  assertNotReservedPersonalGitHubMetadata,
  assertNotReservedSlackBotMetadata,
  assertOpperCredential,
  connectionWriteReach,
  encryptCredentialBundle,
  requireWorkspaceIntegrationAdministration,
  workspaceProviderApiKeyConnectionKind,
  workspaceProviderCredentialMetadata,
  workspaceProviderCredentialRequestDigest,
  writableSubjectId,
} from "./rules";

export function registerCreateConnectionRoute(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.post("/v1/workspaces/:workspaceId/connections", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const grant = access.grant;
    const reach = connectionWriteReach(grant);
    const beforeCommit = externalContinuationCommitAuthorizer(access);
    const payload = await parseRequestJson(c, CreateConnectionRequest);
    // The personal permission saves only one's own sign-in (OAuth), never a
    // key, a shared connection or a model provider.
    if (
      reach === "own" &&
      (payload.kind !== "oauth2" || createConnectionSubjectId(payload, grant.subjectId) === null)
    )
      throw new MissingPermissionRefusal("connections:write");
    // The catalogue model a new OpenAI or Azure OpenAI key's model is priced like.
    let detectedListPrice: { basis: "model"; modelId: string } | undefined;
    if (
      payload.metadata?.directModelProvider !== undefined ||
      String(payload.metadata?.credentialRole ?? "").startsWith("direct_")
    ) {
      const config = DirectModelProviderMetadata.safeParse(payload.metadata?.directModelProvider);
      const domain = config.success ? new URL(directModelBaseUrl(config.data)).hostname : null;
      // The no-key marker is reserved: a person can't enter it as an endpoint's key.
      if (
        config.success &&
        config.data.provider === "openai_compatible" &&
        typeof payload.credential.apiKey === "string" &&
        payload.credential.apiKey.trim() === COMPATIBLE_MODEL_NO_API_KEY
      )
        throw new HTTPException(422, { message: "Enter the key your endpoint gave you" });
      // An OpenAI-compatible endpoint can need no key (a local model server):
      // it then stores the no-key marker and its requests carry no Authorization.
      if (
        config.success &&
        config.data.provider === "openai_compatible" &&
        (payload.credential.apiKey === undefined ||
          (typeof payload.credential.apiKey === "string" && !payload.credential.apiKey.trim()))
      )
        payload.credential = { ...payload.credential, apiKey: COMPATIBLE_MODEL_NO_API_KEY };
      if (
        !config.success ||
        payload.subjectId !== null ||
        payload.kind !== "api_key" ||
        canonicalProviderDomain(payload.providerDomain) !== domain ||
        payload.metadata?.credentialRole !== `direct_${config.data.provider}` ||
        typeof payload.credential.apiKey !== "string" ||
        !payload.credential.apiKey.trim() ||
        !payload.operationId ||
        payload.expiresAt
      ) {
        throw new HTTPException(422, {
          message:
            "Invalid model connection: provide a model, the provider’s endpoint (an official OpenAI or Azure OpenAI endpoint, or the base URL of an OpenAI-compatible API) and its key (optional for an OpenAI-compatible API)",
        });
      }
      // A direct model key is always workspace-owned: refuse before calling the provider.
      requireWorkspaceIntegrationAdministration(grant);
      if (config.data.provider === "openai_compatible") {
        assertCompatibleModelBaseUrlAllowed(directModelBaseUrl(config.data), settings);
        // Vertex AI signs in as a Google service account; nothing else does.
        assertCompatibleModelCredentialAllowed(
          directModelBaseUrl(config.data),
          payload.credential.apiKey as string,
        );
      }
      payload.metadata = { ...payload.metadata, directModelProvider: config.data };
      if (payload.verifyModelAccess) {
        const modelFetch =
          deps.directModelFetch ??
          (config.data.provider === "openai_compatible" ? modelEndpointFetch(settings) : undefined);
        const { reportedModel } = await verifyDirectModelAccess(
          config.data,
          payload.credential.apiKey as string,
          modelFetch,
        );
        // OpenAI and Azure OpenAI answer with the model they served (for
        // Azure, the deployment's base model), which prices the key's usage.
        // An OpenAI-compatible endpoint's own answer is not trusted for that.
        if (config.data.provider !== "openai_compatible") {
          const modelId = connectedModelPriceBasisFromReportedModel(settings, reportedModel);
          if (modelId) detectedListPrice = { basis: "model", modelId };
        }
        // An OpenAI-compatible model's reasoning levels, when the request
        // doesn't set them, come from the endpoint's own model listing.
        if (config.data.provider === "openai_compatible" && config.data.reasoning === undefined) {
          const reasoning = await discoverCompatibleModelReasoning(
            {
              baseUrl: directModelBaseUrl(config.data),
              model: config.data.model,
              authHeader: config.data.authHeader,
              apiVersion: config.data.apiVersion,
            },
            payload.credential.apiKey as string,
            modelFetch,
          );
          if (reasoning)
            payload.metadata = {
              ...payload.metadata,
              directModelProvider: { ...config.data, reasoning },
            };
        }
      }
    } else if (payload.verifyModelAccess) {
      throw new HTTPException(422, {
        message: "Model checks require a model provider connection",
      });
    }
    const directModelKey = payload.metadata?.directModelProvider !== undefined;
    const label = normalizeConnectionLabel(payload.label);
    // All writes in this closure must use the caller-owned scoped transaction.
    // eslint-disable-next-line no-shadow
    const persist = async (db: Database) => {
      assertNotReservedSlackBotMetadata(payload.metadata);
      assertNotReservedFikenMetadata(payload.metadata);
      assertNotReservedOnePasswordMetadata(payload.metadata);
      assertNotReservedApiIntegrationOAuthMetadata(payload.metadata);
      assertNotReservedPersonalGitHubMetadata(payload.metadata);
      const key = requireEnvironmentEncryption(settings);
      const subjectId = createConnectionSubjectId(payload, grant.subjectId);
      if (subjectId !== null) {
        assertPersonalConnectionOwnerPrincipal(access);
      }
      const providerDomain = canonicalProviderDomain(payload.providerDomain);
      payload.credential = prepareClaudeWorkspaceCredential(
        settings,
        workspaceId,
        payload.metadata,
        payload.credential,
      );
      assertClaudeWorkspaceCredential(settings, {
        subjectId,
        providerDomain,
        kind: payload.kind,
        metadata: payload.metadata,
        credential: payload.credential,
      });
      assertNotDirectPersonalSlackOAuth(providerDomain, payload.kind);
      assertNotDirectGoogleDriveOAuth(providerDomain, payload.kind, payload.metadata);
      assertNotDirectAtlassianOAuth(providerDomain, payload.kind, payload.metadata);
      assertNotDirectPersonalGitHubOAuth(providerDomain, payload.kind, payload.metadata);
      const credentialEncrypted = encryptCredentialBundle(key, payload.credential);
      const workspaceProviderKind = workspaceProviderApiKeyConnectionKind({
        subjectId,
        providerDomain,
        kind: payload.kind,
        metadata: payload.metadata,
      });
      // Validated model keys store `{ apiKey }` for model execution. Generic
      // integration credentials still require an explicit broker destination.
      if (!workspaceProviderKind && !directModelKey)
        assertBrokeredApiKeyCredential(payload.kind, payload.credential);
      let priced: Awaited<ReturnType<typeof setWorkspaceModelKeyListPriceInScope>> = null;
      // Workspace model-provider keys decide what every session runs on: a
      // settings action, unlike a member's own or shared integration credential.
      if (subjectId === null && (workspaceProviderKind || directModelKey))
        requireWorkspaceIntegrationAdministration(grant);
      if (workspaceProviderKind === "opper") assertOpperCredential(payload.credential);
      const connection = workspaceProviderKind
        ? await (async () => {
            const provider = workspaceProviderApiKeyConnectionSpec(workspaceProviderKind);
            if (!payload.operationId) {
              throw new HTTPException(400, {
                message: `connecting ${provider.label} requires an operationId`,
              });
            }
            const expiresAt = payload.expiresAt ? new Date(payload.expiresAt) : null;
            const metadata = workspaceProviderCredentialMetadata(
              workspaceProviderKind,
              payload.metadata,
            );
            const input = {
              accountId: grant.accountId,
              workspaceId,
              operationId: payload.operationId,
              requestDigest: workspaceProviderCredentialRequestDigest(key, {
                action: "create",
                providerDomain,
                kind: payload.kind,
                subjectId,
                credential: payload.credential,
                grantedScopes: payload.grantedScopes,
                expiresAt: expiresAt?.toISOString() ?? null,
                metadata,
              }),
              credentialEncrypted,
              grantedScopes: payload.grantedScopes,
              expiresAt,
              metadata,
              updatedBySubjectId: grant.subjectId,
            };
            const created = await upsertWorkspaceProviderApiKeyConnection(
              db,
              workspaceProviderKind,
              input,
            );
            if (!created || created.status === "revoked") {
              throw new HTTPException(409, {
                message: `${provider.label} is already connected; reload before replacing its key`,
              });
            }
            if (workspaceProviderKind === "anthropic")
              await offerClaudeDefaultModels(deps, {
                accountId: grant.accountId,
                workspaceId,
                actorSubjectId: grant.subjectId,
                providerKind: "anthropic",
              });
            return created;
          })()
        : await createConnectionIdempotently(db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId,
            providerDomain,
            kind: payload.kind,
            credentialEncrypted,
            grantedScopes: payload.grantedScopes,
            expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null,
            metadata: payload.metadata,
            ...(label ? { label } : {}),
            // A credential saved here is the connection's own client: it never
            // refreshes with a configured client (connection-oauth-client.ts).
            ...(payload.kind === "oauth2"
              ? {
                  oauthClient: ownConnectionOAuthClient(
                    storedOAuthClientValues(payload.credential, payload.metadata ?? {}),
                  ),
                }
              : {}),
            createdBySubjectId: grant.subjectId,
            ...(directModelKey && detectedListPrice
              ? {
                  onCreated: async (tx: Database, created: { id: string }) => {
                    priced = await setWorkspaceModelKeyListPriceInScope(tx, {
                      accountId: grant.accountId,
                      workspaceId,
                      connectionId: created.id,
                      actorSubjectId: grant.subjectId,
                      price: detectedListPrice!,
                    });
                  },
                }
              : {}),
            ...(payload.operationId
              ? {
                  operation: {
                    id: payload.operationId,
                    requestDigest: workspaceProviderCredentialRequestDigest(key, {
                      action: "create",
                      providerDomain,
                      kind: payload.kind,
                      subjectId,
                      credential: payload.credential,
                      grantedScopes: payload.grantedScopes,
                      expiresAt: payload.expiresAt
                        ? new Date(payload.expiresAt).toISOString()
                        : null,
                      metadata: payload.metadata,
                      ...(label ? { label } : {}),
                    }),
                  },
                }
              : {}),
          }).catch((error: unknown) => {
            if (error instanceof ConnectionCreateIdempotencyError) {
              throw new HTTPException(409, { message: error.message });
            }
            throw error;
          });
      return c.json(ConnectionResponse.parse({ connection: priced ?? connection }), 201);
    };
    const commit = (database: Database) =>
      beforeCommit
        ? withWorkspaceSubjectRls(database, workspaceId, grant.subjectId, async (tx) => {
            await beforeCommit(tx);
            return persist(tx);
          })
        : persist(database);
    // Only the canonical workspace model-key lane is outside integration policy.
    // Other credentials count as the integration their own data names (an MCP
    // server's OAuth credential), else as unclassified, which a restricted
    // policy refuses.
    const modelKey = workspaceProviderApiKeyConnectionKind({
      subjectId: createConnectionSubjectId(payload, grant.subjectId),
      providerDomain: canonicalProviderDomain(payload.providerDomain),
      kind: payload.kind,
      metadata: payload.metadata,
    });
    return modelKey || directModelKey
      ? commit(db)
      : withOrganizationIntegrationAcquisition(
          db,
          { accountId: grant.accountId, workspaceId },
          [storedConnectionIntegrationKey({ kind: payload.kind, metadata: payload.metadata })],
          commit,
        );
  });
}

function createConnectionSubjectId(
  payload: Pick<CreateConnectionRequest, "ownership" | "subjectId">,
  grantSubjectId: string,
): string | null {
  if (payload.ownership === undefined) {
    return writableSubjectId(payload.subjectId, grantSubjectId);
  }
  const subjectId = payload.ownership === "personal" ? grantSubjectId : null;
  if (payload.subjectId !== undefined && payload.subjectId !== subjectId) {
    throw new HTTPException(422, {
      message: "ownership and subjectId describe different connection owners",
    });
  }
  return subjectId;
}
