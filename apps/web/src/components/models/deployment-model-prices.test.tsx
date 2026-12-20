import "@/app-host";
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ChatClient, OrganizationDeploymentModel } from "@opengeni/sdk";
import { OpenGeniApiError, type OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { act, cloneElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { useConsoleSharedQueries } from "@opengeni/react/app/lib/shared-query";

// The dialog renders its real form frame inline: the Radix dialog around it is a portal.
const actualFormDialog = await import("@opengeni/react/ui/form-dialog");
mock.module("@opengeni/react/ui/form-dialog", () => ({
  ...actualFormDialog,
  FormDialog: ({
    open,
    onOpenChange,
    size: _size,
    trigger,
    ...frame
  }: Parameters<typeof actualFormDialog.FormDialog>[0]) => (
    <>
      {trigger
        ? cloneElement(trigger as ReactElement<{ onClick?: () => void }>, {
            onClick: () => onOpenChange?.(true),
          })
        : null}
      {open ? (
        <div role="dialog">
          <actualFormDialog.FormFrame
            variant="inline"
            {...frame}
            onCancel={() => onOpenChange?.(false)}
          />
        </div>
      ) : null}
    </>
  ),
}));
const { OrganizationDeploymentModelPrices, deploymentModelsToPrice, offersDeploymentModelPrices } =
  await import("./deployment-model-prices");

/* ----------------------------------------------------------------------------
   A self-hosted deployment's own models on the organization Models page: the
   ones it leaves unpriced get the same price dialog as connected models,
   including every rate the price accepts (cache write too).
   -------------------------------------------------------------------------- */

const unpriced: OrganizationDeploymentModel = {
  id: "reasoning-deployment",
  label: "reasoning-deployment",
  upstreamModelId: "reasoning-deployment",
  azureOpenAI: true,
  deploymentPriced: false,
  listPrice: null,
  listPriceKnown: false,
  version: 0,
};
const catalogued: OrganizationDeploymentModel = {
  ...unpriced,
  id: "gpt-6-astra",
  label: "GPT-6 Astra",
  upstreamModelId: "gpt-6-astra",
  deploymentPriced: true,
  listPriceKnown: true,
};

let saved: { modelId: string; request: unknown }[] = [];
let client: ChatClient<OpenGeniBrowserClient>;

/** Another administrator's save, landing on the server behind this page's back. */
let otherAdminSaves: (() => void) | null = null;

function freshClient(
  first: OrganizationDeploymentModel = unpriced,
): ChatClient<OpenGeniBrowserClient> {
  let models = [structuredClone(first), structuredClone(catalogued)];
  saved = [];
  otherAdminSaves = () => {
    models = models.map((model) =>
      model.id === first.id
        ? {
            ...model,
            version: model.version + 1,
            listPrice: { basis: "model", modelId: "gpt-6-sol" },
            listPriceKnown: true,
          }
        : model,
    );
  };
  return {
    listOrganizationDeploymentModels: async () => ({
      models,
      priceBasisModelIds: ["gpt-6-astra", "gpt-6-sol"],
    }),
    setOrganizationDeploymentModelListPrice: async (
      _organizationId: string,
      modelId: string,
      request: { expectedVersion: number; listPrice: OrganizationDeploymentModel["listPrice"] },
    ) => {
      saved.push({ modelId, request });
      const current = models.find((model) => model.id === modelId)!;
      if (request.expectedVersion !== current.version)
        throw new OpenGeniApiError(
          409,
          JSON.stringify({ error: { message: "deployment model price version conflict" } }),
        );
      models = models.map((model) =>
        model.id === modelId
          ? {
              ...model,
              version: model.version + 1,
              listPrice: request.listPrice,
              listPriceKnown: request.listPrice !== null,
            }
          : model,
      );
      return models.find((model) => model.id === modelId)!;
    },
  } as unknown as ChatClient<OpenGeniBrowserClient>;
}

function Harness() {
  useConsoleSharedQueries(client);
  return <OrganizationDeploymentModelPrices client={client} organizationId="organization-a" />;
}

let root: Root, container: HTMLDivElement;
beforeAll(() => {
  GlobalRegistrator.register();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  client = freshClient();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
afterAll(() => GlobalRegistrator.unregister());

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await act(async () => await Bun.sleep(10));
};

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

// React reads typing through its own change handler, which happy-dom's events don't reach.
const type = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value);
    const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[
      props!
    ]!.onChange?.({ target: input });
  });

