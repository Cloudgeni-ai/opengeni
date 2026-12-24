import type { ConnectedModelAzureDeployment } from "@opengeni/contracts";
import type { ModelPricing } from "./pricing-schemas";

/**
 * A connected model's stored reference price (see the registry model's
 * `listPricing`): an explicit rate, or the catalogue model it is priced
 * from, such as an Azure deployment's base model.
 */
export type ConnectedModelListPrice = {
  listPricingModelId?: string | null | undefined;
  listPricing?: ModelPricing | null | undefined;
  /** Azure OpenAI only, with `listPricingModelId`: how the deployment is deployed. */
  listPricingAzureDeployment?: ConnectedModelAzureDeployment | null | undefined;
};

export function connectedModelListPriceFields(model: ConnectedModelListPrice): {
  listPricingModelId?: string;
  listPricing?: ModelPricing;
  listPricingAzureDeployment?: ConnectedModelAzureDeployment;
} {
  if (model.listPricing) return { listPricing: model.listPricing };
  if (model.listPricingModelId)
    return {
      listPricingModelId: model.listPricingModelId,
      ...(model.listPricingAzureDeployment
        ? { listPricingAzureDeployment: model.listPricingAzureDeployment }
        : {}),
    };
  return {};
}

/** A workspace model key's stored price, in the shape its connection carries. */
export type WorkspaceModelKeyListPrice =
  | {
      basis: "model";
      modelId: string;
      azureDeployment?: ConnectedModelAzureDeployment | undefined;
    }
  | { basis: "custom"; pricing: ModelPricing };

export function workspaceModelKeyListPriceFields(
  price: WorkspaceModelKeyListPrice | null | undefined,
): ConnectedModelListPrice {
  if (price?.basis === "custom") return { listPricing: price.pricing };
  if (price?.basis === "model")
    return {
      listPricingModelId: price.modelId,
      listPricingAzureDeployment: price.azureDeployment ?? null,
    };
  return {};
}
