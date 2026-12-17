import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  ConnectionMetadata,
  CreateConnectionRequest,
  CreateWorkspaceGatewayCustomModelRequest,
  DeleteWorkspaceGatewayCustomModelRequest,
  UpdateConnectionRequest,
  WorkspaceGatewayCustomModel,
  WorkspaceModelCatalogModel,
} from "@opengeni/sdk";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  clearSharedQueries,
  invalidateSharedQueries,
  peekSharedQuery,
  retainSharedQueries,
  sharedQueryWriter,
} from "@opengeni/react/app/lib/shared-query";
import { renderHook } from "../../../../packages/react/test/render-hook";

const listConnections = mock(async (_workspaceId: string): Promise<ConnectionMetadata[]> => []);
const listWorkspaceGatewayCustomModels = mock(
  async (_workspaceId: string): Promise<{ models: WorkspaceGatewayCustomModel[] }> => ({
    models: [],
  }),
);
const getWorkspaceModelCatalog = mock(
  async (_workspaceId: string): Promise<{ models: WorkspaceModelCatalogModel[] }> => ({
    models: [],
  }),
);
const createConnection = mock(
  async (_workspaceId: string, _request: CreateConnectionRequest): Promise<ConnectionMetadata> =>
    gatewayConnection(),
);
const updateConnection = mock(
  async (
    _workspaceId: string,
    _connectionId: string,
    _request: UpdateConnectionRequest,
  ): Promise<ConnectionMetadata> => gatewayConnection(),
);
const deleteConnection = mock(
  async (_workspaceId: string, _connectionId: string): Promise<ConnectionMetadata> =>
    gatewayConnection("revoked"),
);
const createWorkspaceGatewayCustomModel = mock(
  async (
    _workspaceId: string,
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> => customModel(request.upstreamModelId),
);
const deleteWorkspaceGatewayCustomModel = mock(
  async (
    _workspaceId: string,
    _customModelId: string,
    _request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> => {},
);
const listWorkspaceOpenRouterCustomModels = mock(
  async (_workspaceId: string): Promise<{ models: WorkspaceGatewayCustomModel[] }> => ({
    models: [],
  }),
);
const createWorkspaceOpenRouterCustomModel = mock(
  async (
    _workspaceId: string,
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> => customModel(request.upstreamModelId),
);
const deleteWorkspaceOpenRouterCustomModel = mock(
  async (
    _workspaceId: string,
    _customModelId: string,
    _request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> => {},
);
const listWorkspaceOpperCustomModels = mock(
  async (_workspaceId: string): Promise<{ models: WorkspaceGatewayCustomModel[] }> => ({
    models: [],
  }),
);
const createWorkspaceOpperCustomModel = mock(
  async (
    _workspaceId: string,
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> => customModel(request.upstreamModelId),
);
const deleteWorkspaceOpperCustomModel = mock(
  async (
    _workspaceId: string,
    _customModelId: string,
    _request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> => {},
);
const toastSuccess = mock((_message: string) => {});
const toastError = mock((_message: string) => {});

const context = {
  client: {
    listConnections,
    getWorkspaceModelCatalog,
    createConnection,
    updateConnection,
    deleteConnection,
    listWorkspaceGatewayCustomModels,
    createWorkspaceGatewayCustomModel,
    deleteWorkspaceGatewayCustomModel,
    listWorkspaceOpenRouterCustomModels,
    createWorkspaceOpenRouterCustomModel,
    deleteWorkspaceOpenRouterCustomModel,
    listWorkspaceOpperCustomModels,
    createWorkspaceOpperCustomModel,
    deleteWorkspaceOpperCustomModel,
  },
};

mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => context,
}));

mock.module("sonner", () => ({
  toast: { error: toastError, success: toastSuccess },
}));

mock.module("@opengeni/react/ui/confirm-dialog", () => ({
  ConfirmDialog: ({
    open,
    confirmLabel,
    onOpenChange,
    onConfirm,
  }: {
    open: boolean;
    confirmLabel: string;
    onOpenChange: (open: boolean) => void;
    onConfirm: () => Promise<void | boolean>;
  }) =>
    open ? (
      <button
        type="button"
        onClick={() => {
          void (async () => {
            const result = await onConfirm();
            if (result !== false) onOpenChange(false);
          })();
        }}
      >
        {confirmLabel}
      </button>
    ) : null,
}));

// The one-field Replace key prompt renders its real form frame inline: the
// Radix dialog around it is a portal.
const actualFormDialog = await import("@opengeni/react/ui/form-dialog");
mock.module("@opengeni/react/ui/form-dialog", () => ({
  ...actualFormDialog,
  FormDialog: ({
    open,
    onOpenChange,
    size: _size,
    trigger: _trigger,
    ...frame
  }: Parameters<typeof actualFormDialog.FormDialog>[0]) =>
    open ? (
      <div role="dialog">
        <actualFormDialog.FormFrame
          variant="inline"
          {...frame}
          onCancel={() => onOpenChange(false)}
        />
      </div>
    ) : null,
}));

// Menus and the disconnect confirm as plain buttons: the real ones are Radix portals.
mock.module("@opengeni/react/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  // The rest of the module, which the toolbar's search and filters import.
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuMeta: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  DropdownMenuSeparator: () => null,
}));
mock.module("@opengeni/react/app/components/ui/destructive-confirm", () => ({
  DestructiveConfirm: ({
    open,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    onConfirm?: () => unknown;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <button
        type="button"
        data-confirm-disconnect=""
        onClick={() =>
          void (async () => {
            const result = await onConfirm?.();
            if (result !== false) onOpenChange(false);
          })()
        }
      >
        Confirm
      </button>
    ) : null,
}));

const {
  AiGatewayConnectionCard,
  OpenRouterConnectionCard,
  OpperConnectionCard,
  PROVIDER_CONNECTION_CONFIGS,
  useProviderConnection,
} = await import("./ai-gateway-connection");
const { useWorkspaceModelCatalog } =
  await import("@opengeni/react/app/lib/use-workspace-model-catalog");

/** The status in the provider page header; "…" while it's still loading. */
function statusText(container: HTMLElement): string {
  return container.querySelector("[data-slot=status-badge]")?.textContent ?? "…";
}

/** Opens Connect from the page header and fills the key. */
async function connectWithKey(container: HTMLElement, title: string, key: string) {
  await act(async () => {
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === `Connect ${title}`)
      ?.click();
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>(
    `input[aria-label="${title === "Vercel AI Gateway" ? "Vercel AI Gateway key" : `${title} API key`}"]`,
  )!;
  await setInputValue(input, key);
  await act(async () => {
    input.closest("form")!.requestSubmit();
    await flush();
  });
  return input;
}

/** Opens Replace key and submits a new key; returns the dialog's input. */
async function replaceKey(container: HTMLElement, key: string) {
  await act(async () => {
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Replace key")
      ?.click();
    await flush();
  });
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Vercel AI Gateway key"]',
  )!;
  await setInputValue(input, key);
  await act(async () => {
    input.closest("form")!.requestSubmit();
    await flush();
  });
  return input;
}

/** Disconnect from the ⋯ menu, then confirm. */
async function disconnectFromMenu(container: HTMLElement) {
  await act(async () => {
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Disconnect")
      ?.click();
    await flush();
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>("[data-confirm-disconnect]")!.click();
    await flush();
  });
}

function customModel(upstreamModelId: string): WorkspaceGatewayCustomModel {
  return {
    id: crypto.randomUUID(),
    upstreamModelId,
    label: null,
    version: 1,
    createdAt: "2026-08-27T12:00:00.000Z",
    updatedAt: "2026-08-27T12:00:00.000Z",
  };
}

function gatewayConnection(
  status: ConnectionMetadata["status"] = "active",
  overrides: Partial<ConnectionMetadata> = {},
): ConnectionMetadata {
  const connection: ConnectionMetadata = {
    id: "33333333-3333-4333-8333-333333333333",
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "workspace-a",
    subjectId: null,
    providerDomain: "ai-gateway.vercel.sh",
    kind: "api_key",
    status,
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: status === "active" ? 1 : 2,
    metadata: {
      credentialRole: "vercel_ai_gateway",
      credentialLabel: "Vercel AI Gateway",
    },
    createdBySubjectId: "user:fixture-admin",
    updatedBySubjectId: "user:fixture-admin",
    createdAt: "2026-08-27T12:00:00.000Z",
    updatedAt: "2026-08-27T12:00:00.000Z",
  };
  return {
    ...connection,
    ...overrides,
    metadata: { ...connection.metadata, ...overrides.metadata },
  };
}

function openRouterConnection(
  status: ConnectionMetadata["status"] = "active",
  overrides: Partial<ConnectionMetadata> = {},
): ConnectionMetadata {
  const connection = gatewayConnection(status, {
    id: "66666666-6666-4666-8666-666666666666",
    providerDomain: "openrouter.ai",
    metadata: {
      credentialRole: "openrouter",
      credentialLabel: "OpenRouter",
    },
  });
  return {
    ...connection,
    ...overrides,
    metadata: { ...connection.metadata, ...overrides.metadata },
  };
}

function opperConnection(
  status: ConnectionMetadata["status"] = "active",
  overrides: Partial<ConnectionMetadata> = {},
): ConnectionMetadata {
  const connection = gatewayConnection(status, {
    id: "99999999-9999-4999-8999-999999999999",
    providerDomain: "api.opper.ai",
    metadata: {
      credentialRole: "opper",
      credentialLabel: "Opper",
    },
  });
  return {
    ...connection,
    ...overrides,
    metadata: { ...connection.metadata, ...overrides.metadata },
  };
}

function gatewayCatalogModel(): WorkspaceModelCatalogModel {
  return {
    id: "workspace-gateway/deepseek/deepseek-v3.2",
    label: "DeepSeek V3.2",
    provider: "workspace-gateway",
    providerLabel: "Your Gateway",
    api: "responses",
    source: "workspace_gateway",
    credentialReadiness: {
      status: "ready",
      reason: null,
      basis: "connection",
      checkedAt: null,
    },
    availability: {
      status: "available",
      selectable: true,
      reason: null,
      checkedAt: null,
    },
  };
}

function openRouterCatalogModel(): WorkspaceModelCatalogModel {
  return {
    ...gatewayCatalogModel(),
    id: "workspace-openrouter/deepseek/deepseek-v3.2",
    provider: "workspace-openrouter",
    providerLabel: "Workspace OpenRouter",
    source: "openrouter",
  };
}

function opperCatalogModel(): WorkspaceModelCatalogModel {
  return {
    ...gatewayCatalogModel(),
    id: "workspace-opper/aws/claude-sonnet-4-6-eu",
    label: "Claude Sonnet 4.6 (EU)",
    provider: "workspace-opper",
    providerLabel: "Your Opper",
    source: undefined,
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject, resolve };
}

async function renderCard(
  canManageConnection = true,
  onConnectionChange = mock(() => {}),
  canManageCustomModels = canManageConnection,
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AiGatewayConnectionCard
        workspaceId="workspace-a"
        canManageConnection={canManageConnection}
        canManageCustomModels={canManageCustomModels}
        onConnectionChange={onConnectionChange}
      />,
    );
    await flush();
  });
  return { container, onConnectionChange, root };
}

