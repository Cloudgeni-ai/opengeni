import {
  CreateOrganizationCompatibleEndpointModelRequest,
  CreateOrganizationCompatibleEndpointRequest,
  DeleteOrganizationProviderCustomModelRequest,
  OrganizationCompatibleEndpoint,
  OrganizationCompatibleEndpointModel,
  OrganizationCompatibleEndpointsResponse,
  ReplaceOrganizationCompatibleEndpointKeyRequest,
  RevokeOrganizationModelProviderConnectionRequest,
  SetOrganizationCompatibleEndpointModelReasoningRequest,
  SetOrganizationCustomModelListPriceRequest,
  COMPATIBLE_MODEL_NO_API_KEY,
  compatibleModelStoredApiKey,
  type CompatibleModelApi,
  type CompatibleModelReasoning,
} from "@opengeni/contracts";
import {
  connectedModelPriceBasisModelIds,
  environmentsEncryptionKeyBytes,
  organizationConnectedModelListPrice,
  type Settings,
} from "@opengeni/config";
import {
  assertCompatibleModelBaseUrlAllowed,
  discoverCompatibleModelReasoning,
  requireEnvironmentEncryption,
  verifyDirectModelAccess,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  createOrganizationCompatibleEndpoint,
  createOrganizationCompatibleEndpointModel,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  listOrganizationCompatibleEndpointModels,
  listOrganizationCompatibleEndpoints,
  loadOrganizationCompatibleEndpointCredentialForAdministrator,
  organizationModelProviderCredentialDigest,
  OrganizationModelProviderConflictError,
  OrganizationModelProviderLimitError,
  replaceOrganizationCompatibleEndpointKey,
  retireOrganizationCompatibleEndpointModel,
  revokeOrganizationCompatibleEndpoint,
  setOrganizationCompatibleEndpointModelListPrice,
  setOrganizationCompatibleEndpointModelReasoning,
  type OrganizationCompatibleEndpoint as StoredEndpoint,
  type OrganizationCompatibleEndpointModel as StoredModel,
} from "@opengeni/db";
import { pinnedFetch } from "@opengeni/network";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireOrganizationCodexHuman } from "./codex";
import { acceptedListPrice } from "./organization-model-providers";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { parseRequestBody } from "../http/request-body";

// An organization's own OpenAI-compatible endpoints, connected like its other
// model accounts (same administrators, same origin check, same workspace
// access policy through the model-connections access routes), except that an
// organization can connect several: each is addressed by its connection id.
// Every model and key is checked with a short request to the endpoint before
// it is saved; that request, like every later model call, is DNS-pinned and
// refuses redirects. Base URLs and their requests must be public HTTPS unless
// the operator allows private network targets (self-host). An endpoint can be
// connected without a key; its requests then carry no Authorization header.
// A model's reasoning levels are read from the endpoint's model listing
// unless the administrator sets them.

const BASE = "/v1/organizations/:organizationId/model-providers/openai_compatible/endpoints";

function uuidParam(c: Context, name: string, notFound: string): string {
  const parsed = z.string().uuid().safeParse(c.req.param(name));
  if (!parsed.success) throw new HTTPException(404, { message: notFound });
  return parsed.data;
}

async function jsonBody<T>(c: Context, schema: z.ZodType<T>, message: string): Promise<T> {
  return parseRequestBody(schema, await c.req.json().catch(() => null), { status: 422, message });
}

function modelJson(settings: Settings, model: StoredModel) {
  return OrganizationCompatibleEndpointModel.parse({
    id: model.id,
    upstreamModelId: model.upstreamModelId,
    label: model.label,
    reasoning: model.reasoning,
    ...organizationConnectedModelListPrice(settings, "openai_compatible", model),
    version: model.version,
    createdAt: model.createdAt.toISOString(),
    updatedAt: model.updatedAt.toISOString(),
  });
}

/** Whether a stored key (decrypted) is a real key rather than the no-key marker. */
function hasKey(apiKey: string): boolean {
  return apiKey !== COMPATIBLE_MODEL_NO_API_KEY;
}

