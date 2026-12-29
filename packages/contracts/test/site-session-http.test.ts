import { expect, test } from "bun:test";
import {
  SITE_FRAME_HEADER,
  SITE_FRAME_ID_HEADER,
  SITE_ID_HEADER,
  SITE_NO_ORIGIN_ID,
  SITE_VERSION_HEADER,
  SiteDataUnsupportedError,
  SiteSessionPathError,
  siteConversationContext,
  siteFrameBodyRefusal,
  siteFrameFromHeaders,
  siteFrameOperation,
  siteHostWorkspacePath,
  siteSessionPath,
  withoutFileResources,
} from "../src/site-session-http";

const host = "/v1/workspaces/site-host";

test("workspace-scoped composer config is pinned by both hosts, never forwarded as site-host", () => {
  for (const route of [siteSessionPath, siteHostWorkspacePath]) {
    expect(route("/v1/config/client?workspaceId=site-host", "workspace")).toBe(
      "/v1/config/client?workspaceId=workspace",
    );
    expect(route("/v1/config/client", "workspace")).toBe("/v1/config/client?workspaceId=workspace");
    expect(route("/v1/config/client?workspaceId=site-host", "site-host")).toBe(
      "/v1/config/client?workspaceId=site-host",
    );
    for (const query of ["workspaceId=other", "workspaceId=site-host&workspaceId=other"])
      expect(() => route(`/v1/config/client?${query}`, "workspace")).toThrow(SiteSessionPathError);
  }
});

test("Site access listing is pinned to current, never a self-grant or an origin rewrite", () => {
  expect(siteSessionPath(`${host}/sessions?siteAccessId=current`, "ws", "GET", "site")).toBe(
    "/v1/workspaces/ws/sessions?siteAccessId=site",
  );
  for (const query of [
    "siteAccessId=other",
    "siteAccessId=current&originSiteId=current",
    "siteAccessId=current&siteAccessId=other",
    "siteAccessId=current&view=running_commands",
    "originSiteId=current&view=running_commands",
    "siteAccessId=current&view=project_chats",
    "originSiteId=current&view=project_chats",
    "siteAccessId=current&view=page&view=running_commands",
  ]) {
    expect(() => siteSessionPath(`${host}/sessions?${query}`, "ws", "GET", "site")).toThrow(
      SiteSessionPathError,
    );
  }
  for (const method of ["GET", "PUT", "DELETE"]) {
    expect(() =>
      siteSessionPath(
        `${host}/published-artifacts/current/session-access/chat`,
        "ws",
        method,
        "site",
      ),
    ).toThrow(SiteSessionPathError);
  }
});

test("Site code reaches only the SITE_OPERATIONS allowlist", () => {
  for (const [method, suffix] of [
    ["GET", ""],
    ["GET", "/model-catalog"],
    ["POST", "/sessions"],
    ["GET", "/sessions/one"],
    ["GET", "/sessions/one/events"],
    ["GET", "/sessions/one/events/stream"],
    ["POST", "/sessions/one/events"],
    ["POST", "/sessions/one/steer"],
    ["POST", "/sessions/one/control"],
    ["GET", "/sessions/one/queue"],
    ["POST", "/sessions/one/queue/turn/edit"],
    ["GET", "/sessions/one/composer-draft"],
    ["PUT", "/sessions/one/composer-draft"],
    ["POST", "/sessions/one/composer-draft/submit"],
    ["GET", "/sessions/one/human-input-requests"],
    ["GET", "/sessions/one/human-input-requests/req"],
  ] as const) {
    expect(siteSessionPath(`${host}${suffix}?limit=5`, "ws", method, "site-1")).toBe(
      `/v1/workspaces/ws${suffix}?limit=5`,
    );
    // The in-Site check leaves the path unresolved.
    expect(siteSessionPath(`${host}${suffix}`, "site-host", method)).toBe(`${host}${suffix}`);
  }
  expect(siteSessionPath("/v1/config/client", "ws")).toBe("/v1/config/client?workspaceId=ws");
});