test("only models the deployment leaves unpriced, or that carry a price, get a row", () => {
  expect(deploymentModelsToPrice([unpriced, catalogued]).map((model) => model.id)).toEqual([
    "reasoning-deployment",
  ]);
  const stale = {
    ...catalogued,
    listPrice: { basis: "model" as const, modelId: "gpt-6-sol" },
    version: 1,
  };
  expect(deploymentModelsToPrice([stale]).map((model) => model.id)).toEqual(["gpt-6-astra"]);
});

test("an unpriced deployment model is priced at the administrator's own rates, cache write included", async () => {
  await act(async () => root.render(<Harness />));
  await settle();
  expect(container.textContent).toContain("reasoning-deployment");
  expect(container.textContent).toContain("No price yet, so spend limits can’t count its usage");
  expect(container.textContent).not.toContain("GPT-6 Astra");

  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  await act(async () => button("Your own rate").click());
  const labels = [...document.querySelectorAll("[role=dialog] label")].map(
    (label) => label.textContent,
  );
  expect(labels.some((label) => label?.startsWith("Cache write, USD per 1M tokens"))).toBe(true);
  const inputs = [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input")];
  // Input, cached input, cache write, output.
  expect(inputs).toHaveLength(4);
  await type(inputs[0]!, "2.50");
  await type(inputs[1]!, "0.25");
  await type(inputs[2]!, "3.125");
  await type(inputs[3]!, "10");
  await act(async () => button("Save price").click());
  await settle();
  expect(saved).toEqual([
    {
      modelId: "reasoning-deployment",
      request: {
        expectedVersion: 0,
        listPrice: {
          basis: "custom",
          pricing: {
            inputMicrosPerMillionTokens: 2_500_000,
            outputMicrosPerMillionTokens: 10_000_000,
            cachedInputMicrosPerMillionTokens: 250_000,
            cacheWriteMicrosPerMillionTokens: 3_125_000,
          },
        },
      },
    },
  ]);
  expect(container.textContent).toContain("Priced at $2.5 input · $10 output per 1M tokens");

  // A saved cache-write rate comes back into its field, and a wrong value stops the save.
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  const reopened = [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input")];
  expect(reopened[2]!.value).toBe("3.125");
  await type(reopened[2]!, "abc");
  expect(button("Save price").disabled).toBe(true);
  await type(reopened[2]!, "");
  await act(async () => button("Save price").click());
  await settle();
  expect(saved.at(-1)).toEqual({
    modelId: "reasoning-deployment",
    request: {
      expectedVersion: 1,
      listPrice: {
        basis: "custom",
        pricing: {
          inputMicrosPerMillionTokens: 2_500_000,
          outputMicrosPerMillionTokens: 10_000_000,
          cachedInputMicrosPerMillionTokens: 250_000,
        },
      },
    },
  });
});

test("an Azure deployment model can be priced like its base model on a deployment type", async () => {
  await act(async () => root.render(<Harness />));
  await settle();
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Deployment type");
});

test("an Azure base-model price without a deployment type keeps the deployment's configured type", async () => {
  // Saved through the API without `azureDeployment`: priced at the type the
  // deployment's route declares, such as an EU Data Zone.
  client = freshClient({
    ...unpriced,
    listPrice: { basis: "model", modelId: "gpt-6-astra" },
    listPriceKnown: true,
    version: 1,
  });
  await act(async () => root.render(<Harness />));
  await settle();
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "Use the deployment’s configured type",
  );
  // Saving without a change leaves the type out, so the deployment's stays.
  await act(async () => button("Save price").click());
  await settle();
  expect(saved).toEqual([
    {
      modelId: "reasoning-deployment",
      request: {
        expectedVersion: 1,
        listPrice: { basis: "model", modelId: "gpt-6-astra" },
      },
    },
  ]);
});

test("a save conflict refreshes the row instead of resubmitting the stale version", async () => {
  client = freshClient({
    ...unpriced,
    listPrice: { basis: "model", modelId: "gpt-6-astra" },
    listPriceKnown: true,
    version: 1,
  });
  await act(async () => root.render(<Harness />));
  await settle();
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  // Another administrator saves first; this page still holds version 1.
  otherAdminSaves!();
  await act(async () => button("Save price").click());
  await settle();
  expect(
    saved.map((entry) => (entry.request as { expectedVersion: number }).expectedVersion),
  ).toEqual([1]);
  // The row now carries the server's version, so the next edit saves against it.
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  await act(async () => button("Save price").click());
  await settle();
  expect(
    saved.map((entry) => (entry.request as { expectedVersion: number }).expectedVersion),
  ).toEqual([1, 2]);
});

test("a new Azure base-model price starts at the deployment's configured type", async () => {
  await act(async () => root.render(<Harness />));
  await settle();
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  const dialog = document.querySelector("[role=dialog]")?.textContent ?? "";
  expect(dialog).toContain("Use the deployment’s configured type");
  expect(dialog).not.toContain("Global Standard");
  await act(async () => button("Save price").click());
  await settle();
  // No base model matches the deployment's name, so nothing is chosen yet.
  expect(saved).toEqual([]);
});

test("an Azure base-model price with its own deployment type keeps it on a no-change save", async () => {
  client = freshClient({
    ...unpriced,
    listPrice: { basis: "model", modelId: "gpt-6-astra", azureDeployment: "data_zone_eu" },
    listPriceKnown: true,
    version: 1,
  });
  await act(async () => root.render(<Harness />));
  await settle();
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Data Zone Standard, EU");
  await act(async () => button("Save price").click());
  await settle();
  expect(saved).toEqual([
    {
      modelId: "reasoning-deployment",
      request: {
        expectedVersion: 1,
        listPrice: { basis: "model", modelId: "gpt-6-astra", azureDeployment: "data_zone_eu" },
      },
    },
  ]);
});

test("editing another rate keeps a six-decimal cache-write rate exactly", async () => {
  await act(async () => root.render(<Harness />));
  await settle();
  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  await act(async () => button("Your own rate").click());
  const inputs = [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input")];
  await type(inputs[0]!, "2.50");
  await type(inputs[2]!, "0.004125");
  await type(inputs[3]!, "10");
  await act(async () => button("Save price").click());
  await settle();

  await act(async () => button("Price for reasoning-deployment").click());
  await settle();
  const reopened = [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input")];
  expect(reopened[2]!.value).toBe("0.004125");
  await type(reopened[3]!, "12");
  await act(async () => button("Save price").click());
  await settle();
  expect(saved.at(-1)).toEqual({
    modelId: "reasoning-deployment",
    request: {
      expectedVersion: 1,
      listPrice: {
        basis: "custom",
        pricing: {
          inputMicrosPerMillionTokens: 2_500_000,
          outputMicrosPerMillionTokens: 12_000_000,
          cacheWriteMicrosPerMillionTokens: 4_125,
        },
      },
    },
  });
});

test("a deployment that bills Opengeni credits doesn't offer these prices", () => {
  expect(offersDeploymentModelPrices({ billingMode: "stripe" })).toBe(false);
  expect(offersDeploymentModelPrices({ billingMode: "disabled" })).toBe(true);
  expect(offersDeploymentModelPrices({})).toBe(true);
});
