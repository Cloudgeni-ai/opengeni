import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { ChatClient } from "@opengeni/sdk";
import type { EntraSsoConnection } from "@opengeni/contracts/entra-sso";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { act } from "react";
import { createRoot } from "react-dom/client";
import * as SonnerPackage from "sonner";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const toastError = mock((_message: string) => undefined);
mock.module("sonner", () => ({
  ...SonnerPackage,
  toast: Object.assign(
    mock((_message: string) => undefined),
    { success: mock(() => undefined), error: toastError },
  ),
}));
const { EntraSsoSection } = await import("./entra-sso-section");
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const organizationId = "11111111-1111-4111-8111-111111111111";
const connected: EntraSsoConnection = {
  tenantId: "017dcee4-abab-4d45-9546-a26f65d15431",
  tenantName: "Contoso",
  verifiedDomains: ["contoso.com", "fabrikam.com"],
  domains: ["contoso.com"],
  enabled: true,
  requireSso: false,
  emergencyOwner: null,
  connectedBy: "alex@contoso.com",
  connectedAt: "2026-11-30T10:00:00Z",
  userCount: 2,
  revision: 4,
};
let requests: Array<{ method: string; path: string; body?: unknown }> = [];
let connection: EntraSsoConnection | null = null;
let available = true;
const client = {
  async requestJson(method: string, path: string, body?: unknown) {
    requests.push({ method, path, body });
    if (method === "GET") return { available, connection };
    if (method === "PATCH") {
      connection = { ...connection!, ...(body as object), revision: connection!.revision + 1 };
      return { connection, endedSessions: 0 };
    }
    return { url: "https://login.microsoftonline.com/organizations/v2.0/adminconsent" };
  },
} as unknown as ChatClient<OpenGeniBrowserClient>;

async function mount(isOwner: boolean) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    createRoot(host).render(
      <EntraSsoSection client={client} organizationId={organizationId} isOwner={isOwner} />,
    );
  });
  await act(async () => undefined);
  return host;
}

function control(host: HTMLElement, label: string) {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label || button.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`no ${label}`);
  return found;
}

beforeEach(() => {
  document.body.replaceChildren();
  requests = [];
  connection = null;
  available = true;
  toastError.mockClear();
});

test("hidden when this server has no Microsoft sign-in app", async () => {
  available = false;
  const host = await mount(true);
  expect(host.textContent).toBe("");
});

test("an admin connects Entra from one button", async () => {
  const host = await mount(false);
  expect(host.textContent).toContain("Microsoft Entra ID");
  expect(requests[0]).toMatchObject({
    method: "GET",
    path: `/v1/organizations/${organizationId}/sso/microsoft`,
  });
  expect(control(host, "Connect").disabled).toBe(false);
});

test("an admin can turn single sign-on off, but only an owner turns Require SSO on", async () => {
  connection = connected;
  const admin = await mount(false);
  expect(admin.textContent).toContain("Connected to Contoso by alex@contoso.com.");
  expect(control(admin, "Require SSO").disabled).toBe(true);
  await act(async () => control(admin, "Single sign-on").click());
  expect(requests.at(-1)).toMatchObject({
    method: "PATCH",
    body: { enabled: false, expectedRevision: 4 },
  });
});

test("while Require SSO is on, an admin who isn't an owner can't change anything", async () => {
  connection = { ...connected, requireSso: true, emergencyOwner: "user:owner" };
  const host = await mount(false);
  for (const label of ["Disconnect", "Single sign-on", "Require SSO", "Refresh from Entra"]) {
    expect(control(host, label).disabled).toBe(true);
  }
  const owner = await mount(true);
  expect(control(owner, "Require SSO").disabled).toBe(false);
});
