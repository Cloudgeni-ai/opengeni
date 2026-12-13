import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const workspaceId = "22222222-2222-4222-8222-222222222222";
const issuer = "https://app.opengeni.example/v1/organizations/acme/identity";
const timestamp = "2026-12-10T10:00:00.000Z";

function identities(overrides: Record<string, unknown> = {}) {
  return {
    issuer,
    jwksUri: `${issuer}/jwks.json`,
    subject: `workspace:${workspaceId}`,
    issuerReady: true,
    awsExternalIdEnabled: false,
    aws: null,
    azure: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "33333333-3333-4333-8333-333333333333",
      subscriptionId: null,
      enabled: true,
      audience: "api://AzureADTokenExchange",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    gcp: null,
    ...overrides,
  };
}

const calls: { method: string; path: string; body?: unknown }[] = [];
let current = identities();
let verify: { ok: boolean; message: string | null; brief?: string | null } = {
  ok: true,
  message: null,
};
let denied = false;
// A refusal the next write gets, such as the issuer key only an
// organization admin may create.
let refusal: Error | null = null;
// What a POST that adds an identity returns, when a test sets it.
let created: unknown = null;

const client = {
  requestJson: mock(async (method: string, path: string, body?: unknown): Promise<unknown> => {
    calls.push({ method, path, body });
    if (denied) throw apiError(403, "Workspace admin required");
    if (refusal && method !== "GET") throw refusal;
    if (method === "GET") return current;
    // Like the server: a write for a version that is no longer saved is refused.
    const expected = (body as { expectedUpdatedAt?: string | null } | undefined)?.expectedUpdatedAt;
    const cloud = /\/cloud-identities\/(aws|azure|gcp)$/u.exec(path)?.[1] as
      | "aws"
      | "azure"
      | "gcp"
      | undefined;
    const saved = (current[cloud!] as { updatedAt?: string } | null)?.updatedAt ?? null;
    // The write a test set up commits; later reads see what `current` says.
    if (method === "POST" && cloud && created) return created;
    const listed = (current as { identities?: { cloud: string }[] }).identities ?? [];
    if (method === "POST" && cloud && expected === null && listed.some((i) => i.cloud === cloud)) {
      throw apiError(409, "The workspace's Azure identity changed meanwhile. Read it again.", {
        code: "cloud_identity_changed",
      });
    }
    if ((method === "PUT" || method === "DELETE") && expected !== undefined && saved !== expected) {
      throw apiError(409, "The workspace's AWS role changed meanwhile. Read it again.", {
        code: "cloud_identity_changed",
      });
    }
    if (method === "DELETE" && cloud) {
      current = identities({ [cloud]: null });
      return undefined;
    }
    if (method === "PUT" && path.endsWith("/cloud-identities/aws")) {
      const request = body as { roleArn: string; region: string | null; enabled?: boolean };
      current = identities({
        aws: {
          workspaceId,
          // The server trims what it saves.
          roleArn: request.roleArn.trim(),
          externalId: "external",
          region: request.region,
          durationSeconds: null,
          enabled: true,
          createdAt: timestamp,
          updatedAt: "2026-12-10T11:00:00.000Z",
          federation: "web_identity",
          audience: "sts.amazonaws.com",
        },
      });
      return current;
    }
    if (method === "PUT" && path.endsWith("/cloud-identities/azure")) {
      const request = body as {
        tenantId: string;
        clientId: string;
        subscriptionId: string | null;
        enabled?: boolean;
      };
      current = identities({
        azure: {
          ...(current.azure as Record<string, unknown>),
          tenantId: request.tenantId.trim(),
          clientId: request.clientId.trim(),
          subscriptionId: request.subscriptionId,
          // Omitted keeps what the server has.
          enabled: request.enabled ?? (current.azure as { enabled: boolean }).enabled,
        },
      });
      return current;
    }
    if (method === "POST" && path.endsWith("/verify")) return verify;
    if (/\/cloud-identities\/(aws|azure|gcp)(\/[0-9a-f-]{36})?$/u.test(path)) return current;
    throw new Error(`unexpected ${method} ${path}`);
  }),
};

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { CloudIdentitiesSettings } = await import("./cloud-identities-page");
const { OpenGeniApiError } = await import("@opengeni/sdk");