/** Whether an endpoint's encrypted key is a real key; assumes one when it can't be read. */
function storedHasKey(settings: Settings, credentialEncrypted: string): boolean {
  const key = environmentsEncryptionKeyBytes(settings);
  if (!key || !credentialEncrypted) return Boolean(credentialEncrypted);
  try {
    return hasKey(decryptEnvironmentValue(key, credentialEncrypted));
  } catch {
    return true;
  }
}

function endpointJson(
  settings: Settings,
  endpoint: StoredEndpoint,
  models: readonly StoredModel[],
  keyed: boolean,
) {
  return OrganizationCompatibleEndpoint.parse({
    id: endpoint.id,
    status: endpoint.status,
    version: endpoint.version,
    baseUrl: endpoint.baseUrl,
    api: endpoint.api,
    label: endpoint.label,
    hasKey: keyed,
    models: models.map((model) => modelJson(settings, model)),
    createdAt: endpoint.createdAt.toISOString(),
    updatedAt: endpoint.updatedAt.toISOString(),
  });
}

function conflict(error: unknown, limitMessage: string): never {
  if (error instanceof OrganizationModelProviderConflictError)
    throw new HTTPException(409, {
      message: "This endpoint changed or was disconnected. Reload and try again.",
    });
  if (error instanceof OrganizationModelProviderLimitError)
    throw new HTTPException(409, { message: limitMessage });
  throw error;
}