async function renderOpenRouterCard(
  canManageConnection = true,
  onConnectionChange = mock(() => {}),
  canManageCustomModels = canManageConnection,
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OpenRouterConnectionCard
        workspaceId="workspace-a"
        canManageConnection={canManageConnection}
        canManageCustomModels={canManageCustomModels}
        onConnectionChange={onConnectionChange}
      />,
    );
    await flush();
  });
  return { container, onConnectionChange, root };
}

async function renderOpperCard(
  canManageConnection = true,
  onConnectionChange = mock(() => {}),
  canManageCustomModels = canManageConnection,
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OpperConnectionCard
        workspaceId="workspace-a"
        canManageConnection={canManageConnection}
        canManageCustomModels={canManageCustomModels}
        onConnectionChange={onConnectionChange}
      />,
    );
    await flush();
  });
  return { container, onConnectionChange, root };
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    const onChange = (
      input as unknown as Record<
        string,
        { onChange?: (event: { target: HTMLInputElement }) => void }
      >
    )[reactPropsKey!]!.onChange;
    onChange!({ target: input });
  });
}

async function pressEnter(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    const onKeyDown = (
      input as unknown as Record<
        string,
        {
          onKeyDown?: (event: { key: string; preventDefault: () => void }) => void;
        }
      >
    )[reactPropsKey!]!.onKeyDown;
    onKeyDown!({ key: "Enter", preventDefault: () => {} });
    await flush();
  });
}

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  clearSharedQueries(context.client);
  listConnections.mockClear();
  getWorkspaceModelCatalog.mockClear();
  createConnection.mockClear();
  updateConnection.mockClear();
  deleteConnection.mockClear();
  listWorkspaceGatewayCustomModels.mockClear();
  createWorkspaceGatewayCustomModel.mockClear();
  deleteWorkspaceGatewayCustomModel.mockClear();
  listWorkspaceOpenRouterCustomModels.mockClear();
  createWorkspaceOpenRouterCustomModel.mockClear();
  deleteWorkspaceOpenRouterCustomModel.mockClear();
  listWorkspaceOpperCustomModels.mockClear();
  createWorkspaceOpperCustomModel.mockClear();
  deleteWorkspaceOpperCustomModel.mockClear();
  toastSuccess.mockClear();
  toastError.mockClear();
  listConnections.mockImplementation(async () => []);
  getWorkspaceModelCatalog.mockImplementation(async () => ({ models: [] }));
  createConnection.mockImplementation(async () => gatewayConnection());
  updateConnection.mockImplementation(async () => gatewayConnection());
  deleteConnection.mockImplementation(async () => gatewayConnection("revoked"));
  listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
    models: [],
  }));
  createWorkspaceGatewayCustomModel.mockImplementation(async (_workspaceId, request) =>
    customModel(request.upstreamModelId),
  );
  deleteWorkspaceGatewayCustomModel.mockImplementation(async () => {});
  listWorkspaceOpenRouterCustomModels.mockImplementation(async () => ({
    models: [],
  }));
  createWorkspaceOpenRouterCustomModel.mockImplementation(async (_workspaceId, request) =>
    customModel(request.upstreamModelId),
  );
  deleteWorkspaceOpenRouterCustomModel.mockImplementation(async () => {});
  listWorkspaceOpperCustomModels.mockImplementation(async () => ({
    models: [],
  }));
  createWorkspaceOpperCustomModel.mockImplementation(async (_workspaceId, request) =>
    customModel(request.upstreamModelId),
  );
  deleteWorkspaceOpperCustomModel.mockImplementation(async () => {});
});