function apiError(status: number, message: string, details?: Record<string, unknown>) {
  return new OpenGeniApiError(
    status,
    JSON.stringify({
      error: { message, requestId: "7f1c2d4e-0000-4000-8000-000000000001", details },
    }),
    { mutation: false },
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    const props = (
      input as unknown as Record<
        string,
        { onChange?: (event: { target: HTMLInputElement }) => void }
      >
    )[reactPropsKey ?? ""];
    props?.onChange?.({ target: input });
  });
}

function submitButton(root: ParentNode): HTMLButtonElement {
  const match = root.querySelector('button[type="submit"]');
  if (!(match instanceof HTMLButtonElement)) throw new Error("Missing submit button");
  return match;
}

afterAll(() => {
  GlobalRegistrator.unregister();
});

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  calls.length = 0;
  current = identities();
  verify = { ok: true, message: null };
  denied = false;
  refusal = null;
  created = null;
});

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => root.render(node));
  await flush();
  return container;
}

describe("Settings > Cloud identities", () => {
  test("lists each cloud as its own section, and Add on an empty one opens its setup", async () => {
    const opened: unknown[] = [];
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        onOpen={(cloud) => opened.push(cloud)}
      />,
    );
    const text = view.textContent ?? "";
    const headings = Array.from(view.querySelectorAll("h2")).map((heading) => heading.textContent);
    expect(headings).toEqual(["AWS identities", "Azure identities", "Google Cloud identities"]);
    expect(text).toContain("None yet");
    expect(text).toContain("Client ID 33333333-3333-4333-8333-333333333333");
    const add = view.querySelector(
      'button[aria-label="Add Google Cloud identity"]',
    ) as HTMLButtonElement | null;
    await act(async () => add?.click());
    expect(opened).toEqual(["gcp"]);
  });

  test("a cloud's page shows what to trust, saves, then verifies and shows the result", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="aws"
        onOpen={() => undefined}
      />,
    );
    const text = view.textContent ?? "";
    expect(text).toContain(issuer);
    expect(text).toContain("sts.amazonaws.com");
    expect(text).toContain(`workspace:${workspaceId}`);
    expect(submitButton(view).disabled).toBe(true);
    const [roleArn] = Array.from(view.querySelectorAll("input"));
    // Pasted with a trailing space, which the server trims.
    await type(roleArn!, "arn:aws:iam::004896737221:role/opengeni-agent ");
    expect(submitButton(view).textContent).toBe("Save and verify");
    await act(async () => submitButton(view).click());
    await flush();
    await flush();
    expect(
      calls.map((call) => `${call.method} ${call.path.split("/cloud-identities")[1]}`),
    ).toEqual(["GET ", "PUT /aws", "POST /aws/verify"]);
    expect(calls[1]?.body).toEqual({
      roleArn: "arn:aws:iam::004896737221:role/opengeni-agent ",
      region: null,
      federation: "web_identity",
      // A new identity: refused if another admin set one up meanwhile.
      expectedUpdatedAt: null,
    });
    expect(view.textContent).toContain("Verified");
    // Saved and unchanged: the one action verifies again.
    expect(view.textContent).toContain("Agents can now use AWS.");
    expect(submitButton(view).textContent).toBe("Verify");
  });

  test("a paused identity says so, saving leaves it paused, and Resume keeps an AWS role's federation", async () => {
    current = identities({
      azure: { ...(identities().azure as Record<string, unknown>), enabled: false },
    });
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    expect(view.textContent).toContain("Paused");
    const inputs = Array.from(view.querySelectorAll("input"));
    await type(inputs[2]!, "44444444-4444-4444-8444-444444444444");
    await act(async () => submitButton(view).click());
    await flush();
    await flush();
    // The server keeps what it has: a save never says whether it is paused.
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).not.toHaveProperty("enabled");
    expect(view.textContent).toContain("Verified");
    expect(view.textContent).not.toContain("Agent commands get its credentials");
  });

  test("Resume turns a paused AWS role on and keeps its external ID", async () => {
    current = identities({
      aws: {
        workspaceId,
        roleArn: "arn:aws:iam::004896737221:role/opengeni-agent",
        externalId: "external",
        region: null,
        durationSeconds: 7200,
        enabled: false,
        createdAt: timestamp,
        updatedAt: timestamp,
        federation: "external_id",
        audience: "sts.amazonaws.com",
      },
    });
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="aws"
        onOpen={() => undefined}
      />,
    );
    // One quiet Remove icon on the title line; Resume sits on the Paused notice.
    expect(view.querySelector('button[aria-label^="More actions"]')).toBeNull();
    expect(view.querySelector('button[aria-label="Remove AWS"]')).not.toBeNull();
    const resume = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Resume",
    );
    expect(resume).toBeDefined();
    await act(async () => resume!.click());
    await flush();
    await flush();
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).toEqual({
      roleArn: "arn:aws:iam::004896737221:role/opengeni-agent",
      region: null,
      federation: "external_id",
      enabled: true,
      expectedUpdatedAt: timestamp,
    });
  });

  test("Resume never turns on an identity another admin changed meanwhile", async () => {
    const pausedRole = (roleArn: string) =>
      identities({
        aws: {
          workspaceId,
          roleArn,
          externalId: "external",
          region: null,
          durationSeconds: null,
          enabled: false,
          createdAt: timestamp,
          updatedAt: timestamp,
          federation: "web_identity",
          audience: "sts.amazonaws.com",
        },
      });
    current = pausedRole("arn:aws:iam::004896737221:role/old");
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="aws"
        onOpen={() => undefined}
      />,
    );
    // Another admin replaces the role while this page is open.
    current = pausedRole("arn:aws:iam::004896737221:role/new");
    (current.aws as unknown as { updatedAt: string }).updatedAt = "2026-12-10T12:00:00.000Z";
    const resume = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Resume",
    );
    await act(async () => resume!.click());
    await flush();
    await flush();
    // The one write named the version shown, and the server refused it.
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toMatchObject({ expectedUpdatedAt: timestamp, enabled: true });
    // The page now shows what is saved, still paused.
    expect(view.querySelector("input")!.value).toBe("arn:aws:iam::004896737221:role/new");
    expect(view.textContent).toContain("Paused");
  });

  test("a form opened before someone removed the identity never brings it back", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    // Another admin removes the Azure identity while this form is open.
    current = identities({ azure: null });
    const inputs = Array.from(view.querySelectorAll("input"));
    await type(inputs[2]!, "44444444-4444-4444-8444-444444444444");
    await act(async () => submitButton(view).click());
    await flush();
    await flush();
    // The save named the version shown; the server refused, nothing was created.
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).toMatchObject({ expectedUpdatedAt: timestamp });
    expect(current.azure).toBeNull();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    // The form starts over: a second click can't set it up again unseen.
    expect(view.textContent).toContain("Someone removed this Azure identity meanwhile.");
    expect(Array.from(view.querySelectorAll("input")).every((input) => input.value === "")).toBe(
      true,
    );
    expect(submitButton(view).disabled).toBe(true);
    await act(async () => submitButton(view).click());
    await flush();
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(current.azure).toBeNull();
  });

  test("a Save that finds another admin's change shows it instead of writing the draft over it", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    // Another admin rotates the client ID while this admin edits the subscription.
    const replacement = {
      ...(current.azure as Record<string, unknown>),
      clientId: "55555555-5555-4555-8555-555555555555",
      updatedAt: "2026-12-10T12:00:00.000Z",
    };
    current = identities({ azure: replacement });
    await type(view.querySelectorAll("input")[2]!, "44444444-4444-4444-8444-444444444444");
    await act(async () => submitButton(view).click());
    await flush();
    await flush();
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(current.azure as unknown).toEqual(replacement);
    // The form now shows the replacement, not the old draft, before any new save.
    const values = Array.from(view.querySelectorAll("input")).map((input) => input.value);
    expect(values).toContain("55555555-5555-4555-8555-555555555555");
    expect(values).not.toContain("44444444-4444-4444-8444-444444444444");
    expect(view.textContent).toContain("Someone changed this Azure identity meanwhile.");
  });

  test("setting up a cloud never replaces one another admin set up meanwhile", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="aws"
        onOpen={() => undefined}
      />,
    );
    const theirs = {
      workspaceId,
      roleArn: "arn:aws:iam::004896737221:role/theirs",
      externalId: "external",
      region: null,
      durationSeconds: null,
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      federation: "web_identity",
      audience: "sts.amazonaws.com",
    };
    current = identities({ aws: theirs });
    await type(view.querySelector("input")!, "arn:aws:iam::004896737221:role/mine");
    await act(async () => submitButton(view).click());
    await flush();
    await flush();
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toMatchObject({ expectedUpdatedAt: null });
    expect(current.aws as unknown).toEqual(theirs);
    expect(view.querySelector("input")!.value).toBe("arn:aws:iam::004896737221:role/theirs");
  });

  test("a first Save the server refuses for another reason keeps the draft and says why", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="aws"
        onOpen={() => undefined}
      />,
    );
    refusal = apiError(
      409,
      "This organization has no identity issuer key yet. An organization admin creates it by saving the first cloud identity.",
    );
    await type(view.querySelector("input")!, "arn:aws:iam::004896737221:role/mine");
    await act(async () => submitButton(view).click());
    await flush();
    await flush();
    expect(view.querySelector("input")!.value).toBe("arn:aws:iam::004896737221:role/mine");
    expect(view.textContent).toContain("An organization admin creates it");
    expect(view.textContent).not.toContain("meanwhile");
  });

  test("Remove never removes an identity another admin replaced meanwhile", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    // Another admin saves a new Azure identity while this page is open.
    const replacement = {
      ...(current.azure as Record<string, unknown>),
      clientId: "55555555-5555-4555-8555-555555555555",
      updatedAt: "2026-12-10T12:00:00.000Z",
    };
    current = identities({ azure: replacement });
    const remove = view.querySelector('button[aria-label="Remove Azure"]') as HTMLButtonElement;
    await act(async () => remove.click());
    await flush();
    const confirm = Array.from(
      document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button'),
    ).find((button) => button.textContent === "Remove") as HTMLButtonElement | undefined;
    expect(confirm).toBeDefined();
    await act(async () => confirm!.click());
    await flush();
    await flush();
    // The removal named the version shown; the server refused it.
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.body).toEqual({ expectedUpdatedAt: timestamp });
    expect(current.azure as unknown).toEqual(replacement);
    // The page shows the replacement; removing it takes a new confirmation.
    expect(
      Array.from(view.querySelectorAll("input")).some(
        (input) => input.value === "55555555-5555-4555-8555-555555555555",
      ),
    ).toBe(true);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  test("a refused verify shows what the cloud said", async () => {
    verify = {
      ok: false,
      message: `Opengeni could not sign in to the workspace's Azure identity (AADSTS700213). Add a federated credential with issuer ${issuer}.`,
      brief:
        "Couldn't sign in to Azure (AADSTS700213). Add a federated credential with the issuer, subject and audience above.",
    };
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    expect(submitButton(view).textContent).toBe("Verify");
    await act(async () => submitButton(view).click());
    await flush();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(view.textContent).toContain("Not verified");
    expect(view.textContent).toContain("AADSTS700213");
    // The page shows the brief text: the values are already on it.
    expect(view.textContent).toContain("the issuer, subject and audience above");
    expect(view.textContent).not.toContain("Opengeni could not sign in");
  });

  test("Google Cloud shows the attribute condition and, once the provider is known, the principal", async () => {
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="gcp"
        onOpen={() => undefined}
      />,
    );
    expect(view.textContent).toContain(`assertion.sub == 'workspace:${workspaceId}'`);
    expect(view.textContent).not.toContain("principal://");
    const [provider] = Array.from(view.querySelectorAll("input"));
    await type(
      provider!,
      "projects/123456789012/locations/global/workloadIdentityPools/opengeni/providers/opengeni",
    );
    expect(view.textContent).toContain(
      `principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/opengeni/subject/workspace:${workspaceId}`,
    );
    expect(view.textContent).toContain("google.subject=assertion.sub");
    // The principal appears below the field being typed in, never above it.
    const principal = Array.from(view.querySelectorAll("textarea")).find((area) =>
      area.value.startsWith("principal://"),
    )!;
    expect(
      provider!.compareDocumentPosition(principal) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("several identities of a cloud: each named, one default, each with its own page", async () => {
    const READ_ONLY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const ADMIN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const azure = (current as { azure: Record<string, unknown> }).azure;
    current = {
      ...identities(),
      identities: [
        { ...azure, cloud: "azure", id: READ_ONLY, name: "Azure read-only", default: true },
        {
          ...azure,
          clientId: "44444444-4444-4444-8444-444444444444",
          cloud: "azure",
          id: ADMIN,
          name: "Azure admin",
          default: false,
        },
      ],
    } as typeof current;
    const opened: unknown[] = [];
    const list = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        onOpen={(cloud, identity) => opened.push([cloud, identity])}
      />,
    );
    const text = list.textContent ?? "";
    expect(text).toContain("Azure read-only");
    expect(text).toContain("Default");
    expect(text).toContain("Azure admin");
    // One identity per cloud until the one-per-cloud indexes are dropped.
    expect(list.querySelector('button[aria-label="Add Azure identity"]')).toBeNull();
    expect(list.querySelector('button[aria-label="Add Google Cloud identity"]')).not.toBeNull();
    const row = Array.from(list.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Azure admin"),
    );
    await act(async () => row?.click());
    expect(opened).toEqual([["azure", ADMIN]]);

    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={ADMIN}
        onOpen={() => undefined}
      />,
    );
    const name = page.querySelector('input[placeholder="Azure read-only"]') as HTMLInputElement;
    expect(name.value).toBe("Azure admin");
    expect(page.querySelector('button[aria-label="Default"]')).not.toBeNull();
    expect(page.querySelector('button[aria-label="Remove Azure admin"]')).not.toBeNull();

    // The default can't be removed while another identity exists: no Remove,
    // and its Default row says what to do first.
    const defaultPage = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={READ_ONLY}
        onOpen={() => undefined}
      />,
    );
    expect(defaultPage.querySelector('button[aria-label="Remove Azure read-only"]')).toBeNull();
    expect(defaultPage.textContent).toContain(
      "Make another identity the default to change or remove this one.",
    );

    await type(name, "Azure admin (prod)");
    await act(async () => submitButton(page).click());
    await flush();
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.path).toBe(`/v1/workspaces/${workspaceId}/cloud-identities/azure/${ADMIN}`);
    expect(put?.body).toMatchObject({ name: "Azure admin (prod)", expectedUpdatedAt: timestamp });
  });

  test("the unnamed identity from before still verifies as it is once another is added", async () => {
    const DEFAULT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const ADMIN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const azure = (current as { azure: Record<string, unknown> }).azure;
    current = {
      ...identities(),
      identities: [
        // Unnamed: the API shows it as the cloud's name.
        { ...azure, cloud: "azure", id: DEFAULT, name: "Azure", named: false, default: true },
        { ...azure, cloud: "azure", id: ADMIN, name: "Azure admin", default: false },
      ],
    } as typeof current;
    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={DEFAULT}
        onOpen={() => undefined}
      />,
    );
    const name = page.querySelector('input[placeholder="Azure read-only"]') as HTMLInputElement;
    expect(name.value).toBe("");
    expect(submitButton(page).textContent).toBe("Verify");
    expect(submitButton(page).disabled).toBe(false);
    // A named one keeps a name.
    const named = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={ADMIN}
        onOpen={() => undefined}
      />,
    );
    await type(named.querySelector('input[placeholder="Azure read-only"]') as HTMLInputElement, "");
    expect(submitButton(named).disabled).toBe(true);

    // A name given as the cloud's own name is a name: it shows and is kept.
    current = {
      ...identities(),
      identities: [
        { ...azure, cloud: "azure", id: DEFAULT, name: "Azure", named: true, default: true },
        { ...azure, cloud: "azure", id: ADMIN, name: "Azure admin", named: true, default: false },
      ],
    } as typeof current;
    const explicit = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={DEFAULT}
        onOpen={() => undefined}
      />,
    );
    const explicitName = explicit.querySelector(
      'input[placeholder="Azure read-only"]',
    ) as HTMLInputElement;
    expect(explicitName.value).toBe("Azure");
    await type(explicitName, "");
    expect(submitButton(explicit).disabled).toBe(true);
  });

  test("a Save another admin's change refused shows what is saved, the default switch too", async () => {
    const READ_ONLY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const ADMIN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const azure = (current as { azure: Record<string, unknown> }).azure;
    const several = (adminUpdatedAt: string) =>
      ({
        ...identities(),
        identities: [
          { ...azure, cloud: "azure", id: READ_ONLY, name: "Azure read-only", default: true },
          {
            ...azure,
            cloud: "azure",
            id: ADMIN,
            name: "Azure admin",
            default: false,
            updatedAt: adminUpdatedAt,
          },
        ],
      }) as typeof current;
    current = several(timestamp);
    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={ADMIN}
        onOpen={() => undefined}
      />,
    );
    const toggle = () => page.querySelector('button[aria-label="Default"]') as HTMLButtonElement;
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    // Another admin changes it meanwhile; the save is refused.
    current = several("2026-12-10T12:00:00.000Z");
    await act(async () => submitButton(page).click());
    await flush();
    await flush();
    expect(page.textContent).toContain("Someone changed this Azure identity meanwhile.");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(submitButton(page).textContent).toBe("Verify");
  });

  test("a retry after another admin promoted a new default still saves the identity the page opened", async () => {
    const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const azure = (current as { azure: Record<string, unknown> }).azure;
    const both = (defaultId: string, updatedAt: string) =>
      ({
        ...identities(),
        identities: [
          { ...azure, cloud: "azure", id: A, name: "Azure A", default: defaultId === A, updatedAt },
          {
            ...azure,
            clientId: "44444444-4444-4444-8444-444444444444",
            cloud: "azure",
            id: B,
            name: "Azure B",
            default: defaultId === B,
            updatedAt,
          },
        ],
      }) as typeof current;
    current = both(A, timestamp);
    // The cloud's page, without an identity: it opens the default, A.
    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    const name = () =>
      page.querySelector('input[placeholder="Azure read-only"]') as HTMLInputElement;
    expect(name().value).toBe("Azure A");
    // Another admin makes B the default; A's save is refused and reloaded.
    current = both(B, "2026-12-10T12:00:00.000Z");
    await type(name(), "Azure A renamed");
    await act(async () => submitButton(page).click());
    await flush();
    await flush();
    expect(page.textContent).toContain("meanwhile");
    expect(name().value).toBe("Azure A");
    // The retry still targets A, never the new default.
    await type(name(), "Azure A renamed");
    await act(async () => submitButton(page).click());
    await flush();
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(2);
    for (const put of puts) {
      expect(put.path).toBe(`/v1/workspaces/${workspaceId}/cloud-identities/azure/${A}`);
    }
    expect(puts[1]!.body).toMatchObject({ expectedUpdatedAt: "2026-12-10T12:00:00.000Z" });

    // Once A is removed, the page has nothing to save.
    current = {
      ...identities(),
      identities: [(both(B, timestamp) as unknown as { identities: unknown[] }).identities[1]],
    } as typeof current;
    await type(name(), "Azure A again");
    await act(async () => submitButton(page).click());
    await flush();
    await flush();
    expect(page.textContent).toContain("This identity was removed");
    expect(page.querySelector('button[type="submit"]')).toBeNull();
  });

  test("setting up a cloud's first identity never adds a second one when another admin was first", async () => {
    const azure = (current as { azure: Record<string, unknown> }).azure;
    current = { ...identities({ azure: null }), identities: [] } as typeof current;
    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    const theirs = { ...azure, clientId: "55555555-5555-4555-8555-555555555555" };
    current = {
      ...identities({ azure: theirs }),
      identities: [
        { ...theirs, cloud: "azure", id: crypto.randomUUID(), name: "Azure", default: true },
      ],
    } as typeof current;
    const inputs = Array.from(page.querySelectorAll("input"));
    await type(inputs[1]!, "11111111-1111-4111-8111-111111111111");
    await type(inputs[2]!, "44444444-4444-4444-8444-444444444444");
    await act(async () => submitButton(page).click());
    await flush();
    await flush();
    const writes = calls.filter((call) => call.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      method: "POST",
      path: `/v1/workspaces/${workspaceId}/cloud-identities/azure`,
      body: { expectedUpdatedAt: null },
    });
    const values = Array.from(page.querySelectorAll("input")).map((input) => input.value);
    expect(values).toContain("55555555-5555-4555-8555-555555555555");
    expect(page.textContent).toContain("meanwhile");
  });

  test("a first setup verifies and keeps the identity it added, even once it is no longer the default", async () => {
    const azure = (current as { azure: Record<string, unknown> }).azure;
    const OURS = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const THEIRS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    current = { ...identities({ azure: null }), identities: [] } as typeof current;
    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        onOpen={() => undefined}
      />,
    );
    // Another admin adds B and makes it the default before the response.
    const theirs = { ...azure, clientId: "55555555-5555-4555-8555-555555555555" };
    const after = {
      ...identities({ azure: theirs }),
      identities: [
        { ...theirs, cloud: "azure", id: THEIRS, name: "Azure B", named: true, default: true },
        {
          ...azure,
          clientId: "44444444-4444-4444-8444-444444444444",
          cloud: "azure",
          id: OURS,
          name: "Azure",
          named: false,
          default: false,
        },
      ],
    };
    created = { ...after, identityId: OURS };
    const inputs = Array.from(page.querySelectorAll("input"));
    await type(inputs[1]!, "11111111-1111-4111-8111-111111111111");
    await type(inputs[2]!, "44444444-4444-4444-8444-444444444444");
    current = after as typeof current;
    await act(async () => submitButton(page).click());
    await flush();
    await flush();
    const verified = calls.find((call) => call.path.endsWith("/verify"));
    expect(verified?.path).toBe(
      `/v1/workspaces/${workspaceId}/cloud-identities/azure/${OURS}/verify`,
    );
    const values = Array.from(page.querySelectorAll("input")).map((input) => input.value);
    expect(values).toContain("44444444-4444-4444-8444-444444444444");
    expect(values).not.toContain("55555555-5555-4555-8555-555555555555");
  });

  test("a link to a removed identity opens nothing to save", async () => {
    const azure = (current as { azure: Record<string, unknown> }).azure;
    current = {
      ...identities(),
      identities: [
        { ...azure, cloud: "azure", id: crypto.randomUUID(), name: "Azure", default: true },
      ],
    } as typeof current;
    const page = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud="azure"
        identity={crypto.randomUUID()}
        onOpen={() => undefined}
      />,
    );
    expect(page.textContent).toContain("This identity was removed");
    expect(page.querySelector('button[type="submit"]')).toBeNull();
    expect(page.querySelectorAll("input")).toHaveLength(0);
  });

  test("someone who isn't a workspace admin is told who can", async () => {
    denied = true;
    const view = await render(
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        onOpen={() => undefined}
      />,
    );
    expect(view.textContent).toContain("Only workspace admins can manage cloud identities.");
  });
});
