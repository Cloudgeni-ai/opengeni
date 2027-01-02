import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OPENGENI_API_CONTRACT_REVISION } from "@opengeni/sdk";
import { act } from "react";
import type { Root } from "react-dom/client";

const REVISION = "VITE_OPENGENI_DEPLOYMENT_REVISION";
const previousRevision = process.env[REVISION];
const originalFetch = globalThis.fetch;
let api: typeof import("./api");
let root: Root;
let server = "new";
let stalled: ReadableStreamDefaultController<Uint8Array> | undefined;

const notice = () => document.getElementById("opengeni-api-update-notice");

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  process.env[REVISION] = "old";
  // Its own copy of the module, which reads the page's build once.
  const path = "./api?deployment-notice";
  api = (await import(path)) as typeof import("./api");
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) =>
    String(input).endsWith("/v1/config/client")
      ? Response.json({
          apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
          deploymentRevision: server,
        })
      : new Response(
          new ReadableStream({
            start(controller) {
              stalled = controller;
            },
          }),
        )) as typeof fetch;
  // An unsent message keeps this tab from reloading by itself.
  const { useBrowserAccountBridgeBlocker } =
    await import("@opengeni/react/app/lib/browser-account-bridge");
  const { createRoot } = await import("react-dom/client");
  function Draft() {
    useBrowserAccountBridgeBlocker("draft", () => ({ id: "draft" }) as never);
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Draft />));
});

beforeEach(() => {
  server = "new";
  sessionStorage.clear();
  notice()?.remove();
});

afterAll(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  if (previousRevision === undefined) delete process.env[REVISION];
  else process.env[REVISION] = previousRevision;
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  await GlobalRegistrator.unregister();
});

test("the notice doesn't wait for a stalled read", async () => {
  api.configureManagedActorEpoch(null);
  const read = await api.managedActorFetch("http://localhost/v1/slow", { method: "GET" });
  const check = api.checkDeploymentRevision(new AbortController().signal);
  try {
    await Bun.sleep(10);
    expect(notice()?.textContent).toBe("Opengeni updated.Reload");
  } finally {
    stalled!.close();
    await read.text();
    await check;
  }
});

test("the notice goes away when the server answers with this page's build", async () => {
  await api.checkDeploymentRevision(new AbortController().signal);
  expect(notice()).not.toBeNull();
  server = "old";
  await api.checkDeploymentRevision(new AbortController().signal);
  expect(notice()).toBeNull();
});

test("Reload counts as this tab's reload, so the same old build doesn't ask again", async () => {
  await api.checkDeploymentRevision(new AbortController().signal);
  const reload = window.location.reload;
  window.location.reload = () => undefined;
  try {
    notice()!.querySelector("button")!.click();
  } finally {
    window.location.reload = reload;
  }
  expect(sessionStorage.getItem("opengeni.reloadForRevision:new")).toBe("old");
  notice()!.remove();
  await api.checkDeploymentRevision(new AbortController().signal);
  expect(notice()).toBeNull();
});