test("every other workspace route and method is refused before any request", () => {
  for (const suffix of [
    "/projects",
    "/settings",
    "/api-keys",
    "/scheduled-tasks",
    "/scheduled-tasks/one/trigger",
    "/automations/sources",
    "/automations/triggers",
    "/tools/calls",
    "/files",
    "/new-session-draft",
    "/sessions/one/tool-policy",
    "/sessions/one/goal",
    "/sessions/one/fork",
    "/sessions/one/visibility",
    "/sessions/one/turns",
    "/sessions/one/fs/read",
    "/published-artifacts",
    "/future-endpoint",
  ]) {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      expect(() => siteSessionPath(`${host}${suffix}`, "ws", method, "site-1")).toThrow(
        SiteSessionPathError,
      );
      expect(() => siteSessionPath(`${host}${suffix}`, "site-host", method)).toThrow(
        SiteSessionPathError,
      );
    }
  }
  // Allowed paths with a method outside the allowlist.
  for (const [method, suffix] of [
    ["DELETE", "/sessions/one"],
    ["PATCH", "/sessions/one"],
    ["PUT", "/sessions/one/events"],
    ["GET", "/sessions/one/steer"],
    ["GET", "/sessions/one/control"],
    ["POST", ""],
  ] as const)
    expect(() => siteSessionPath(`${host}${suffix}`, "ws", method, "site-1")).toThrow(
      SiteSessionPathError,
    );
});

test("foreign workspaces and unsafe paths remain rejected", () => {
  for (const path of [
    "https://evil.test/v1/workspaces/site-host/sessions",
    "//evil.test/v1/workspaces/site-host/sessions",
    "/v1/workspaces/other/sessions",
    "/v1/workspaces/ws/sessions",
    "/v1/workspaces/site-host-evil/sessions",
    "/v1/workspaces/site-host/../other",
    "/v1/workspaces/site-host/./sessions",
    "/v1/workspaces/site-host/%2e%2e/other",
    "/v1/workspaces/site-host/%252e%252e/other",
    "/v1/workspaces/site-host/\\../other",
    "/v1/workspaces/site-host/sessions#fragment",
    "/v1/workspaces/site-host/\n../other",
    "/v1/workspaces/site-host/sessions/a%2fb",
  ]) {
    expect(() => siteSessionPath(path, "ws")).toThrow();
    expect(() => siteSessionPath(path, "ws", "POST", "site-1")).toThrow();
    expect(() => siteHostWorkspacePath(path, "ws")).toThrow();
  }
});

test("Site Data paths reach only the host's own Site, as current", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  for (const suffix of [
    "/data",
    "/data/query",
    "/data/collections/x/export",
    "/files",
    "/files/abc",
  ]) {
    const named = `${host}/published-artifacts/${id}${suffix}`;
    const current = `${host}/published-artifacts/current${suffix}`;
    // Every host refuses an explicit Site id, pinned or not.
    expect(() => siteSessionPath(named, "ws", "POST", "site-1")).toThrow(SiteSessionPathError);
    expect(() => siteSessionPath(named, "ws")).toThrow(SiteSessionPathError);
    expect(() => siteSessionPath(named, "site-host")).toThrow(SiteSessionPathError);
    expect(() => siteHostWorkspacePath(named, "ws")).toThrow(SiteSessionPathError);
    // A pinned host resolves current to its own Site.
    expect(siteSessionPath(current, "ws", "POST", "site-1")).toBe(
      `/v1/workspaces/ws/published-artifacts/site-1${suffix}`,
    );
    // An unpinned host (inline HTML, previews) and an agent's own proxy serve no Site Data.
    expect(() => siteSessionPath(current, "ws")).toThrow(SiteDataUnsupportedError);
    expect(() => siteHostWorkspacePath(current, "ws")).toThrow(SiteDataUnsupportedError);
  }
  // Other published-artifact routes are not Site operations.
  expect(() => siteSessionPath(`${host}/published-artifacts/${id}`, "ws")).toThrow(
    SiteSessionPathError,
  );
});

test("an agent's own Codemode SDK proxy keeps the workspace prefix boundary", () => {
  for (const suffix of ["", "/sessions", "/sessions/one/goal", "/connect/attempts", "/api-keys"]) {
    expect(siteHostWorkspacePath(`${host}${suffix}?x=1`, "ws")).toBe(
      `/v1/workspaces/ws${suffix}?x=1`,
    );
  }
  expect(siteHostWorkspacePath("/v1/config/client", "ws")).toBe("/v1/config/client?workspaceId=ws");
  expect(siteHostWorkspacePath(`${host}/sessions?originSiteId=current`, "ws")).toBe(
    `/v1/workspaces/ws/sessions?originSiteId=${SITE_NO_ORIGIN_ID}`,
  );
});

