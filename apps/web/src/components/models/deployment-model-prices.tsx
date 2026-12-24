import type { ChatClient, OrganizationDeploymentModel } from "@opengeni/sdk";
import { OpenGeniApiError, type OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { toast } from "sonner";

import { listPriceSummary, ModelListPriceDialog } from "@/components/models/model-list-price";
import { providerRefusalText } from "@/components/organization-model-provider-connection";
import { ProviderTile } from "@opengeni/react/app/components/models/provider-mark";
import {
  invalidateModelSettingsQueries,
  MODEL_SETTINGS_STALE_TIME_MS,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { ListRow, RowList } from "@opengeni/react/ui/list-row";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Section } from "@opengeni/react/ui/section";

/* ----------------------------------------------------------------------------
   Organization settings > Models: the models this deployment runs itself
   (OPENGENI_OPENAI_ALLOWED_MODELS or its model registry) that it gives no
   price, such as Azure OpenAI deployments named by their deployment names.
   Their usage is unpriced until an owner or admin prices them here, the same
   way as the organization's own models: a base model's list rate or their
   own rate. The deployment's own price always comes first, so a model it
   prices is listed only to remove an organization price it no longer uses.
   -------------------------------------------------------------------------- */

/**
 * Whether the deployment offers this at all. One that bills Opengeni credits
 * (Stripe billing, the managed service) prices the models it runs itself,
 * and the API refuses these routes there.
 */
export function offersDeploymentModelPrices(config: { billingMode?: string | undefined }): boolean {
  return config.billingMode !== "stripe";
}

function cacheKey(organizationId: string) {
  return ["model-settings", "organization-deployment-models", organizationId] as const;
}

/** The models worth a row: unpriced by the deployment, or carrying an organization price. */
export function deploymentModelsToPrice(
  models: readonly OrganizationDeploymentModel[],
): OrganizationDeploymentModel[] {
  return models.filter((model) => !model.deploymentPriced || model.listPrice !== null);
}

function summary(model: OrganizationDeploymentModel): string | null {
  if (model.deploymentPriced)
    return "This deployment prices this model itself, so the price set here isn’t used";
  return listPriceSummary(model);
}

export function OrganizationDeploymentModelPrices({
  client,
  organizationId,
}: {
  client: ChatClient<OpenGeniBrowserClient>;
  organizationId: string;
}) {
  const query = useSharedQuery(
    client,
    cacheKey(organizationId),
    () => client.listOrganizationDeploymentModels(organizationId),
    { staleTimeMs: MODEL_SETTINGS_STALE_TIME_MS },
  );
  const models = deploymentModelsToPrice(query.data?.models ?? []);
  // Most deployments price every model they run: show nothing until a read
  // finds one to price, so the page doesn't flash an empty section.
  if (!query.error && models.length === 0) return null;
  return (
    <Section
      title="This deployment’s models"
      description="Models this deployment runs that report no cost. Give each a price so usage estimates, Insights and spend limits can count its usage. Nothing is charged."
    >
      {query.error ? (
        <ErrorMessage
          variant="inline"
          title="Couldn’t load this deployment’s models."
          action={<RowButton onClick={() => void query.refresh()}>Try again</RowButton>}
        >
          {query.error.message}
        </ErrorMessage>
      ) : (
        <RowList label="This deployment’s models" flush>
          {models.map((model) => {
            const price = summary(model);
            const priced = { ...model, upstreamModelId: model.id };
            return (
              <ListRow
                key={model.id}
                leading={
                  <ProviderTile
                    provider={model.azureOpenAI ? "azure_openai" : "openai"}
                    size="lg"
                  />
                }
                title={model.label}
                meta={[
                  model.azureOpenAI ? "Azure OpenAI" : "This deployment",
                  ...(model.upstreamModelId !== model.label ? [model.upstreamModelId] : []),
                ]}
                {...(price ? { description: price } : {})}
                control={
                  <ModelListPriceDialog
                    key={`price:${model.id}:${model.version}`}
                    model={priced}
                    providerName={model.azureOpenAI ? "Azure OpenAI" : "This model’s provider"}
                    basisHint={
                      model.azureOpenAI
                        ? "Choose the deployment’s base model."
                        : "Choose the model it serves, if it’s one of these."
                    }
                    azureDeployment={model.azureOpenAI}
                    configuredAzureDeployment
                    scope={client}
                    cacheKey={cacheKey(organizationId)}
                    loadPriceBasisModelIds={async () =>
                      (await client.listOrganizationDeploymentModels(organizationId))
                        .priceBasisModelIds
                    }
                    onSave={async (listPrice) => {
                      const save = () =>
                        client.setOrganizationDeploymentModelListPrice(organizationId, model.id, {
                          expectedVersion: model.version,
                          listPrice,
                        });
                      try {
                        try {
                          await save();
                        } catch (error) {
                          // Repeating the same change with the same version is safe.
                          if (!(error instanceof OpenGeniApiError) || !error.outcomeUnknown)
                            throw error;
                          await save();
                        }
                      } catch (error) {
                        if (error instanceof OpenGeniApiError && error.status === 409) {
                          // The row's version is stale: refresh it rather than
                          // resubmit, and never retry this edit on the new version.
                          await invalidateModelSettingsQueries(client);
                          const refusal = providerRefusalText(error);
                          const text = /version conflict/i.test(refusal)
                            ? `Someone changed the price for ${model.id} since you opened it. The list now shows the current price: open it again and review it before saving.`
                            : refusal;
                          toast.error(text);
                          throw new Error(text, { cause: error });
                        }
                        throw new Error(providerRefusalText(error), { cause: error });
                      }
                      await invalidateModelSettingsQueries(client);
                      toast.success(
                        listPrice
                          ? `Price saved for ${model.id}`
                          : `Price removed from ${model.id}`,
                      );
                      return true;
                    }}
                  />
                }
              />
            );
          })}
        </RowList>
      )}
    </Section>
  );
}
