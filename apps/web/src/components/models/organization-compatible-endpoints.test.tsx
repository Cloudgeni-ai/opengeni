import "@/app-host";
import type { ChatClient } from "@opengeni/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { OrganizationCompatibleEndpoint } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { act, cloneElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { useConsoleSharedQueries } from "@opengeni/react/app/lib/shared-query";
import { dollars, listPriceSummary, parseDollars, suggestedPriceBasis } from "./model-list-price";
import {
  reasoningSummary,
  useCompatibleEndpointConnection,
  useOrganizationCompatibleEndpoints,
} from "./organization-compatible-endpoints";

// Menus and confirms as plain buttons: the real ones are Radix portals.
mock.module("@opengeni/react/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuMeta: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  DropdownMenuSeparator: () => null,
}));
const actualConfirm = await import("@opengeni/react/ui/confirm-dialog");
mock.module("@opengeni/react/ui/confirm-dialog", () => ({
  ...actualConfirm,
  ConfirmDialog: ({
    open,
    title,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: Parameters<typeof actualConfirm.ConfirmDialog>[0]) =>
    open ? (
      <div role="alertdialog">
        <p>{title}</p>
        <button
          type="button"
          data-confirm=""
          onClick={() =>
            void (async () => {
              if ((await onConfirm()) !== false) onOpenChange(false);
            })()
          }
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));
const { ProviderConnectionPage } = await import("../ai-gateway-connection/connection-pages");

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

/* ----------------------------------------------------------------------------
   A compatible endpoint model's reasoning levels: the row's summary and the
   dialog that saves them, against a mocked client.
   -------------------------------------------------------------------------- */

const endpoint: OrganizationCompatibleEndpoint = {
  id: "00000000-0000-4000-8000-0000000000e1",
  status: "active",
  version: 1,
  baseUrl: "https://inference.example.com/v1",
  api: "chat",
  label: "Inference",
  hasKey: true,
  models: [
    {
      id: "00000000-0000-4000-8000-0000000000f1",
      upstreamModelId: "acme/thinker",
      label: null,
      reasoning: null,
      listPrice: null,
      listPriceKnown: false,
      version: 1,
      createdAt: "2026-11-05T00:00:00.000Z",
      updatedAt: "2026-11-05T00:00:00.000Z",
    },
  ],
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
};

let saved: unknown[] = [];
let client: ChatClient<OpenGeniBrowserClient>;

/** A client whose endpoint list reflects what was saved, like the API. */
function freshClient(
  start: OrganizationCompatibleEndpoint = endpoint,
): ChatClient<OpenGeniBrowserClient> {
  let current = structuredClone(start);
  saved = [];
  return {
    replaceOrganizationCompatibleEndpointKey: async (
      _organizationId: string,
      _connectionId: string,
      request: { operationId: string; expectedVersion: number; apiKey: string },
    ) => {
      saved.push({ expectedVersion: request.expectedVersion, apiKey: request.apiKey });
      current = {
        ...current,
        version: current.version + 1,
        hasKey: request.apiKey.trim() !== "",
      };
      return current;
    },
    listOrganizationCompatibleEndpoints: async () => ({
      endpoints: [current],
      priceBasisModelIds: ["gpt-6-astra", "gpt-6-sol"],
    }),
    setOrganizationCompatibleEndpointModelListPrice: async (
      _organizationId: string,
      _connectionId: string,
      _customModelId: string,
      request: { expectedVersion: number; listPrice: unknown },
    ) => {
      saved.push(request);
      const model = {
        ...current.models[0]!,
        version: current.models[0]!.version + 1,
        listPrice:
          request.listPrice as OrganizationCompatibleEndpoint["models"][number]["listPrice"],
        listPriceKnown: request.listPrice !== null,
      };
      current = { ...current, models: [model] };
      return model;
    },
    setOrganizationCompatibleEndpointModelReasoning: async (
      _organizationId: string,
      _connectionId: string,
      _customModelId: string,
      request: { expectedVersion: number; reasoning?: unknown },
    ) => {
      saved.push(request);
      const model = {
        ...current.models[0]!,
        version: current.models[0]!.version + 1,
        reasoning: (request.reasoning === undefined
          ? { efforts: ["low", "high"], defaultEffort: "high" }
          : request.reasoning) as OrganizationCompatibleEndpoint["models"][number]["reasoning"],
      };
      current = { ...current, models: [model] };
      return model;
    },
  } as unknown as ChatClient<OpenGeniBrowserClient>;
}

function Harness({ show }: { show: (node: ReactNode, detail: ReactNode) => ReactNode }) {
  useConsoleSharedQueries(client);
  const endpoints = useOrganizationCompatibleEndpoints({
    client,
    organizationId: "organization-a",
    enabled: true,
  });
  const state = useCompatibleEndpointConnection({ endpoints, connectionId: endpoint.id });
  const model = state.customModels[0];
  return model ? show(state.customModelAction?.(model), state.customModelDetail?.(model)) : null;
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

test("a row summarizes its reasoning levels", () => {
  expect(reasoningSummary(null)).toBe("No reasoning levels");
  expect(
    reasoningSummary({ efforts: ["none", "low", "high", "xhigh", "max"], defaultEffort: "high" }),
  ).toBe("Reasoning: None, Low, High, Extra high, Max · default High");
});

test("the reasoning dialog saves the chosen levels with the model's version", async () => {
  await act(async () =>
    root.render(
      <Harness
        show={(action, detail) => (
          <div>
            <p data-testid="detail">{detail}</p>
            {action}
          </div>
        )}
      />,
    ),
  );
  await settle();
  expect(container.querySelector("[data-testid=detail]")?.textContent).toBe(
    "No reasoning levelsNo price yet, so spend limits can’t count its usage",
  );
  await act(async () => button("Reasoning levels for acme/thinker").click());
  await settle();
  for (const level of ["None", "Low", "High", "Max"]) await act(async () => button(level).click());
  expect(button("High").getAttribute("aria-pressed")).toBe("true");
  expect(button("Medium").getAttribute("aria-pressed")).toBe("false");
  await act(async () => button("Save levels").click());
  await settle();
  expect(saved).toEqual([
    {
      expectedVersion: 1,
      // With no default chosen yet, the middle thinking level is the default.
      reasoning: { efforts: ["none", "low", "high", "max"], defaultEffort: "high" },
    },
  ]);
  expect(container.querySelector("[data-testid=detail]")?.textContent).toBe(
    "Reasoning: None, Low, High, Max · default HighNo price yet, so spend limits can’t count its usage",
  );
});

test("Read from endpoint asks the API to read the levels again", async () => {
  await act(async () => root.render(<Harness show={(action) => <div>{action}</div>} />));
  await settle();
  await act(async () => button("Reasoning levels for acme/thinker").click());
  await settle();
  await act(async () => button("Read from endpoint").click());
  await settle();
  expect(saved).toEqual([{ expectedVersion: 1 }]);
});

test("saving no levels turns reasoning off for the model", async () => {
  await act(async () => root.render(<Harness show={(action) => <div>{action}</div>} />));
  await settle();
  await act(async () => button("Reasoning levels for acme/thinker").click());
  await settle();
  await act(async () => button("Save levels").click());
  await settle();
  expect(saved).toEqual([{ expectedVersion: 1, reasoning: null }]);
});

test("the default can be changed among the chosen levels", async () => {
  await act(async () => root.render(<Harness show={(action) => <div>{action}</div>} />));
  await settle();
  await act(async () => button("Reasoning levels for acme/thinker").click());
  await settle();
  for (const level of ["Low", "High"]) await act(async () => button(level).click());
  const select = document.querySelector("select") as HTMLSelectElement;
  expect([...select.options].map((option) => option.value)).toEqual(["low", "high"]);
  await act(async () => {
    select.value = "high";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Save levels").click());
  await settle();
  expect(saved).toEqual([
    { expectedVersion: 1, reasoning: { efforts: ["low", "high"], defaultEffort: "high" } },
  ]);
});

test("a row says how its usage is priced, and never calls an unknown price free", () => {
  const model = { id: "m", upstreamModelId: "prod-reasoning", version: 1 };
  expect(listPriceSummary(model)).toBeNull();
  expect(listPriceSummary({ ...model, listPriceKnown: false, listPrice: null })).toBe(
    "No price yet, so spend limits can’t count its usage",
  );
  expect(listPriceSummary({ ...model, listPriceKnown: true, listPrice: null })).toBe(
    "Priced at its list rate",
  );
  expect(
    listPriceSummary({
      ...model,
      listPriceKnown: true,
      listPrice: { basis: "model", modelId: "gpt-6-astra" },
    }),
  ).toBe("Priced like gpt-6-astra");
  expect(
    listPriceSummary({
      ...model,
      listPriceKnown: true,
      listPrice: {
        basis: "custom",
        pricing: {
          inputMicrosPerMillionTokens: 2_500_000,
          outputMicrosPerMillionTokens: 10_000_000,
        },
      },
    }),
  ).toBe("Priced at $2.5 input · $10 output per 1M tokens");
});

test("prices are typed in dollars and a matching model name is suggested", () => {
  expect(parseDollars("2.50")).toBe(2_500_000);
  expect(parseDollars(" $0.075 ")).toBe(75_000);
  expect(parseDollars("-1")).toBeNull();
  expect(parseDollars("two")).toBeNull();
  expect(dollars(1_250_000)).toBe("$1.25");
  expect(suggestedPriceBasis("gpt-6-astra", ["gpt-6-astra"])).toBe("gpt-6-astra");
  expect(suggestedPriceBasis("gpt-6-astra-2026-03-05", ["gpt-6-astra"])).toBe("gpt-6-astra");
  expect(suggestedPriceBasis("prod-reasoning", ["gpt-6-astra"])).toBeNull();
});

test("the price dialog saves an administrator's own rate in micros", async () => {
  await act(async () =>
    root.render(
      <Harness
        show={(action, detail) => (
          <div>
            <p data-testid="detail">{detail}</p>
            {action}
          </div>
        )}
      />,
    ),
  );
  await settle();
  await act(async () => button("Price for acme/thinker").click());
  await settle();
  expect(button("Save price").disabled).toBe(true);
  await act(async () => button("Your own rate").click());
  const inputs = [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input")];
  // React reads typing through its own change handler, which happy-dom's events don't reach.
  const type = async (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(
        input,
        value,
      );
      const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
      (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[
        props!
      ]!.onChange?.({ target: input });
    });
  // Input, cached input, cache write, output.
  await type(inputs[0]!, "2.50");
  await type(inputs[3]!, "10");
  await act(async () => button("Save price").click());
  await settle();
  expect(saved).toEqual([
    {
      expectedVersion: 1,
      listPrice: {
        basis: "custom",
        pricing: {
          inputMicrosPerMillionTokens: 2_500_000,
          outputMicrosPerMillionTokens: 10_000_000,
        },
      },
    },
  ]);
  expect(container.querySelector("[data-testid=detail]")?.textContent).toContain(
    "Priced at $2.5 input · $10 output per 1M tokens",
  );

  // Removing the price makes its usage unknown again, never free.
  await act(async () => button("Price for acme/thinker").click());
  await settle();
  await act(async () => button("Remove price").click());
  await settle();
  expect(saved.at(-1)).toEqual({ expectedVersion: 2, listPrice: null });
  expect(container.querySelector("[data-testid=detail]")?.textContent).toContain("No price yet");
});

test("a workspace's own model key shows its price and can have it removed in place", async () => {
  const { WorkspaceModelKeyRows } = await import("./workspace-model-keys");
  const priced: unknown[] = [];
  const keyClient = {
    ...client,
    listModelPriceBasisModels: async () => ({ priceBasisModelIds: ["gpt-6-astra"] }),
    setWorkspaceModelKeyListPrice: async (
      _workspaceId: string,
      _connectionId: string,
      request: unknown,
    ) => {
      priced.push(request);
      return {};
    },
  } as unknown as ChatClient<OpenGeniBrowserClient>;
  const key = (id: string, model: string, listPrice: unknown, listPriceKnown: boolean) => ({
    id,
    accountId: "00000000-0000-4000-8000-0000000000a1",
    workspaceId: "00000000-0000-4000-8000-0000000000b1",
    subjectId: null,
    providerDomain: "contoso.openai.azure.com",
    kind: "api_key",
    status: "active",
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 2,
    metadata: {
      credentialRole: "direct_azure_openai",
      directModelProvider: {
        provider: "azure_openai",
        model,
        endpoint: "https://contoso.openai.azure.com/openai/v1",
      },
    },
    listPrice,
    listPriceKnown,
    createdBySubjectId: null,
    updatedBySubjectId: null,
    createdAt: "2026-11-05T00:00:00.000Z",
    updatedAt: "2026-11-05T00:00:00.000Z",
  });
  function Rows() {
    useConsoleSharedQueries(keyClient);
    return (
      <WorkspaceModelKeyRows
        client={keyClient}
        workspaceId="00000000-0000-4000-8000-0000000000b1"
        keys={[
          key(
            "00000000-0000-4000-8000-0000000000c1",
            "team-reasoning",
            { basis: "model", modelId: "gpt-6-astra" },
            true,
          ) as never,
          key("00000000-0000-4000-8000-0000000000c2", "team-in-house", null, false) as never,
        ]}
        scope="Everyone in Design"
        canManage
        onChange={() => undefined}
      />
    );
  }
  await act(async () => root.render(<Rows />));
  await settle();
  expect(container.textContent).toContain("Priced like gpt-6-astra");
  expect(container.textContent).toContain("No price yet, so spend limits can’t count its usage");
  await act(async () => button("Price for team-reasoning").click());
  await settle();
  await act(async () => button("Remove price").click());
  await settle();
  expect(priced).toEqual([{ listPrice: null }]);
});

/** The endpoint's page, as an organization administrator sees it. */
function EndpointPage() {
  useConsoleSharedQueries(client);
  const endpoints = useOrganizationCompatibleEndpoints({
    client,
    organizationId: "organization-a",
    enabled: true,
  });
  const state = useCompatibleEndpointConnection({ endpoints, connectionId: endpoint.id });
  return <ProviderConnectionPage state={state} onConnect={() => undefined} />;
}

function buttonNames(): string[] {
  return [...container.querySelectorAll("button")].map((found) => found.textContent?.trim() ?? "");
}

test("a keyed endpoint offers Replace key and Remove key, which stops sending a key", async () => {
  await act(async () => root.render(<EndpointPage />));
  await settle();
  expect(buttonNames()).toContain("Replace key");
  expect(buttonNames()).not.toContain("Add key");
  expect(container.textContent).not.toContain("No API key");
  expect(container.textContent).toContain("Stored encrypted");
  await act(async () => button("Remove key").click());
  await settle();
  expect(container.textContent).toContain("Remove the Inference key?");
  await act(async () => container.querySelector<HTMLButtonElement>("[data-confirm]")!.click());
  await settle();
  expect(saved).toEqual([{ expectedVersion: 1, apiKey: "" }]);
  // Now keyless: Add key instead, and nothing left to remove.
  expect(buttonNames()).toContain("Add key");
  expect(buttonNames()).not.toContain("Replace key");
  expect(buttonNames()).not.toContain("Remove key");
  expect(container.textContent).toContain("No API key");
  expect(container.textContent).not.toContain("Stored encrypted");
});

test("a keyless endpoint offers Add key, which saves the key", async () => {
  client = freshClient({ ...endpoint, hasKey: false });
  await act(async () => root.render(<EndpointPage />));
  await settle();
  expect(buttonNames()).not.toContain("Replace key");
  expect(buttonNames()).not.toContain("Remove key");
  await act(async () => button("Add key").click());
  await settle();
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Add a key to Inference");
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Endpoint API key"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "sk-new",
    );
    // React reads the value through its own change handler.
    const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
    (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[props]!.onChange({
      target: input,
    });
  });
  await act(async () => input.closest("form")!.requestSubmit());
  await settle();
  expect(saved).toEqual([{ expectedVersion: 1, apiKey: "sk-new" }]);
  expect(buttonNames()).toContain("Replace key");
  expect(buttonNames()).toContain("Remove key");
});