test("the API maps a framed workspace request back onto the allowlist", () => {
  const ws = "ws-1";
  const site = "11111111-2222-4333-8444-555555555555";
  const op = (method: string, path: string, frameSite: string | null) =>
    siteFrameOperation(method, path, ws, frameSite);
  expect(op("POST", `/v1/workspaces/${ws}/sessions`, null)?.operation.id).toBe("sessions.create");
  const send = op("POST", `/v1/workspaces/${ws}/sessions/s-1/events`, site);
  expect(send?.operation.id).toBe("sessions.send");
  expect(send?.sessionId).toBe("s-1");
  expect(op("GET", `/v1/workspaces/${ws}`, null)?.operation.id).toBe("workspace.get");
  expect(op("GET", "/v1/config/client", null)?.operation.id).toBe("config.client");
  expect(
    op("POST", `/v1/workspaces/${ws}/published-artifacts/${site}/data/query`, site)?.operation.id,
  ).toBe("data.write");
  for (const [method, path, frameSite] of [
    ["POST", `/v1/workspaces/${ws}/scheduled-tasks`, site],
    ["POST", `/v1/workspaces/${ws}/scheduled-tasks/t-1/trigger`, null],
    ["POST", `/v1/workspaces/${ws}/automations/sources`, null],
    ["POST", `/v1/workspaces/${ws}/sessions/s-1/tool-policy`, site],
    ["GET", `/v1/workspaces/other/sessions`, site],
    ["POST", `/v1/workspaces/${ws}/published-artifacts/other/data/query`, site],
    ["POST", `/v1/workspaces/${ws}/published-artifacts/${site}/data/query`, null],
    ["POST", `/v1/workspaces/${ws}/published-artifacts/current/data/query`, site],
    ["GET", `/v1/workspaces/${ws}/sessions/%2e%2e`, site],
  ] as const)
    expect(op(method, path, frameSite)).toBeNull();
});

test("frame headers are read only from the host-set names", () => {
  const headers = new Headers({
    [SITE_FRAME_HEADER]: "1",
    [SITE_FRAME_ID_HEADER]: "frame-1",
    [SITE_ID_HEADER]: "site-1",
    [SITE_VERSION_HEADER]: "version-1",
  });
  expect(siteFrameFromHeaders((name) => headers.get(name))).toEqual({
    marker: "1",
    frameId: "frame-1",
    siteId: "site-1",
    versionId: "version-1",
  });
  expect(siteFrameFromHeaders(() => undefined)).toBeNull();
  expect(siteFrameFromHeaders((name) => (name === SITE_FRAME_HEADER ? "1" : null))).toEqual({
    marker: "1",
    frameId: null,
    siteId: null,
    versionId: null,
  });
});

