import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OpenGeniApiError } from "@opengeni/sdk";

GlobalRegistrator.register();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const reactApi = await import("@opengeni/react");
const router = await import("@tanstack/react-router");
const sonner = await import("sonner");
const { buildMockState } = await import("@/dev/secrets-mock/fixtures");
const state = buildMockState("create-test");
const vault = state.vaults.find((each) => each.source === "protonpass")!;
const created = { ...state.items[0]!, id: "new-item", name: "Example", vaultId: vault.id };
const createItem = mock(async () => created);
const refresh = mock(async (): Promise<void> => undefined);
const refreshItems = mock(async () => undefined);
const navigate = mock(() => undefined);
const warning = mock(() => 1);
const success = mock(() => 1);
const api = { createItem, getVaultProviderCatalog: async () => ({ connections: [] }) };
const context = {
  accessContext: {
    subjectId: "human",
    workspaceGrants: [{ workspaceId: state.workspaceId, permissions: ["workspace:admin"] }],
    accountGrants: [],
  },
  workspaces: [],
};

mock.module("@opengeni/react", () => ({
  ...reactApi,
  useVaults: () => ({ api, vaults: [shownVault], refresh, loading: false, error: null }),
  useVault: () => ({ vault: null, refresh, loading: false, error: null }),
  useVaultItems: () => ({ items: [], refresh: refreshItems, loading: false, error: null }),
}));
mock.module("@tanstack/react-router", () => ({ ...router, useNavigate: () => navigate }));
mock.module("sonner", () => ({ ...sonner, toast: { ...sonner.toast, warning, success } }));
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
const { SecretsRoute } = await import("./secrets");
const { RouterFrame } = await import("@/lib/list-search-test-router");

let shownVault = vault;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  shownVault = vault;
  createItem.mockReset().mockImplementation(async () => created);
  refresh.mockReset().mockImplementation(async () => undefined);
  refreshItems.mockClear();
  navigate.mockClear();
  warning.mockClear();
  success.mockClear();
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
});
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

function failure(code: string, details: Record<string, unknown> = {}) {
  return new OpenGeniApiError(
    503,
    JSON.stringify({ error: code, message: "Provider result", details }),
    { mutation: true },
  );
}

async function renderEditor() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <RouterFrame>
        <SecretsRoute
          workspaceId={state.workspaceId}
          vaultId={vault.id}
          view="new-item"
          type="note"
        />
      </RouterFrame>,
    ),
  );
  const name = host.querySelector<HTMLInputElement>('input:not([type="hidden"])')!;
  const note = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      name,
      "Example",
    );
    name.dispatchEvent(new Event("input", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      note,
      "Synthetic note",
    );
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const form = host.querySelector("form")!;
  return async () =>
    act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

for (const sync of ["failed", "ok"]) {
  test(`confirmed create not listed (sync ${sync}) leaves the editor and never resubmits`, async () => {
    createItem.mockImplementation(async () => {
      throw failure("provider_inventory_incomplete", {
        saved: true,
        vaultId: vault.id,
        itemName: "Example",
        sync,
      });
    });
    const submit = await renderEditor();
    await submit();
    // Keep the actual editor mounted until navigation commits: neither a click
    // nor a keyboard form submit may issue another create during that interval.
    await submit();
    expect(createItem).toHaveBeenCalledTimes(1);
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    expect(host.textContent).not.toContain("Try again in a moment");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({
      to: "/workspaces/$workspaceId/secrets/$vaultId",
      params: { workspaceId: state.workspaceId, vaultId: vault.id },
      search: {},
    });
    expect(warning).toHaveBeenCalledWith(
      "Saved Example",
      expect.objectContaining({
        description: `It will appear in ${vault.name} after the next successful sync. Don't save it again.`,
        duration: Infinity,
        closeButton: true,
      }),
    );
    expect(success).not.toHaveBeenCalled();
    await act(async () =>
      root.render(
        <RouterFrame>
          <SecretsRoute workspaceId={state.workspaceId} vaultId={vault.id} />
        </RouterFrame>,
      ),
    );
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe(vault.name);
    expect(refreshItems).toHaveBeenCalled();
  });
}

test("confirmed save leaves even while the vault refresh has not finished", async () => {
  let finishRefresh!: () => void;
  refresh.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finishRefresh = resolve;
      }),
  );
  createItem.mockImplementation(async () => {
    throw failure("provider_inventory_incomplete", { saved: true });
  });
  const submit = await renderEditor();
  await submit();
  await submit();
  expect(createItem).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledTimes(1);
  await act(async () => finishRefresh());
});

