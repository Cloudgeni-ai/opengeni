import {
  connectedModelPriceBasisModelIds,
  deploymentModelListPriceKnown,
  deploymentModelListPricesKnown,
  deploymentModelListPriceTargets,
  type DeploymentModelListPriceTarget,
} from "@opengeni/config";
import {
  OrganizationDeploymentModel,
  OrganizationDeploymentModelsResponse,
  SetOrganizationDeploymentModelListPriceRequest,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  listOrganizationDeploymentModelListPrices,
  OrganizationModelProviderConflictError,
  setOrganizationDeploymentModelListPrice,
  type OrganizationDeploymentModelListPrice,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireOrganizationCodexHuman } from "./codex/authority";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { parseRequestBody } from "../http/request-body";
import { acceptedListPrice, listPriceSettings } from "./organization-model-providers";

// What the organization's usage of a model the deployment itself configures
// costs, when the deployment gives it no price. A self-hosted deployment that
// names its Azure OpenAI deployments in OPENGENI_OPENAI_ALLOWED_MODELS has
// model ids no catalogue rate matches; an organization owner or admin prices
// them here exactly as they price the organization's own models: a base
// model's list rate (an Azure deployment's base model, at its deployment
// type) or their own rate. The deployment's own price (an operator
// OPENGENI_MODEL_PRICING_JSON entry, a registry or catalogue rate) always
// comes first, and the price never becomes a charge.
//
// A deployment that bills Opengeni credits (Stripe billing, the managed
// service) prices the models it runs itself, so it offers none of this: its
// unpriced models are its own business, not an organization's.

const OrganizationId = z.string().uuid();

function parseOrganizationId(value: string): string {
  const parsed = OrganizationId.safeParse(value);
  if (!parsed.success) throw new HTTPException(404, { message: "organization not found" });
  return parsed.data;
}

function requireDeploymentModelPricing(deps: ApiRouteDeps): void {
  if (deps.settings.billingMode === "stripe")
    throw new HTTPException(404, { message: "deployment model prices are not available" });
}

function modelJson(
  target: DeploymentModelListPriceTarget,
  stored: Pick<OrganizationDeploymentModelListPrice, "price" | "version"> | undefined,
  listPriceKnown: boolean,
): OrganizationDeploymentModel {
  return OrganizationDeploymentModel.parse({
    id: target.id,
    label: target.label,
    upstreamModelId: target.upstreamModelId,
    azureOpenAI: target.azureOpenAI,
    deploymentPriced: target.deploymentPriced,
    listPrice: stored?.price ?? null,
    // A model the deployment charges for (a served price, even with no list
    // rate) gets a usage estimate from that price.
    listPriceKnown: target.deploymentPriced || listPriceKnown,
    version: stored?.version ?? 0,
  });
}

export function registerOrganizationDeploymentModelPriceRoutes(
  app: Hono,
  deps: ApiRouteDeps,
): void {
  app.get("/v1/organizations/:organizationId/deployment-models", async (c) => {
    c.header("cache-control", "private, no-store");
    const organizationId = parseOrganizationId(c.req.param("organizationId"));
    requireDeploymentModelPricing(deps);
    const human = await requireOrganizationCodexHuman(c, deps, organizationId);
    const settings = await listPriceSettings(deps);
    const stored = new Map(
      (
        await listOrganizationDeploymentModelListPrices(deps.db, {
          organizationId,
          actorSubjectId: human.subjectId,
        })
      ).map((row) => [row.modelId, row] as const),
    );
    // One pass over the catalog for every stored price, not one per row.
    const known = deploymentModelListPricesKnown(
      settings,
      Object.fromEntries(
        [...stored].flatMap(([modelId, row]) => (row.price ? [[modelId, row.price] as const] : [])),
      ),
    );
    return c.json(
      OrganizationDeploymentModelsResponse.parse({
        models: deploymentModelListPriceTargets(settings).map((target) =>
          modelJson(target, stored.get(target.id), known.has(target.id)),
        ),
        priceBasisModelIds: connectedModelPriceBasisModelIds(settings),
      }),
    );
  });

  // Set or clear (null) a deployment model's price. The model id is one
  // path segment; ids with a `/` are sent percent-encoded.
  app.put("/v1/organizations/:organizationId/deployment-models/:modelId/list-price", async (c) => {
    c.header("cache-control", "private, no-store");
    requireSameOriginBrowserMutation(c, deps);
    const organizationId = parseOrganizationId(c.req.param("organizationId"));
    requireDeploymentModelPricing(deps);
    const human = await requireOrganizationCodexHuman(c, deps, organizationId);
    const payload = parseRequestBody(
      SetOrganizationDeploymentModelListPriceRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "Choose a base model or enter a price" },
    );
    const settings = await listPriceSettings(deps);
    const modelId = c.req.param("modelId");
    const target = deploymentModelListPriceTargets(settings).find((model) => model.id === modelId);
    if (!target) throw new HTTPException(404, { message: "deployment model not found" });
    // The deployment's own price always wins, so a new organization price
    // would never be used; clearing an old one is still allowed.
    if (target.deploymentPriced && payload.listPrice !== null)
      throw new HTTPException(409, {
        message: "This deployment already prices this model, so it can't be given another price.",
      });
    const price = acceptedListPrice(settings, payload.listPrice, { azure: target.azureOpenAI });
    // A base model's rate must reach this exact model (an Azure route at its
    // effective deployment type), or the saved price would leave it unpriced.
    if (price !== null && !deploymentModelListPriceKnown(settings, target.id, price))
      throw new HTTPException(422, {
        message: target.azureOpenAI
          ? "Azure's price for this base model on this deployment's type isn't known. Choose its deployment type or enter the price yourself."
          : "This base model's price can't be used for this model. Enter the price yourself.",
      });
    try {
      const saved = await setOrganizationDeploymentModelListPrice(deps.db, {
        organizationId,
        actorSubjectId: human.subjectId,
        modelId: target.id,
        expectedVersion: payload.expectedVersion,
        price,
      });
      return c.json(
        modelJson(target, saved, deploymentModelListPriceKnown(settings, target.id, saved.price)),
      );
    } catch (error) {
      if (error instanceof OrganizationModelProviderConflictError)
        throw new HTTPException(409, { message: "deployment model price version conflict" });
      throw error;
    }
  });
}