export function registerOrganizationCompatibleModelEndpointRoutes(
  app: Hono,
  deps: ApiRouteDeps,
): void {
  /**
   * DNS-pinned like every call to the endpoint, refusing redirects; https
   * unless private network targets are allowed.
   */
  const endpointFetch =
    deps.directModelFetch ??
    (((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      pinnedFetch(input as string | URL | Request, init, deps.settings, {
        label: "Model endpoint",
        requireHttpsUnlessPrivateNetworkAllowed: true,
      })) as typeof fetch);

  /** Send one short test request to the endpoint. */
  async function verify(
    endpoint: { baseUrl: string; api: CompatibleModelApi },
    model: string,
    apiKey: string,
  ): Promise<void> {
    await verifyDirectModelAccess(
      { provider: "openai_compatible", baseUrl: endpoint.baseUrl, api: endpoint.api, model },
      apiKey,
      endpointFetch,
    );
  }

  /** The levels the administrator gave (null for none), or else those the endpoint lists. */
  async function reasoningFor(
    requested: CompatibleModelReasoning | null | undefined,
    endpoint: { baseUrl: string },
    model: string,
    apiKey: string,
  ): Promise<CompatibleModelReasoning | null> {
    if (requested !== undefined) return requested;
    return await discoverCompatibleModelReasoning(
      { baseUrl: endpoint.baseUrl, model },
      apiKey,
      endpointFetch,
    );
  }

  async function administrator(c: Context, mutate: boolean) {
    c.header("cache-control", "private, no-store");
    if (mutate) requireSameOriginBrowserMutation(c, deps);
    const organizationId = uuidParam(c, "organizationId", "organization not found");
    const human = await requireOrganizationCodexHuman(c, deps, organizationId);
    return { organizationId, actorSubjectId: human.subjectId };
  }

  async function activeEndpoint(
    actor: { organizationId: string; actorSubjectId: string },
    connectionId: string,
  ) {
    const active = await loadOrganizationCompatibleEndpointCredentialForAdministrator(
      deps.db,
      deps.settings,
      { ...actor, connectionId },
    );
    if (!active) throw new HTTPException(404, { message: "Endpoint not found" });
    return active;
  }

  app.get(BASE, async (c) => {
    const actor = await administrator(c, false);
    const endpoints = await listOrganizationCompatibleEndpoints(deps.db, actor);
    return c.json(
      OrganizationCompatibleEndpointsResponse.parse({
        endpoints: endpoints.map(({ endpoint, models, credentialEncrypted }) =>
          endpointJson(
            deps.settings,
            endpoint,
            models,
            storedHasKey(deps.settings, credentialEncrypted),
          ),
        ),
        priceBasisModelIds: connectedModelPriceBasisModelIds(deps.settings),
      }),
    );
  });

  app.post(BASE, async (c) => {
    const actor = await administrator(c, true);
    const payload = await jsonBody(
      c,
      CreateOrganizationCompatibleEndpointRequest,
      "Enter the endpoint’s base URL and a model ID",
    );
    assertCompatibleModelBaseUrlAllowed(payload.baseUrl, deps.settings);
    const key = requireEnvironmentEncryption(deps.settings);
    const apiKey = compatibleModelStoredApiKey(payload.apiKey);
    await verify(payload, payload.model, apiKey);
    const reasoning = await reasoningFor(payload.reasoning, payload, payload.model, apiKey);
    try {
      const { endpoint, model } = await createOrganizationCompatibleEndpoint(deps.db, {
        ...actor,
        credentialEncrypted: encryptEnvironmentValue(key, apiKey),
        credentialDigest: organizationModelProviderCredentialDigest(apiKey),
        baseUrl: payload.baseUrl,
        api: payload.api,
        label: payload.label ?? null,
        upstreamModelId: payload.model,
        reasoning,
        operationId: payload.operationId,
      });
      return c.json(endpointJson(deps.settings, endpoint, [model], hasKey(apiKey)), 201);
    } catch (error) {
      conflict(error, "This organization has connected the most endpoints it can.");
    }
  });

  app.put(`${BASE}/:connectionId/key`, async (c) => {
    const actor = await administrator(c, true);
    const connectionId = uuidParam(c, "connectionId", "Endpoint not found");
    const payload = await jsonBody(
      c,
      ReplaceOrganizationCompatibleEndpointKeyRequest,
      "Enter the endpoint’s new API key",
    );
    const key = requireEnvironmentEncryption(deps.settings);
    const { endpoint } = await activeEndpoint(actor, connectionId);
    // An empty key makes the endpoint keyless: its requests then carry no Authorization.
    const apiKey = compatibleModelStoredApiKey(payload.apiKey);
    // Check the new key with one of the endpoint's models.
    const [model] = await listOrganizationCompatibleEndpointModels(deps.db, {
      ...actor,
      connectionId,
    });
    if (model) await verify(endpoint, model.upstreamModelId, apiKey);
    try {
      const updated = await replaceOrganizationCompatibleEndpointKey(deps.db, {
        ...actor,
        connectionId,
        credentialEncrypted: encryptEnvironmentValue(key, apiKey),
        credentialDigest: organizationModelProviderCredentialDigest(apiKey),
        operationId: payload.operationId,
        expectedVersion: payload.expectedVersion,
      });
      const models = await listOrganizationCompatibleEndpointModels(deps.db, {
        ...actor,
        connectionId,
      });
      return c.json(endpointJson(deps.settings, updated, models, hasKey(apiKey)));
    } catch (error) {
      conflict(error, "This endpoint can’t take another change right now.");
    }
  });

  app.delete(`${BASE}/:connectionId`, async (c) => {
    const actor = await administrator(c, true);
    const connectionId = uuidParam(c, "connectionId", "Endpoint not found");
    const payload = await jsonBody(
      c,
      RevokeOrganizationModelProviderConnectionRequest,
      "invalid endpoint disconnect",
    );
    try {
      const revoked = await revokeOrganizationCompatibleEndpoint(deps.db, {
        ...actor,
        connectionId,
        ...payload,
      });
      return c.json(endpointJson(deps.settings, revoked, [], false));
    } catch (error) {
      conflict(error, "This endpoint can’t take another change right now.");
    }
  });

  app.post(`${BASE}/:connectionId/models`, async (c) => {
    const actor = await administrator(c, true);
    const connectionId = uuidParam(c, "connectionId", "Endpoint not found");
    const payload = await jsonBody(
      c,
      CreateOrganizationCompatibleEndpointModelRequest,
      "Enter a model ID exactly as your provider lists it",
    );
    const { endpoint, apiKey } = await activeEndpoint(actor, connectionId);
    await verify(endpoint, payload.upstreamModelId, apiKey);
    const reasoning = await reasoningFor(
      payload.reasoning,
      endpoint,
      payload.upstreamModelId,
      apiKey,
    );
    try {
      const model = await createOrganizationCompatibleEndpointModel(deps.db, {
        ...actor,
        connectionId,
        upstreamModelId: payload.upstreamModelId,
        reasoning,
        operationId: payload.operationId,
      });
      return c.json(modelJson(deps.settings, model), 201);
    } catch (error) {
      conflict(error, "This endpoint has the most models it can have.");
    }
  });

  // Set a model's reasoning levels, or read them again from the endpoint.
  app.put(`${BASE}/:connectionId/models/:customModelId/reasoning`, async (c) => {
    const actor = await administrator(c, true);
    const connectionId = uuidParam(c, "connectionId", "Endpoint not found");
    const customModelId = uuidParam(c, "customModelId", "Model not found");
    const payload = await jsonBody(
      c,
      SetOrganizationCompatibleEndpointModelReasoningRequest,
      "Choose the reasoning levels this model accepts and its default",
    );
    let reasoning = payload.reasoning;
    if (reasoning === undefined) {
      const { endpoint, apiKey } = await activeEndpoint(actor, connectionId);
      const model = (
        await listOrganizationCompatibleEndpointModels(deps.db, { ...actor, connectionId })
      ).find((candidate) => candidate.id === customModelId);
      if (!model) throw new HTTPException(404, { message: "Model not found" });
      reasoning = await reasoningFor(undefined, endpoint, model.upstreamModelId, apiKey);
      if (!reasoning)
        throw new HTTPException(422, {
          message:
            "Your endpoint doesn’t list reasoning levels for this model. Choose them yourself.",
        });
    }
    try {
      const model = await setOrganizationCompatibleEndpointModelReasoning(deps.db, {
        ...actor,
        connectionId,
        customModelId,
        expectedVersion: payload.expectedVersion,
        reasoning,
      });
      return c.json(modelJson(deps.settings, model));
    } catch (error) {
      conflict(error, "This endpoint can’t take another change right now.");
    }
  });

  // Set what a model's usage costs: a catalogue model's list rate, the
  // administrator's own rate, or null for unknown.
  app.put(`${BASE}/:connectionId/models/:customModelId/list-price`, async (c) => {
    const actor = await administrator(c, true);
    const connectionId = uuidParam(c, "connectionId", "Endpoint not found");
    const customModelId = uuidParam(c, "customModelId", "Model not found");
    const payload = await jsonBody(
      c,
      SetOrganizationCustomModelListPriceRequest,
      "Choose a model to price it like, or enter a price",
    );
    const price = acceptedListPrice(deps.settings, payload.listPrice);
    try {
      const model = await setOrganizationCompatibleEndpointModelListPrice(deps.db, {
        ...actor,
        connectionId,
        customModelId,
        expectedVersion: payload.expectedVersion,
        price,
      });
      return c.json(modelJson(deps.settings, model));
    } catch (error) {
      conflict(error, "This endpoint can’t take another change right now.");
    }
  });

  app.delete(`${BASE}/:connectionId/models/:customModelId`, async (c) => {
    const actor = await administrator(c, true);
    const connectionId = uuidParam(c, "connectionId", "Endpoint not found");
    const customModelId = uuidParam(c, "customModelId", "Model not found");
    const payload = await jsonBody(
      c,
      DeleteOrganizationProviderCustomModelRequest,
      "invalid endpoint model removal",
    );
    try {
      const model = await retireOrganizationCompatibleEndpointModel(deps.db, {
        ...actor,
        connectionId,
        customModelId,
        ...payload,
      });
      return c.json(modelJson(deps.settings, model));
    } catch (error) {
      conflict(error, "This endpoint can’t take another change right now.");
    }
  });
}