for (const code of [
  "provider_inventory_incomplete",
  "provider_unavailable",
  "provider_outcome_unknown",
]) {
  test(`${code} without confirmed save keeps its guidance and can be retried`, async () => {
    createItem.mockImplementation(async () => {
      throw failure(code, { saved: false });
    });
    const submit = await renderEditor();
    await submit();
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    if (code === "provider_outcome_unknown") {
      expect(host.textContent).toContain(
        "Check there before you try again, so nothing is saved twice.",
      );
    } else {
      expect(host.textContent).toContain("Try again in a moment.");
    }
    await submit();
    expect(createItem).toHaveBeenCalledTimes(2);
    expect(navigate).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });
}

test("an ordinary created item still opens its detail and cannot be submitted twice", async () => {
  const submit = await renderEditor();
  await submit();
  await submit();
  expect(createItem).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith({
    to: "/workspaces/$workspaceId/secrets/$vaultId/$itemId",
    params: { workspaceId: state.workspaceId, vaultId: vault.id, itemId: created.id },
    search: {},
  });
  expect(success).toHaveBeenCalledWith("Saved Example");
  expect(warning).not.toHaveBeenCalled();
});

test("two submits in the same render dispatch only one in-flight create", async () => {
  let finishCreate!: (value: typeof created) => void;
  createItem.mockImplementation(
    () =>
      new Promise((resolve) => {
        finishCreate = resolve;
      }),
  );
  const submit = await renderEditor();
  const form = host.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(createItem).toHaveBeenCalledTimes(1);
  await act(async () => finishCreate(created));
  await submit();
  expect(createItem).toHaveBeenCalledTimes(1);
});

test("an ordinary failure can be corrected and saved", async () => {
  createItem.mockRejectedValueOnce(failure("provider_unavailable"));
  const submit = await renderEditor();
  await submit();
  await submit();
  expect(createItem).toHaveBeenCalledTimes(2);
  expect(success).toHaveBeenCalledWith("Saved Example");
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
});

test("a new SSH key can ask Opengeni to generate its key pair", async () => {
  await renderSshKeyEditor(vault);
  await type("Name", "Deploy key");
  const generate = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Generate key pair",
  )!;
  expect(generate).toBeDefined();
  await act(async () => generate.click());
  expect(generate.getAttribute("aria-pressed")).toBe("true");
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(createItem).toHaveBeenCalledTimes(1);
  const request = (createItem.mock.calls[0] as unknown[])[1] as {
    type: string;
    fields: Array<Record<string, unknown>>;
  };
  expect(request.type).toBe("ssh_key");
  const privateKey = request.fields.find((field) => field.name === "private key");
  expect(privateKey).toMatchObject({ generateKey: { algorithm: "ed25519" } });
  expect(privateKey!.value).toBeUndefined();
  // The public key and fingerprint are derived, never sent from the form.
  expect(request.fields.some((field) => field.name === "fingerprint" && field.value)).toBe(false);
});

test("1Password and Proton Pass are not asked for an SSH key's public key", async () => {
  for (const [source, asked] of [
    ["opengeni", true],
    ["onepassword", false],
    ["protonpass", false],
  ] as const) {
    await renderSshKeyEditor(state.vaults.find((each) => each.source === source)!);
    expect([source, Boolean(input("Public key"))]).toEqual([source, asked]);
    await act(async () => root.unmount());
    host.remove();
  }

  await renderSshKeyEditor(vault);
  await type("Name", "Deploy key");
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "Add field")!
      .click(),
  );
  await type("Field name", "Public key");
  await type("Public key value", "ssh-ed25519 AAAA");
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(createItem).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Proton Pass fills this in from the private key.");
});

async function renderSshKeyEditor(target: typeof vault) {
  shownVault = target;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <RouterFrame>
        <SecretsRoute
          workspaceId={state.workspaceId}
          vaultId={target.id}
          view="new-item"
          type="ssh_key"
        />
      </RouterFrame>,
    ),
  );
}

function input(label: string): HTMLInputElement | null {
  const found = [...host.querySelectorAll("label")].find((each) =>
    each.textContent!.trim().startsWith(label),
  );
  return found ? host.querySelector<HTMLInputElement>(`[id="${found.htmlFor}"]`) : null;
}

async function type(label: string, value: string) {
  const target = input(label)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("only an Opengeni vault asks for an expiry date", async () => {
  await renderEditor();
  expect(host.textContent).toContain("Add field");
  expect(host.querySelector('input[type="date"]')).toBeNull();
  await act(async () => root.unmount());
  host.remove();
  shownVault = { ...vault, source: "opengeni" };
  await renderEditor();
  expect(host.querySelector('input[type="date"]')).not.toBeNull();
});