test("Site frame bodies carry message text and model choices only", () => {
  const message = (payload: Record<string, unknown>) => ({
    type: "user.message",
    clientEventId: "event-1",
    payload: { text: "Hi", ...payload },
  });
  const send = (body: unknown) => siteFrameBodyRefusal("sessions.send", "/sessions/s/events", body);
  expect(send(message({ annotations: [], model: "m", reasoningEffort: "low" }))).toBeNull();
  expect(send(message({ resources: [], connectionAccounts: [], modelContext: null }))).toBeNull();
  expect(send(message({ resources: [{ kind: "file" }] }))).toBe("payload.resources");
  expect(send(message({ modelContext: "Hidden" }))).toBe("payload.modelContext");
  expect(send({ type: "user.humanInputResponse", payload: {} })).toBe("type");
  expect(send({ type: "user.approvalDecision", payload: {} })).toBe("type");
  expect(send({ ...message({}), extra: true })).toBe("extra");
  // Not an object: the route's own validation refuses it.
  expect(send("text")).toBeNull();

  const queue = (action: string, body: unknown) =>
    siteFrameBodyRefusal("sessions.queue.item", `/sessions/s/queue/t/${action}`, body);
  expect(queue("steer", { clientEventId: "e", expectedTurnVersion: 1 })).toBeNull();
  expect(queue("steer", { clientEventId: "e", expectedTurnVersion: 1, text: "x" })).toBe("text");
  expect(queue("edit", { clientEventId: "e", replaceDraft: true, resources: [{}] })).toBe(
    "resources",
  );
  const draft = { text: "x", resources: [], model: "m", expectedRevision: 0 };
  expect(siteFrameBodyRefusal("sessions.composerDraft.put", "", draft)).toBeNull();
  expect(
    siteFrameBodyRefusal("sessions.composerDraft.put", "", { ...draft, resources: [{}] }),
  ).toBe("resources");
  expect(
    siteFrameBodyRefusal("sessions.composerDraft.submit", "", {
      text: "x",
      expectedDraftRevision: 1,
      delivery: "send",
      personalResourceAttachment: { epoch: 1 },
    }),
  ).toBe("personalResourceAttachment");
  expect(
    siteFrameBodyRefusal("sessions.create", "/sessions", {
      initialMessage: "Hi",
      idempotencyKey: "k",
      model: "m",
      metadata: { keep: 1 },
    }),
  ).toBeNull();
  for (const field of ["tools", "sandboxBackend", "agent", "vaultPolicy", "channelId"])
    expect(
      siteFrameBodyRefusal("sessions.create", "/sessions", { initialMessage: "Hi", [field]: "x" }),
    ).toBe(field);
  // Reads and operations without a body rule are left alone.
  expect(siteFrameBodyRefusal("sessions.get", "/sessions/s", { anything: 1 })).toBeNull();
});

test("a Site view conversation's context names its Site and the version shown", () => {
  const context = siteConversationContext({
    siteId: "site-1",
    title: "  Spend\n  dashboard ",
    versionId: "version-7",
    revision: 7,
  });
  expect(context).toContain("“Spend dashboard” (App id site-1)");
  expect(context).toContain("at version 7 (version id version-7)");
  expect(context).toContain("publish the change as a new version of this app");
  // A question about what it shows is answered from its source and the data it reads.
  expect(context).toContain("read the source and call the tools or data it reads");
  // Bounded, and never empty, whatever the title.
  const long = siteConversationContext({
    siteId: "s",
    title: "x".repeat(5_000),
    versionId: "v",
    revision: 1,
  });
  expect(long.length).toBeLessThan(800);
  expect(
    siteConversationContext({ siteId: "s", title: " ", versionId: "v", revision: 1 }),
  ).toContain("“Untitled app”");
});

test("only file attachments are set aside for the console's Site view check", () => {
  const files = [{ kind: "file", fileId: "f-1" }];
  const create = (resources: unknown) =>
    siteFrameBodyRefusal(
      "sessions.create",
      "/sessions",
      withoutFileResources({
        initialMessage: "hi",
        resources,
      }),
    );
  expect(withoutFileResources({ initialMessage: "hi", resources: files })).toEqual({
    initialMessage: "hi",
  });
  expect(create(files)).toBeNull();
  // A repository, or files mixed with one, still reaches the Site-frame check.
  expect(create([{ kind: "repository", uri: "r", ref: "main" }])).toBe("resources");
  expect(create([...files, { kind: "repository", uri: "r", ref: "main" }])).toBe("resources");
  expect(create("files")).toBe("resources");
  // Site frames are checked against the whole body.
  expect(
    siteFrameBodyRefusal("sessions.create", "/sessions", {
      initialMessage: "hi",
      resources: files,
    }),
  ).toBe("resources");
  expect(withoutFileResources(null)).toBeNull();
});

test("an app reaches notify as current, never its webhooks", () => {
  const current = `${host}/published-artifacts/current`;
  expect(siteSessionPath(`${current}/notify`, "ws", "POST", "site-1")).toBe(
    "/v1/workspaces/ws/published-artifacts/site-1/notify",
  );
  // An unpinned host has no app to notify from.
  expect(() => siteSessionPath(`${current}/notify`, "ws", "POST")).toThrow(
    SiteDataUnsupportedError,
  );
  for (const [method, suffix] of [
    ["GET", "/webhooks"],
    ["POST", "/webhooks"],
    ["PATCH", "/webhooks/one"],
    ["GET", "/notify"],
  ] as const) {
    expect(() => siteSessionPath(`${current}${suffix}`, "ws", method, "site-1")).toThrow(
      SiteSessionPathError,
    );
  }
});