describe("AiGatewayConnectionCard custom models", () => {
  test("retains supporting reads on revisits and refreshes them through the Models prefix", async () => {
    const release = retainSharedQueries(context.client);
    const first = await renderCard();
    await act(async () => first.root.unmount());
    first.container.remove();
    const second = await renderCard();
    try {
      expect(listConnections).toHaveBeenCalledTimes(1);
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(1);
      await act(async () => {
        await invalidateSharedQueries(context.client, ["model-settings"]);
      });
      expect(listConnections).toHaveBeenCalledTimes(2);
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => second.root.unmount());
      second.container.remove();
      release();
    }
  });

  test("shares one connection read across readers of the same workspace provider", async () => {
    const gateway = await renderCard();
    const other = await renderCard();
    try {
      expect(listConnections).toHaveBeenCalledTimes(1);
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        gateway.root.unmount();
        other.root.unmount();
      });
      gateway.container.remove();
      other.container.remove();
    }
  });

  test("lets an admin preconfigure one exact Gateway slug before connecting", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: createWorkspaceGatewayCustomModel.mock.calls.length > 0 ? [created] : [],
    }));
    createWorkspaceGatewayCustomModel.mockImplementation(async () => created);
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      expect(statusText(container)).toBe("Not connected");
      expect(container.textContent).toContain("No custom model slugs yet");
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      );
      const add = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        button.textContent?.includes("Add model"),
      );
      expect(input).not.toBeNull();
      expect(add?.disabled).toBe(true);

      await setInputValue(input!, "anthropic/claude-sonnet-4.6");
      expect(add?.disabled).toBe(false);
      await act(async () => {
        add!.click();
        await flush();
      });

      expect(createWorkspaceGatewayCustomModel).toHaveBeenCalledWith("workspace-a", {
        operationId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
        ),
        upstreamModelId: "anthropic/claude-sonnet-4.6",
      });
      expect(add?.className).toContain("pointer-coarse:h-11");
      expect(container.textContent).toContain("anthropic/claude-sonnet-4.6");
      expect(container.textContent).toContain("Waiting for a Gateway connection");
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Gateway model added", expect.any(Object));
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("blocks duplicate, whitespace-bearing, or field-separator slugs before the API call", async () => {
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: [customModel("anthropic/claude-sonnet-4.6")],
    }));
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      const add = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        button.textContent?.includes("Add model"),
      )!;

      await setInputValue(input, "anthropic/claude sonnet");
      expect(add.disabled).toBe(true);
      expect(container.textContent).toContain("exact printable slug with no spaces");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      const help = document.getElementById(input.getAttribute("aria-describedby")!);
      expect(help?.getAttribute("aria-live")).toBe("polite");
      expect(help?.getAttribute("aria-atomic")).toBe("true");

      await setInputValue(input, "anthropic|claude");
      expect(add.disabled).toBe(true);
      expect(container.textContent).toContain("no spaces or |");

      await setInputValue(input, " anthropic/claude-sonnet-4.6");
      expect(add.disabled).toBe(true);
      expect(container.textContent).toContain("exact printable slug with no spaces");

      await setInputValue(input, "anthropic/unique-model");
      expect(add.disabled).toBe(false);
      expect(input.getAttribute("aria-invalid")).toBeNull();

      await setInputValue(input, "anthropic/claude-sonnet-4.6");
      expect(add.disabled).toBe(true);
      expect(container.textContent).toContain("already configured for this workspace");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(createWorkspaceGatewayCustomModel).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("keeps the collapsed summary loading until custom models settle and surfaces failure", async () => {
    const pendingModels = deferred<{ models: WorkspaceGatewayCustomModel[] }>();
    listWorkspaceGatewayCustomModels.mockImplementation(async () => await pendingModels.promise);
    const { container, root } = await renderCard();

    try {
      expect(statusText(container)).toBe("…");
      expect(container.textContent).not.toContain("Not connected");

      await act(async () => {
        pendingModels.reject(new Error("custom models unavailable"));
        await flush();
      });

      expect(statusText(container)).toBe("Unavailable");
      expect(container.textContent).not.toContain("Not connected");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a member manages custom models without the key or what it may serve", async () => {
    listConnections.mockImplementation(async () => [gatewayConnection()]);
    const props = {
      client: context.client as unknown as Parameters<typeof useProviderConnection>[0]["client"],
      workspaceId: "workspace-a",
      config: PROVIDER_CONNECTION_CONFIGS.vercel,
      canManageConnection: false,
      canManageCustomModels: true,
    };
    const member = await renderHook(
      () => useProviderConnection({ ...props, canManageAccess: false }),
      undefined,
    );
    try {
      await act(async () => await flush());
      expect(member.result.current.canManageCustomModels).toBe(true);
      expect(member.result.current.canManageConnection).toBe(false);
      expect(member.result.current.canManageAccess).toBe(false);
    } finally {
      await member.unmount();
    }
    // Without its own flag, access follows custom models as before.
    const admin = await renderHook(() => useProviderConnection(props), undefined);
    try {
      expect(admin.result.current.canManageAccess).toBe(true);
    } finally {
      await admin.unmount();
    }
  });

  test("ignores a slower response from the previous workspace", async () => {
    let resolveWorkspaceA: ((value: { models: WorkspaceGatewayCustomModel[] }) => void) | undefined;
    listWorkspaceGatewayCustomModels.mockImplementation(async (workspaceId) => {
      if (workspaceId === "workspace-a") {
        return await new Promise<{ models: WorkspaceGatewayCustomModel[] }>((resolve) => {
          resolveWorkspaceA = resolve;
        });
      }
      return { models: [customModel("workspace-b/model")] };
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AiGatewayConnectionCard
            workspaceId="workspace-a"
            canManageConnection
            canManageCustomModels
          />,
        );
        await flush();
      });
      await act(async () => {
        root.render(
          <AiGatewayConnectionCard
            workspaceId="workspace-b"
            canManageConnection
            canManageCustomModels
          />,
        );
        await flush();
      });
      expect(container.textContent).toContain("workspace-b/model");

      await act(async () => {
        resolveWorkspaceA?.({ models: [customModel("workspace-a/model")] });
        await flush();
      });
      expect(container.textContent).toContain("workspace-b/model");
      expect(container.textContent).not.toContain("workspace-a/model");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not let a delayed startup snapshot overwrite a successful connection", async () => {
    let resolveInitialModels:
      | ((value: { models: WorkspaceGatewayCustomModel[] }) => void)
      | undefined;
    listConnections.mockImplementation(async () => []);
    listWorkspaceGatewayCustomModels.mockImplementation(
      async () =>
        await new Promise<{ models: WorkspaceGatewayCustomModel[] }>((resolve) => {
          resolveInitialModels = resolve;
        }),
    );
    const { container, root } = await renderCard();

    try {
      await connectWithKey(container, "Vercel AI Gateway", "fixture-key");
      expect(statusText(container)).toBe("…");
      expect(container.textContent).toContain("Disconnect");

      await act(async () => {
        resolveInitialModels?.({ models: [] });
        await flush();
      });
      expect(statusText(container)).toBe("Connected");
      expect(container.textContent).toContain("Disconnect");
      expect(createConnection).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("reconciles an outcome-unknown create before enabling another retry", async () => {
    let resolveInitialModels:
      | ((value: { models: WorkspaceGatewayCustomModel[] }) => void)
      | undefined;
    let modelReadCount = 0;
    listConnections.mockImplementation(async () => []);
    listWorkspaceGatewayCustomModels.mockImplementation(async () => {
      modelReadCount += 1;
      if (modelReadCount > 1) return { models: [] };
      return await new Promise<{ models: WorkspaceGatewayCustomModel[] }>((resolve) => {
        resolveInitialModels = resolve;
      });
    });
    createConnection.mockImplementation(async (_workspaceId, request) => {
      if (createConnection.mock.calls.length === 1) {
        throw new Error("response lost after commit");
      }
      return gatewayConnection("active", { metadata: request.metadata });
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      const keyInput = await connectWithKey(container, "Vercel AI Gateway", "fixture-key");
      expect(statusText(container)).toBe("…");
      expect(container.textContent).toContain("Disconnect");
      // Connected: the Connect page closed, taking the key field with it.
      expect(keyInput.isConnected).toBe(false);
      expect(createConnection).toHaveBeenCalledTimes(2);
      expect(createConnection.mock.calls[0]?.[1].operationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      expect(createConnection.mock.calls[1]?.[1].operationId).toBe(
        createConnection.mock.calls[0]?.[1].operationId,
      );
      expect(modelReadCount).toBe(1);
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Vercel AI Gateway connected");
      expect(toastError).not.toHaveBeenCalled();

      await act(async () => {
        resolveInitialModels?.({ models: [] });
        await flush();
      });
      expect(container.textContent).toContain("Connected");
      expect(createConnection).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("reconciles an outcome-unknown key replacement through idempotent replay", async () => {
    let connectionVersion = 1;
    listConnections.mockImplementation(async () => [
      gatewayConnection("active", {
        version: connectionVersion,
      }),
    ]);
    updateConnection.mockImplementation(async (_workspaceId, _connectionId, request) => {
      if (updateConnection.mock.calls.length === 1) {
        connectionVersion = 2;
        throw new Error("response lost after replacement commit");
      }
      return gatewayConnection("active", {
        version: 2,
        metadata: request.metadata,
      });
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      const keyInput = await replaceKey(container, "replacement-key");
      await flush();

      expect(container.textContent).toContain("Connected");
      // Saved: the Replace key prompt closed, taking the key field with it.
      expect(keyInput.isConnected).toBe(false);
      expect(updateConnection).toHaveBeenCalledTimes(2);
      expect(updateConnection.mock.calls[0]?.[2]).toMatchObject({
        expectedVersion: 1,
      });
      expect(updateConnection.mock.calls[1]?.[2].operationId).toBe(
        updateConnection.mock.calls[0]?.[2].operationId,
      );
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Vercel AI Gateway connected");
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not attribute another administrator's replacement to a failed save", async () => {
    const unrelatedOperationId = crypto.randomUUID();
    let replacementObserved = false;
    listConnections.mockImplementation(async () => [
      gatewayConnection("active", {
        version: replacementObserved ? 2 : 1,
      }),
    ]);
    updateConnection.mockImplementation(async () => {
      replacementObserved = true;
      throw new Error("request failed before commit");
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      const keyInput = await replaceKey(container, "replacement-key");

      expect(container.textContent).toContain("Connected");
      expect(keyInput.isConnected).toBe(true);
      expect(keyInput.value).toBe("replacement-key");
      expect(updateConnection).toHaveBeenCalledTimes(2);
      expect(updateConnection.mock.calls[0]?.[2].operationId).not.toBe(unrelatedOperationId);
      expect(updateConnection.mock.calls[1]?.[2].operationId).toBe(
        updateConnection.mock.calls[0]?.[2].operationId,
      );
      expect(onConnectionChange).not.toHaveBeenCalled();
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(toastError).toHaveBeenCalledWith(
        "Couldn't save Vercel AI Gateway key",
        expect.any(Object),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("removes every local active Gateway duplicate after a successful disconnect", async () => {
    const selected = gatewayConnection("active");
    const duplicate = gatewayConnection("active", {
      id: "44444444-4444-4444-8444-444444444444",
      version: 3,
    });
    let disconnected = false;
    listConnections.mockImplementation(async () =>
      disconnected
        ? [
            gatewayConnection("revoked", { id: selected.id, version: 2 }),
            gatewayConnection("revoked", { id: duplicate.id, version: 4 }),
          ]
        : [selected, duplicate],
    );
    deleteConnection.mockImplementation(async () => {
      disconnected = true;
      return gatewayConnection("revoked", { id: selected.id, version: 2 });
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      await disconnectFromMenu(container);

      expect(deleteConnection).toHaveBeenCalledWith("workspace-a", selected.id);
      expect(container.textContent).toContain("Not connected");
      expect(container.textContent).not.toContain("Disconnect");
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Vercel AI Gateway disconnected");
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("keeps a newer Gateway generation connected after replaying an older disconnect", async () => {
    const selected = gatewayConnection("active");
    const replacement = gatewayConnection("active", {
      id: "44444444-4444-4444-8444-444444444444",
      version: 1,
    });
    let deleteReturned = false;
    listConnections.mockImplementation(async () =>
      deleteReturned
        ? [gatewayConnection("revoked", { id: selected.id, version: 2 }), replacement]
        : [selected],
    );
    deleteConnection.mockImplementation(async () => {
      deleteReturned = true;
      return gatewayConnection("revoked", { id: selected.id, version: 2 });
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      await disconnectFromMenu(container);

      expect(container.textContent).toContain("Connected");
      expect(container.textContent).toContain("Disconnect");
      expect(onConnectionChange).not.toHaveBeenCalled();
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(toastError).toHaveBeenCalledWith(
        "Couldn't confirm Vercel AI Gateway disconnect",
        expect.any(Object),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("reconciles an outcome-unknown disconnect when no active Gateway row remains", async () => {
    const selected = gatewayConnection("active");
    const duplicate = gatewayConnection("active", {
      id: "44444444-4444-4444-8444-444444444444",
      version: 3,
    });
    let disconnected = false;
    listConnections.mockImplementation(async () =>
      disconnected
        ? [
            gatewayConnection("revoked", { id: selected.id, version: 2 }),
            gatewayConnection("revoked", { id: duplicate.id, version: 4 }),
          ]
        : [selected, duplicate],
    );
    deleteConnection.mockImplementation(async () => {
      disconnected = true;
      throw new Error("response lost after disconnect commit");
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      await disconnectFromMenu(container);

      expect(container.textContent).toContain("Not connected");
      expect(container.textContent).not.toContain("Disconnect");
      expect(deleteConnection).toHaveBeenCalledTimes(1);
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Vercel AI Gateway disconnected");
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  for (const mutation of ["custom model", "credential", "replacement credential"] as const) {
    for (const mountedCatalog of [false, true]) {
      test(`a deferred ${mutation} save after unmount refreshes ${mountedCatalog ? "mounted" : "retained"} dependents`, async () => {
        const modelSave = deferred<WorkspaceGatewayCustomModel>();
        const credentialSave = deferred<ConnectionMetadata>();
        createWorkspaceGatewayCustomModel.mockImplementation(() => modelSave.promise);
        createConnection.mockImplementation(() => credentialSave.promise);
        updateConnection.mockImplementation(() => credentialSave.promise);
        if (mutation === "replacement credential") {
          listConnections.mockImplementation(async () => [gatewayConnection()]);
        }
        const catalogKey = ["model-settings", "workspace-catalog", "workspace-a"] as const;
        const accessKey = [
          "model-settings",
          "access",
          "workspaces",
          "workspace-a",
          "vercel_gateway",
          "current",
        ] as const;
        const summaryKey = ["model-settings", "workspace-snapshots", "workspace-a"] as const;
        const otherWorkspaceKey = ["model-settings", "workspace-catalog", "workspace-b"] as const;
        const overviewKey = ["model-settings", "codex-overview", "workspace-a"] as const;
        const release = retainSharedQueries(context.client);
        const write = sharedQueryWriter(context.client);
        write(catalogKey, { models: [] });
        write(accessKey, { policy: "before" });
        write(summaryKey, { "workspace-a": "before" });
        write(otherWorkspaceKey, { models: [] });
        write(overviewKey, { accounts: {} });
        let catalog = mountedCatalog
          ? await renderHook(() => useWorkspaceModelCatalog("workspace-a"), undefined)
          : undefined;
        const onConnectionChange = mock(() => {});
        const provider = await renderHook(
          () =>
            useProviderConnection({
              client: context.client as unknown as Parameters<
                typeof useProviderConnection
              >[0]["client"],
              workspaceId: "workspace-a",
              config: PROVIDER_CONNECTION_CONFIGS.vercel,
              canManageConnection: true,
              canManageCustomModels: true,
              onConnectionChange,
            }),
          undefined,
        );
        let unmounted = false;
        try {
          let saving!: Promise<unknown>;
          await act(async () => {
            saving =
              mutation === "custom model"
                ? provider.result.current.addCustomModel("deepseek/deepseek-v3.2")
                : provider.result.current.saveKey("fixture-late-credential");
            await flush();
          });
          expect(
            mutation === "custom model"
              ? createWorkspaceGatewayCustomModel
              : mutation === "credential"
                ? createConnection
                : updateConnection,
          ).toHaveBeenCalledTimes(1);
          await provider.unmount();
          unmounted = true;
          getWorkspaceModelCatalog.mockImplementation(async () => ({
            models: [gatewayCatalogModel()],
          }));
          await act(async () => {
            modelSave.resolve(customModel("deepseek/deepseek-v3.2"));
            credentialSave.resolve(gatewayConnection());
            await saving;
            await flush();
          });
          if (!mountedCatalog) {
            expect(peekSharedQuery(context.client, catalogKey)).toBeNull();
            catalog = await renderHook(() => useWorkspaceModelCatalog("workspace-a"), undefined);
          }
          expect(catalog!.result.current.models).toEqual([gatewayCatalogModel()]);
          expect(getWorkspaceModelCatalog).toHaveBeenCalledTimes(1);
          expect(peekSharedQuery(context.client, accessKey)).toBeNull();
          expect(peekSharedQuery(context.client, summaryKey)).toBeNull();
          expect(peekSharedQuery(context.client, otherWorkspaceKey)?.data).toEqual({ models: [] });
          expect(peekSharedQuery(context.client, overviewKey)?.data).toEqual({ accounts: {} });
          expect(onConnectionChange).not.toHaveBeenCalled();
          expect(toastSuccess).not.toHaveBeenCalled();
        } finally {
          if (!unmounted) await provider.unmount();
          await catalog?.unmount();
          release();
          await flush();
        }
      });
    }
  }

  test("suppresses a completed mutation after switching workspaces", async () => {
    let resolveWorkspaceACreate: ((value: WorkspaceGatewayCustomModel) => void) | undefined;
    createWorkspaceGatewayCustomModel.mockImplementation(async (workspaceId, request) => {
      if (workspaceId === "workspace-a") {
        return await new Promise<WorkspaceGatewayCustomModel>((resolve) => {
          resolveWorkspaceACreate = resolve;
        });
      }
      return customModel(request.upstreamModelId);
    });
    const onConnectionChange = mock(() => {});
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AiGatewayConnectionCard
            workspaceId="workspace-a"
            canManageConnection
            canManageCustomModels
            onConnectionChange={onConnectionChange}
          />,
        );
        await flush();
      });
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, "workspace-a/pending-model");
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      await act(async () => {
        root.render(
          <AiGatewayConnectionCard
            workspaceId="workspace-b"
            canManageConnection
            canManageCustomModels
            onConnectionChange={onConnectionChange}
          />,
        );
        await flush();
      });
      await act(async () => {
        resolveWorkspaceACreate?.(customModel("workspace-a/pending-model"));
        await flush();
      });

      expect(container.textContent).not.toContain("workspace-a/pending-model");
      expect(onConnectionChange).not.toHaveBeenCalled();
      expect(toastSuccess).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("shows connected models read-only to non-admin workspace members", async () => {
    getWorkspaceModelCatalog.mockImplementation(async () => ({
      models: [gatewayCatalogModel()],
    }));
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: [customModel("deepseek/deepseek-v3.2")],
    }));
    const { container, root } = await renderCard(false);

    try {
      expect(container.textContent).toContain("Connected");
      expect(container.textContent).toContain("deepseek/deepseek-v3.2");
      expect(container.textContent).toContain("Ready through Your Gateway");
      expect(container.querySelector("input")).toBeNull();
      expect(container.querySelector('button[aria-label^="Remove "]')).toBeNull();
      expect(listConnections).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not expose a transient read-only summary before empty loads settle", async () => {
    let resolveCatalog: ((value: { models: WorkspaceModelCatalogModel[] }) => void) | undefined;
    let resolveCustomModels:
      | ((value: { models: WorkspaceGatewayCustomModel[] }) => void)
      | undefined;
    getWorkspaceModelCatalog.mockImplementation(
      async () =>
        await new Promise<{ models: WorkspaceModelCatalogModel[] }>((resolve) => {
          resolveCatalog = resolve;
        }),
    );
    listWorkspaceGatewayCustomModels.mockImplementation(
      async () =>
        await new Promise<{ models: WorkspaceGatewayCustomModel[] }>((resolve) => {
          resolveCustomModels = resolve;
        }),
    );
    const { container, root } = await renderCard(false);

    try {
      expect(container.textContent).toBe("");
      await act(async () => {
        resolveCatalog?.({ models: [] });
        resolveCustomModels?.({ models: [] });
        await flush();
      });
      expect(container.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("keeps connection controls separate from workspace-admin model controls", async () => {
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: [customModel("deepseek/deepseek-v3.2")],
    }));
    const { container, root } = await renderCard(
      true,
      mock(() => {}),
      false,
    );

    try {
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.textContent?.trim() === "Connect Vercel AI Gateway",
        ),
      ).toBe(true);
      expect(
        container.querySelector('input[aria-label="Vercel AI Gateway model slug"]'),
      ).toBeNull();
      expect(container.querySelector('button[aria-label^="Remove "]')).toBeNull();
      expect(listConnections).toHaveBeenCalledWith("workspace-a");
      expect(getWorkspaceModelCatalog).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("lets workspace admins curate models without connection-write authority", async () => {
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: [customModel("deepseek/deepseek-v3.2")],
    }));
    const { container, root } = await renderCard(
      false,
      mock(() => {}),
      true,
    );

    try {
      expect(container.querySelector('input[type="password"]')).toBeNull();
      expect(
        container.querySelector('input[aria-label="Vercel AI Gateway model slug"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="Remove deepseek/deepseek-v3.2"]'),
      ).not.toBeNull();
      expect(getWorkspaceModelCatalog).toHaveBeenCalledWith("workspace-a", {
        signal: expect.any(AbortSignal),
      });
      expect(listConnections).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("shows an unavailable state when a member cannot read Gateway readiness", async () => {
    getWorkspaceModelCatalog.mockImplementation(async () => {
      throw new Error("readiness unavailable");
    });
    const { container, root } = await renderCard(false);

    try {
      expect(container.textContent).toContain("Vercel AI Gateway");
      expect(container.textContent).toContain("Unavailable");
      expect(container.textContent).toContain("readiness unavailable");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not mislabel custom models as disconnected when readiness is unavailable", async () => {
    getWorkspaceModelCatalog.mockImplementation(async () => {
      throw new Error("readiness unavailable");
    });
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: [customModel("deepseek/deepseek-v3.2")],
    }));
    const { container, root } = await renderCard(false);

    try {
      expect(container.textContent).toContain("Gateway connection status unavailable");
      expect(container.textContent).not.toContain("Waiting for a Gateway connection");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("removes a custom slug by its stable row id", async () => {
    const model = customModel("xai/grok-4.1-fast");
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: deleteWorkspaceGatewayCustomModel.mock.calls.length > 0 ? [] : [model],
    }));
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      const remove = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove xai/grok-4.1-fast"]',
      );
      expect(remove).not.toBeNull();
      await act(async () => {
        remove!.click();
        await flush();
      });
      expect(deleteWorkspaceGatewayCustomModel).not.toHaveBeenCalled();
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      );
      expect(confirm).not.toBeUndefined();
      await act(async () => {
        confirm!.click();
        await flush();
      });

      expect(deleteWorkspaceGatewayCustomModel).toHaveBeenCalledWith("workspace-a", model.id, {
        expectedVersion: model.version,
        operationId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
        ),
      });
      expect(container.textContent).not.toContain("xai/grok-4.1-fast");
      expect(container.textContent).toContain("No custom model slugs yet");
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(
        container.querySelector('input[aria-label="Vercel AI Gateway model slug"]'),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("retries a lost delete response with the same operation id", async () => {
    const model = customModel("xai/grok-4.1-fast");
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: [model],
    }));
    const operationIds: string[] = [];
    deleteWorkspaceGatewayCustomModel.mockImplementation(
      async (_workspaceId, _customModelId, request) => {
        operationIds.push(request.operationId);
        if (operationIds.length === 1) {
          throw new Error("response lost after delete commit");
        }
      },
    );
    const { container, root } = await renderCard();

    try {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`button[aria-label="Remove ${model.upstreamModelId}"]`)!
          .click();
        await flush();
      });
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      )!;
      await act(async () => {
        confirm.click();
        await flush();
      });

      expect(deleteWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(2);
      expect(operationIds[0]).toBe(operationIds[1]);
      expect(container.textContent).not.toContain(model.upstreamModelId);
      expect(toastSuccess).toHaveBeenCalledWith("Gateway model removed");
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("treats a refreshed-absent model as removed after both delete responses are lost", async () => {
    const model = customModel("xai/grok-4.1-fast");
    let reads = 0;
    listWorkspaceGatewayCustomModels.mockImplementation(async () => {
      reads += 1;
      return { models: reads === 1 ? [model] : [] };
    });
    deleteWorkspaceGatewayCustomModel.mockImplementation(async () => {
      throw new Error("response lost after delete commit");
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`button[aria-label="Remove ${model.upstreamModelId}"]`)!
          .click();
        await flush();
      });
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      )!;
      await act(async () => {
        confirm.click();
        await flush();
      });

      expect(deleteWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(2);
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain(model.upstreamModelId);
      expect(container.textContent).toContain("No custom model slugs yet");
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Gateway model removed");
      expect(toastError).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(
        container.querySelector('input[aria-label="Vercel AI Gateway model slug"]'),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not report removal when the same slug was recreated during reconciliation", async () => {
    const model = customModel("xai/grok-4.1-fast");
    const replacement = customModel(model.upstreamModelId);
    let reads = 0;
    listWorkspaceGatewayCustomModels.mockImplementation(async () => {
      reads += 1;
      return { models: reads === 1 ? [model] : [replacement] };
    });
    deleteWorkspaceGatewayCustomModel.mockImplementation(async (_workspaceId, customModelId) => {
      if (customModelId === model.id) {
        throw new Error("response lost after delete commit");
      }
    });
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderCard(true, onConnectionChange);

    try {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`button[aria-label="Remove ${model.upstreamModelId}"]`)!
          .click();
        await flush();
      });
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      )!;
      await act(async () => {
        confirm.click();
        await flush();
      });

      expect(deleteWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(2);
      expect(deleteWorkspaceGatewayCustomModel.mock.calls[0]?.[1]).toBe(model.id);
      expect(deleteWorkspaceGatewayCustomModel.mock.calls[1]?.[1]).toBe(model.id);
      expect(container.textContent).toContain(replacement.upstreamModelId);
      expect(onConnectionChange).not.toHaveBeenCalled();
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(toastError).toHaveBeenCalledWith("Couldn't confirm Gateway model removal", {
        description: "response lost after delete commit",
      });
      expect(
        [...document.querySelectorAll<HTMLButtonElement>("button")].some(
          (button) => button.textContent?.trim() === "Remove model",
        ),
      ).toBe(true);

      const retry = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      )!;
      await act(async () => {
        retry.click();
        await flush();
      });

      expect(deleteWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(3);
      expect(deleteWorkspaceGatewayCustomModel.mock.calls[2]?.[1]).toBe(replacement.id);
      expect(container.textContent).not.toContain(replacement.upstreamModelId);
      expect(container.textContent).toContain("No custom model slugs yet");
      expect(onConnectionChange).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith("Gateway model removed");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not present a failed custom-model read as empty and offers an in-page retry", async () => {
    const recovered = customModel("recovered/provider-model");
    let reads = 0;
    listWorkspaceGatewayCustomModels.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) throw new Error("catalog unavailable");
      return { models: [recovered] };
    });
    const { container, root } = await renderCard();

    try {
      expect(container.textContent).toContain("catalog unavailable");
      expect(container.textContent).toContain("Unavailable");
      expect(container.textContent).not.toContain("No custom model slugs yet");
      const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Try again",
      );
      expect(retry).not.toBeUndefined();
      await act(async () => {
        retry!.click();
        await flush();
      });
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain(recovered.upstreamModelId);
      expect(container.textContent).not.toContain("catalog unavailable");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("recovers an unavailable initial state from the successful create response", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    listWorkspaceGatewayCustomModels.mockImplementation(async () => {
      throw new Error("catalog unavailable");
    });
    createWorkspaceGatewayCustomModel.mockImplementation(async () => created);
    const { container, root } = await renderCard();

    try {
      expect(container.textContent).toContain("catalog unavailable");
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(container.textContent).toContain(created.upstreamModelId);
      expect(container.textContent).not.toContain("catalog unavailable");
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("ignores an older custom-model read after a successful add", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    let resolveInitialRead:
      | ((value: { models: WorkspaceGatewayCustomModel[] }) => void)
      | undefined;
    listWorkspaceGatewayCustomModels.mockImplementation(async () => {
      return await new Promise<{ models: WorkspaceGatewayCustomModel[] }>((resolve) => {
        resolveInitialRead = resolve;
      });
    });
    createWorkspaceGatewayCustomModel.mockImplementation(async () => created);
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });
      expect(container.textContent).toContain(created.upstreamModelId);

      await act(async () => {
        resolveInitialRead?.({ models: [] });
        await flush();
      });
      expect(container.textContent).toContain(created.upstreamModelId);
      expect(container.textContent).not.toContain("No custom model slugs yet");
      expect(listWorkspaceGatewayCustomModels).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("retries a lost create response with the same operation id", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    const operationIds: string[] = [];
    createWorkspaceGatewayCustomModel.mockImplementation(async (_workspaceId, request) => {
      operationIds.push(request.operationId);
      if (operationIds.length === 1) throw new Error("response lost after create commit");
      return created;
    });
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(createWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(2);
      expect(operationIds[0]).toBe(operationIds[1]);
      expect(container.textContent).toContain(created.upstreamModelId);
      expect(input.value).toBe("");
      expect(toastSuccess).toHaveBeenCalledWith("Gateway model added", expect.any(Object));
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("reconciles two lost create responses and mints a new operation after remove and re-add", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    const replacement = customModel(created.upstreamModelId);
    let activeModels: WorkspaceGatewayCustomModel[] = [];
    const operationIds: string[] = [];
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({ models: activeModels }));
    createWorkspaceGatewayCustomModel.mockImplementation(async (_workspaceId, request) => {
      operationIds.push(request.operationId);
      if (operationIds.length <= 2) {
        activeModels = [created];
        throw new Error("response lost after create commit");
      }
      activeModels = [replacement];
      return replacement;
    });
    deleteWorkspaceGatewayCustomModel.mockImplementation(async () => {
      activeModels = [];
    });
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(operationIds).toHaveLength(2);
      expect(operationIds[0]).toBe(operationIds[1]);
      expect(input.value).toBe("");
      expect(container.textContent).toContain(created.upstreamModelId);
      expect(toastSuccess).toHaveBeenCalledWith("Gateway model added", expect.any(Object));
      expect(toastError).not.toHaveBeenCalled();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `button[aria-label="Remove ${created.upstreamModelId}"]`,
          )!
          .click();
        await flush();
      });
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      )!;
      await act(async () => {
        confirm.click();
        await flush();
      });

      await setInputValue(input, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(operationIds).toHaveLength(3);
      expect(operationIds[2]).not.toBe(operationIds[0]);
      expect(container.textContent).toContain(replacement.upstreamModelId);
      expect(input.value).toBe("");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("blocks Enter and disables the slug input while an add is pending", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    let resolveCreate: ((model: WorkspaceGatewayCustomModel) => void) | undefined;
    createWorkspaceGatewayCustomModel.mockImplementation(
      async () =>
        await new Promise<WorkspaceGatewayCustomModel>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: createWorkspaceGatewayCustomModel.mock.calls.length > 0 ? [created] : [],
    }));
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });
      expect(input.disabled).toBe(true);
      await pressEnter(input);
      expect(createWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveCreate?.(created);
        await flush();
      });
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(input.className).toContain("font-og-mono");
      expect(input.className).toContain("pointer-coarse:text-base");
      expect(input.className).not.toContain("lg:text-xs");
      expect(input.className).not.toContain("pointer-fine:text-xs");
      expect(input.className).not.toContain("lg:pointer-coarse:text-base");
      expect(input.className).not.toContain("sm:text-xs");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("preserves the slug and restores input focus when an add fails", async () => {
    createWorkspaceGatewayCustomModel.mockImplementation(async () => {
      throw new Error("fixture create failed");
    });
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, "anthropic/claude-sonnet-4.6");
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(input.disabled).toBe(false);
      expect(input.value).toBe("anthropic/claude-sonnet-4.6");
      expect(document.activeElement).toBe(input);
      expect(createWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(2);
      expect(createWorkspaceGatewayCustomModel.mock.calls[0]?.[1].operationId).toBe(
        createWorkspaceGatewayCustomModel.mock.calls[1]?.[1].operationId,
      );
      expect(toastError).toHaveBeenCalledWith(
        "Couldn't confirm Gateway model add",
        expect.any(Object),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not steal deliberately moved focus after a deferred add succeeds", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    const pendingCreate = deferred<WorkspaceGatewayCustomModel>();
    createWorkspaceGatewayCustomModel.mockImplementation(async () => await pendingCreate.promise);
    const outside = document.createElement("button");
    outside.textContent = "Outside add workflow";
    document.body.append(outside);
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, created.upstreamModelId);
      input.focus();
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });
      outside.focus();

      await act(async () => {
        pendingCreate.resolve(created);
        await flush();
      });

      expect(document.activeElement).toBe(outside);
      expect(input.value).toBe("");
      expect(container.textContent).toContain(created.upstreamModelId);
    } finally {
      outside.remove();
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("does not steal deliberately moved focus after both deferred add attempts fail", async () => {
    const firstAttempt = deferred<WorkspaceGatewayCustomModel>();
    const secondAttempt = deferred<WorkspaceGatewayCustomModel>();
    createWorkspaceGatewayCustomModel.mockImplementation(async () =>
      createWorkspaceGatewayCustomModel.mock.calls.length === 1
        ? await firstAttempt.promise
        : await secondAttempt.promise,
    );
    const outside = document.createElement("button");
    outside.textContent = "Outside add workflow";
    document.body.append(outside);
    const { container, root } = await renderCard();

    try {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Vercel AI Gateway model slug"]',
      )!;
      await setInputValue(input, "anthropic/claude-sonnet-4.6");
      input.focus();
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });
      outside.focus();

      await act(async () => {
        firstAttempt.reject(new Error("first deferred failure"));
        await flush();
      });
      expect(createWorkspaceGatewayCustomModel).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(outside);

      await act(async () => {
        secondAttempt.reject(new Error("second deferred failure"));
        await flush();
      });

      expect(document.activeElement).toBe(outside);
      expect(input.value).toBe("anthropic/claude-sonnet-4.6");
      expect(input.disabled).toBe(false);
      expect(toastError).toHaveBeenCalledWith(
        "Couldn't confirm Gateway model add",
        expect.any(Object),
      );
    } finally {
      outside.remove();
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("restores removal focus to the next stable model action", async () => {
    const first = customModel("anthropic/claude-sonnet-4.6");
    const second = customModel("xai/grok-4.1-fast");
    listWorkspaceGatewayCustomModels.mockImplementation(async () => ({
      models: deleteWorkspaceGatewayCustomModel.mock.calls.length > 0 ? [second] : [first, second],
    }));
    const { container, root } = await renderCard();

    try {
      const removeFirst = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Remove ${first.upstreamModelId}"]`,
      )!;
      expect(removeFirst.className).toContain("size-11");
      await act(async () => {
        removeFirst.click();
        await flush();
      });
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Remove model",
      )!;
      await act(async () => {
        confirm.click();
        await flush();
      });

      expect(document.activeElement).toBe(
        container.querySelector(`button[aria-label="Remove ${second.upstreamModelId}"]`),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("supports workspace OpenRouter as a peer connection and custom-model provider", async () => {
    const created = customModel("anthropic/claude-sonnet-4.6");
    createConnection.mockImplementation(async (_workspaceId, request) => {
      if (createConnection.mock.calls.length === 1) {
        throw new Error("response lost after OpenRouter commit");
      }
      return openRouterConnection("active", { metadata: request.metadata });
    });
    createWorkspaceOpenRouterCustomModel.mockImplementation(async () => created);
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderOpenRouterCard(true, onConnectionChange);

    try {
      expect(container.textContent).toContain("OpenRouter");
      expect(container.textContent).toContain("Your OpenRouter account");
      expect(container.textContent).toContain(
        "Deployment-provided OpenRouter models remain separate",
      );

      await connectWithKey(container, "OpenRouter", "workspace-openrouter-key");

      expect(createConnection).toHaveBeenCalledWith("workspace-a", {
        providerDomain: "openrouter.ai",
        kind: "api_key",
        subjectId: null,
        credential: { apiKey: "workspace-openrouter-key" },
        grantedScopes: [],
        metadata: {
          credentialRole: "openrouter",
          credentialLabel: "OpenRouter",
        },
        operationId: expect.any(String),
      });
      expect(createConnection).toHaveBeenCalledTimes(2);
      expect(createConnection.mock.calls[1]?.[1].operationId).toBe(
        createConnection.mock.calls[0]?.[1].operationId,
      );
      expect(container.textContent).toContain("Connected");
      expect(toastSuccess).toHaveBeenCalledWith("OpenRouter connected");

      const modelInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="OpenRouter model slug"]',
      )!;
      await setInputValue(modelInput, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(createWorkspaceOpenRouterCustomModel).toHaveBeenCalledWith("workspace-a", {
        operationId: expect.any(String),
        upstreamModelId: created.upstreamModelId,
      });
      expect(createWorkspaceGatewayCustomModel).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Ready through workspace OpenRouter");
      expect(toastSuccess).toHaveBeenCalledWith("OpenRouter model added", expect.any(Object));
      expect(onConnectionChange).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("reads workspace OpenRouter readiness without conflating deployment OpenRouter", async () => {
    getWorkspaceModelCatalog.mockImplementation(async () => ({
      models: [
        {
          ...openRouterCatalogModel(),
          provider: "openrouter",
          id: "openrouter/deployment-model:free",
        },
        openRouterCatalogModel(),
      ],
    }));
    listWorkspaceOpenRouterCustomModels.mockImplementation(async () => ({
      models: [customModel("deepseek/deepseek-v3.2")],
    }));
    const { container, root } = await renderOpenRouterCard(false);

    try {
      expect(container.textContent).toContain("Connected");
      expect(container.textContent).toContain("Ready through workspace OpenRouter");
      expect(container.querySelector("input")).toBeNull();
      expect(listConnections).not.toHaveBeenCalled();
      expect(listWorkspaceGatewayCustomModels).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
  test("supports workspace Opper as a peer connection and custom-model provider", async () => {
    const created = customModel("aws/claude-sonnet-4-6-eu");
    createConnection.mockImplementation(async (_workspaceId, request) =>
      opperConnection("active", { metadata: request.metadata }),
    );
    createWorkspaceOpperCustomModel.mockImplementation(async () => created);
    const onConnectionChange = mock(() => {});
    const { container, root } = await renderOpperCard(true, onConnectionChange);

    try {
      expect(container.textContent).toContain("Opper");
      expect(container.textContent).toContain("Your Opper account");
      expect(container.textContent).toContain("Deployment-provided Opper models remain separate");

      await connectWithKey(container, "Opper", "workspace-opper-key");

      expect(createConnection).toHaveBeenCalledWith("workspace-a", {
        providerDomain: "api.opper.ai",
        kind: "api_key",
        subjectId: null,
        credential: { apiKey: "workspace-opper-key" },
        grantedScopes: [],
        metadata: {
          credentialRole: "opper",
          credentialLabel: "Opper",
        },
        operationId: expect.any(String),
      });
      expect(container.textContent).toContain("Connected");
      expect(toastSuccess).toHaveBeenCalledWith("Opper connected");

      const modelInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Opper model id"]',
      )!;
      await setInputValue(modelInput, created.upstreamModelId);
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent?.includes("Add model"))
          ?.click();
        await flush();
      });

      expect(createWorkspaceOpperCustomModel).toHaveBeenCalledWith("workspace-a", {
        operationId: expect.any(String),
        upstreamModelId: created.upstreamModelId,
      });
      expect(createWorkspaceOpenRouterCustomModel).not.toHaveBeenCalled();
      expect(createWorkspaceGatewayCustomModel).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Ready through workspace Opper");
      expect(toastSuccess).toHaveBeenCalledWith("Opper model added", expect.any(Object));
      expect(onConnectionChange).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("reads workspace Opper readiness without conflating deployment Opper", async () => {
    getWorkspaceModelCatalog.mockImplementation(async () => ({
      models: [
        {
          ...opperCatalogModel(),
          provider: "opper",
          id: "opper/vertexai/gemini-3.8-flash-eu",
        },
        opperCatalogModel(),
      ],
    }));
    listWorkspaceOpperCustomModels.mockImplementation(async () => ({
      models: [customModel("aws/claude-sonnet-4-6-eu")],
    }));
    const { container, root } = await renderOpperCard(false);

    try {
      expect(container.textContent).toContain("Connected");
      expect(container.textContent).toContain("Ready through workspace Opper");
      expect(container.querySelector("input")).toBeNull();
      expect(listConnections).not.toHaveBeenCalled();
      expect(listWorkspaceOpenRouterCustomModels).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
