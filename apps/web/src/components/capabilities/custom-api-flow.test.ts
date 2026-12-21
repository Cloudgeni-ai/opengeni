import { describe, expect, test } from "bun:test";

import type {
  ApiIntegrationInstallationSummary,
  ApiIntegrationPreview,
  CustomApiOAuthApp,
} from "@opengeni/react/app/types";
import {
  CustomApiOAuthAppReads,
  customApiAuthenticationStepRequired,
  compatibleCustomApiConnections,
  customApiConnectionRequest,
  customApiFlowReducer,
  customApiInstallValidationError,
  customApiOAuthAppDraft,
  customApiOAuthAppRequest,
  customApiOAuthFailureMessage,
  customApiPreviewDiff,
  customApiSignInResultFor,
  customApiSignInResultFromSearch,
  customApiSignInReturnPath,
  sameCustomApiOAuthAppRevision,
  withSavedCustomApiOAuthApp,
  withoutCustomApiOAuthApp,
  customApiSignInWindowName,
  previewForCustomApiAttempt,
  runCustomApiSignInAttempt,
  type CustomApiSignInResult,
  isCustomApiOAuthConnection,
  customApiSignInRenewal,
  customApiSignInDomainBeforePreview,
  customApiPreviewActions,
  customApiPreviewStartActions,
  customApiPreviewConnection,
  parseCustomApiOAuthScopes,
  customApiSourceFromDraft,
  emptyCustomApiDraft,
  filterCustomApiInstances,
  initialCustomApiFlowState,
  normalizeCustomApiUrl,
  type CustomApiFlowState,
} from "./custom-api-flow";

const basePreview: ApiIntegrationPreview = {
  source: { kind: "openapi", url: "https://linear.example.test/openapi.json" },
  definitionId: "linear-like",
  definitionProvenance: "workspace",
  protocol: "openapi",
  capabilityId: "api:linear-like",
  pluginKey: "integration/linear-like",
  serverId: "api_linear_like",
  name: "Linear-like API",
  description: "Issue tracker emulator",
  provider: null,
  providerDomain: "linear.example.test",
  baseUrl: "https://linear.example.test/api/",
  sourceUrl: "https://linear.example.test/openapi.json",
  revisionId: "openapi:revision",
  contentSha256: "a".repeat(64),
  auth: {
    kind: "api_key",
    providerDomain: "linear.example.test",
    carrier: "query",
    name: "api_key",
  },
  connectionId: null,
  connectionOwnership: null,
  tools: [
    {
      id: "issues_list",
      operationKey: "issues.list",
      name: "List issues",
      description: "List issues",
      safety: "read",
      approvalMode: "never",
      deprecated: false,
    },
  ],
  warnings: [],
};

describe("custom API flow", () => {
  test("normalizes a domain into the default auto source and preserves advanced source intent", () => {
    expect(normalizeCustomApiUrl("api.example.com/graphql")).toBe(
      "https://api.example.com/graphql",
    );
    expect(customApiSourceFromDraft({ ...emptyCustomApiDraft(), url: "api.example.com" })).toEqual({
      kind: "auto",
      url: "https://api.example.com/",
    });
    expect(
      customApiSourceFromDraft({
        ...emptyCustomApiDraft(),
        protocol: "graphql",
        graphqlEndpoint: "https://linear.example.test/graphql",
        graphqlName: "Finance Linear",
      }),
    ).toEqual({
      kind: "graphql",
      endpoint: "https://linear.example.test/graphql",
      name: "Finance Linear",
    });
  });

  test("preserves user input and actionable errors across failed preview and close/reopen", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { url: "linear.example.test/graphql", displayName: "Linear — Finance" },
    });
    state = customApiFlowReducer(state, {
      type: "preview_error",
      message: "GraphQL introspection requires authentication",
      authenticationMayBeRequired: true,
    });
    expect(state.phase).toBe("auth");
    expect(state.draft.url).toBe("linear.example.test/graphql");
    expect(state.error).toContain("authentication");
    state = customApiFlowReducer(state, { type: "close" });
    state = customApiFlowReducer(state, { type: "open" });
    expect(state.draft.displayName).toBe("Linear — Finance");
    expect(state.error).toContain("authentication");
  });

  test("shows authentication again when Back is requested from a connected review", () => {
    const connectedReview = {
      ...initialCustomApiFlowState(),
      phase: "review" as const,
      preview: basePreview,
      connection: connection("00000000-0000-4000-8000-000000000001", "linear.example.test", null),
    };
    expect(customApiAuthenticationStepRequired(connectedReview)).toBe(false);
    expect(
      customApiAuthenticationStepRequired(
        customApiFlowReducer(connectedReview, { type: "phase", phase: "auth" }),
      ),
    ).toBe(true);
  });

  test("reuses an exact created Connection for safe preview retries and clears entered secrets", () => {
    const created = connection("00000000-0000-4000-8000-000000000001", "linear.example.test", null);
    let state: CustomApiFlowState = {
      ...initialCustomApiFlowState(),
      phase: "creating_connection" as const,
      preview: basePreview,
      selectedTools: ["issues_list"],
      draft: {
        ...emptyCustomApiDraft(),
        connectionMode: "new" as const,
        credentialValue: "query-secret",
        username: "agent",
        password: "password",
      },
    };
    state = customApiFlowReducer(state, { type: "connection", connection: created });

    expect(state.connection).toBe(created);
    expect(state.draft).toMatchObject({
      connectionMode: "existing",
      existingConnectionId: created.id,
      credentialValue: "",
      username: "",
      password: "",
    });

    state = customApiFlowReducer(state, {
      type: "phase",
      phase: "previewing",
      error: null,
    });
    expect(state.preview).toBeNull();
    expect(state.selectedTools).toEqual([]);
    expect(state.connection).toBe(created);
  });

  test("maps detected query credentials and HTTP bearer/basic into resolver-supported placements", () => {
    expect(
      customApiConnectionRequest({
        preview: basePreview,
        draft: {
          ...emptyCustomApiDraft(),
          ownership: "workspace",
          accountLabel: "Linear Finance",
          credentialValue: "query-secret",
        },
        providerDomain: "linear.example.test",
      }),
    ).toMatchObject({
      kind: "api_key",
      ownership: "workspace",
      credential: {
        placements: [{ carrier: "query", name: "api_key", value: "query-secret" }],
      },
      metadata: { credentialLabel: "Linear Finance" },
    });

    const bearer = customApiConnectionRequest({
      preview: {
        ...basePreview,
        auth: { kind: "http", providerDomain: "linear.example.test", scheme: "bearer" },
      },
      draft: { ...emptyCustomApiDraft(), credentialValue: "token-a" },
      providerDomain: "linear.example.test",
    });
    expect(bearer.credential).toEqual({
      placements: [
        {
          carrier: "header",
          name: "Authorization",
          value: "token-a",
          prefix: "Bearer ",
        },
      ],
    });

    const basic = customApiConnectionRequest({
      preview: {
        ...basePreview,
        auth: { kind: "http", providerDomain: "linear.example.test", scheme: "Basic" },
      },
      draft: { ...emptyCustomApiDraft(), username: "agent", password: "päss" },
      providerDomain: "linear.example.test",
    });
    expect(basic.credential).toEqual({
      placements: [
        expect.objectContaining({
          carrier: "header",
          name: "Authorization",
          prefix: "Basic ",
        }),
      ],
    });
  });

  test("offers only active exact-domain/ownership Connections and computes immutable update diffs", () => {
    const connections = [
      connection("00000000-0000-4000-8000-000000000001", "linear.example.test", null),
      connection("00000000-0000-4000-8000-000000000002", "linear.example.test", "subject-a"),
      connection("00000000-0000-4000-8000-000000000003", "evil-linear.example", null),
      connection("00000000-0000-4000-8000-000000000004", "linear.example.test", null, "oauth2"),
    ];
    expect(
      compatibleCustomApiConnections(
        connections,
        "linear.example.test",
        "workspace",
        basePreview,
      ).map((entry) => entry.id),
    ).toEqual(["00000000-0000-4000-8000-000000000001"]);
    expect(
      compatibleCustomApiConnections(
        connections,
        "linear.example.test",
        "workspace",
        null,
        "basic",
      ).map((entry) => entry.id),
    ).toEqual(["00000000-0000-4000-8000-000000000001"]);
    expect(
      compatibleCustomApiConnections(
        connections,
        "linear.example.test",
        "workspace",
        null,
        "bearer",
      ).map((entry) => entry.id),
    ).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000004"]);

    const instance = {
      capabilityId: basePreview.capabilityId,
      pluginKey: basePreview.pluginKey,
      installationVersion: 2,
      instanceId: "00000000-0000-4000-8000-000000000010",
      instanceKey: "linear-finance",
      displayName: "Linear — Finance",
      instanceVersion: 3,
      serverId: "api_linear_like__linear_finance",
      name: "Linear — Finance",
      description: null,
      protocol: "openapi",
      definitionId: basePreview.definitionId,
      definitionProvenance: "workspace",
      providerDomain: "linear.example.test",
      baseUrl: basePreview.baseUrl,
      sourceUrl: basePreview.sourceUrl,
      connected: true,
      requiresConnection: true,
      connectionId: connections[0]!.id,
      ownership: "workspace",
      allowedTools: ["issues_list", "issues_create"],
      toolCount: 2,
      approvalRequiredToolCount: 1,
      revisionId: "openapi:old",
      contentSha256: "b".repeat(64),
    } satisfies ApiIntegrationInstallationSummary;
    expect(
      customApiPreviewDiff(instance, {
        ...basePreview,
        tools: [
          basePreview.tools[0]!,
          { ...basePreview.tools[0]!, id: "issues_archive", name: "Archive issue" },
        ],
      }),
    ).toEqual({
      digestChanged: true,
      addedTools: ["issues_archive"],
      removedTools: ["issues_create"],
      unchangedTools: 1,
    });
  });

  test("keeps only previously allowed, still-available tools selected during update preview", () => {
    const instance = {
      capabilityId: basePreview.capabilityId,
      pluginKey: basePreview.pluginKey,
      installationVersion: 2,
      instanceId: "00000000-0000-4000-8000-000000000010",
      instanceKey: "linear-finance",
      displayName: "Linear — Finance",
      instanceVersion: 3,
      serverId: "api_linear_like__linear_finance",
      name: "Linear — Finance",
      description: null,
      protocol: "openapi",
      definitionId: basePreview.definitionId,
      definitionProvenance: "workspace",
      providerDomain: "linear.example.test",
      baseUrl: basePreview.baseUrl,
      sourceUrl: basePreview.sourceUrl,
      connected: true,
      requiresConnection: true,
      connectionId: "00000000-0000-4000-8000-000000000001",
      ownership: "workspace",
      allowedTools: ["issues_list", "issues_removed", "issues_deprecated"],
      toolCount: 3,
      approvalRequiredToolCount: 0,
      revisionId: "openapi:old",
      contentSha256: "b".repeat(64),
    } satisfies ApiIntegrationInstallationSummary;
    let state = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "update",
      instance,
      connection: null,
    });
    state = customApiFlowReducer(state, {
      type: "preview",
      preview: {
        ...basePreview,
        tools: [
          basePreview.tools[0]!,
          { ...basePreview.tools[0]!, id: "issues_new", name: "New issue operation" },
          {
            ...basePreview.tools[0]!,
            id: "issues_deprecated",
            name: "Deprecated operation",
            deprecated: true,
          },
        ],
      },
    });

    expect(state.selectedTools).toEqual(["issues_list"]);
  });

  test("rejects installation when no tools are selected", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, {
      type: "preview",
      preview: { ...basePreview, auth: { kind: "none" } },
    });
    state = customApiFlowReducer(state, { type: "tools", selectedTools: [] });
    expect(customApiInstallValidationError(state)).toContain("Select at least one tool");
  });

  test("rejects authenticated installation without an exact Connection", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "preview", preview: basePreview });
    expect(customApiInstallValidationError(state)).toContain("Connect an account");
  });
});

function connection(
  id: string,
  providerDomain: string,
  subjectId: string | null,
  kind: "api_key" | "oauth2" = "api_key",
) {
  return {
    id,
    accountId: "00000000-0000-4000-8000-000000000020",
    workspaceId: "00000000-0000-4000-8000-000000000021",
    subjectId,
    providerDomain,
    kind,
    status: "active" as const,
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: { credentialLabel: subjectId ? "Personal Linear" : "Workspace Linear" },
    createdBySubjectId: "subject-a",
    updatedBySubjectId: "subject-a",
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  };
}

describe("filterCustomApiInstances", () => {
  const instances = [
    customApiInstance("finance", "Linear - Finance", "linear.example.test"),
    customApiInstance("billing", "Stripe billing", "api.stripe.com"),
  ];

  test("a blank query keeps every installed instance", () => {
    expect(filterCustomApiInstances(instances, "   ").map((entry) => entry.instanceKey)).toEqual([
      "finance",
      "billing",
    ]);
  });

  test("a query narrows custom APIs like every other connector", () => {
    expect(filterCustomApiInstances(instances, "stripe").map((entry) => entry.instanceKey)).toEqual(
      ["billing"],
    );
    expect(
      filterCustomApiInstances(instances, "linear.example").map((entry) => entry.instanceKey),
    ).toEqual(["finance"]);
    expect(filterCustomApiInstances(instances, "nothing-here")).toEqual([]);
  });
});

function customApiInstance(
  instanceKey: string,
  displayName: string,
  providerDomain: string,
): ApiIntegrationInstallationSummary {
  return {
    capabilityId: `api:${instanceKey}`,
    pluginKey: `integration/${instanceKey}`,
    installationVersion: 1,
    instanceId: `instance-${instanceKey}`,
    instanceKey,
    displayName,
    instanceVersion: 1,
    serverId: `api_${instanceKey}`,
    name: displayName,
    description: null,
    protocol: "openapi",
    definitionId: instanceKey,
    definitionProvenance: "workspace",
    providerDomain,
    baseUrl: `https://${providerDomain}/`,
    sourceUrl: null,
    connected: true,
    requiresConnection: true,
    connectionId: "connection-1",
    ownership: "workspace",
    allowedTools: [],
    toolCount: 0,
    approvalRequiredToolCount: 0,
    revisionId: "rev-1",
    contentSha256: "sha-1",
  } as unknown as ApiIntegrationInstallationSummary;
}

describe("custom API sign-in app form", () => {
  const stored: CustomApiOAuthApp = {
    providerDomain: "api.example.test",
    authorizationUrl: "https://login.example.test/authorize",
    tokenUrl: "https://login.example.test/token",
    clientId: "client-1",
    hasClientSecret: true,
    tokenEndpointAuthMethod: "client_secret_post",
    scopes: ["offline_access", "api://example/access_as_user"],
    sendResourceParameter: false,
    resource: null,
    redirectUri: "https://app.example.test/v1/integrations/provider-oauth/callback",
    version: 3,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };

  test("a successful save or removal updates the list without needing a reload", () => {
    const other = { ...stored, providerDomain: "other.example.test" };
    const list = { apps: [stored, other], redirectUri: stored.redirectUri };
    const edited = { ...stored, clientId: "client-2", version: 4 };
    expect(withSavedCustomApiOAuthApp(list, edited).apps).toEqual([edited, other]);
    const added = { ...stored, providerDomain: "new.example.test", version: 1 };
    expect(withSavedCustomApiOAuthApp(list, added).apps).toEqual([stored, other, added]);
    // A list that never loaded still gets the saved app and its redirect URI.
    expect(withSavedCustomApiOAuthApp(null, edited)).toEqual({
      apps: [edited],
      redirectUri: edited.redirectUri,
    });
    expect(withoutCustomApiOAuthApp(list, stored.providerDomain)!.apps).toEqual([other]);
    expect(withoutCustomApiOAuthApp(null, stored.providerDomain)).toBeNull();
  });

  test("a slow read never brings back an app removed after it started", () => {
    const reads = new CustomApiOAuthAppReads();
    const opening = reads.startRead();
    // Save succeeds; its reload starts.
    const afterSave = reads.writeSucceeded(reads.writeScope())!;
    expect(reads.isCurrent(opening)).toBe(false);
    // Remove succeeds while that reload is still in flight; its reload starts.
    const afterRemove = reads.writeSucceeded(reads.writeScope())!;
    // The reloads answer in reverse order: only the newest applies.
    expect(reads.isCurrent(afterRemove)).toBe(true);
    expect(reads.isCurrent(afterSave)).toBe(false);
  });

  test("another workspace discards reads in flight and a write's late result", () => {
    const reads = new CustomApiOAuthAppReads();
    const read = reads.startRead();
    const scope = reads.writeScope();
    reads.changeWorkspace();
    expect(reads.isCurrent(read)).toBe(false);
    expect(reads.writeSucceeded(scope)).toBeNull();
    expect(reads.isCurrent(reads.startRead())).toBe(true);
  });

  test("revisions compare by version and update time, and absence by itself", () => {
    expect(sameCustomApiOAuthAppRevision(stored, { ...stored })).toBe(true);
    expect(sameCustomApiOAuthAppRevision(stored, { ...stored, version: 4 })).toBe(false);
    // Removed and set up again can restart at the same version.
    expect(
      sameCustomApiOAuthAppRevision(stored, { ...stored, updatedAt: "2026-12-20T00:00:00.000Z" }),
    ).toBe(false);
    expect(sameCustomApiOAuthAppRevision(null, null)).toBe(true);
    expect(sameCustomApiOAuthAppRevision(stored, null)).toBe(false);
  });

  test("a new app starts from the API's declared scopes and never from a secret", () => {
    const draft = customApiOAuthAppDraft(null, ["read", "write"]);
    expect(draft.scopes).toBe("read write");
    expect(draft.clientSecret).toBe("");
    expect(draft.sendResourceParameter).toBe(false);
    expect(customApiOAuthAppDraft(stored).clientSecret).toBe("");
  });

  test("scopes split on spaces and new lines without duplicates, never on commas", () => {
    expect(parseCustomApiOAuthScopes(" a b\nc  a ")).toEqual(["a", "b", "c"]);
    // RFC 6749 section 3.3: a comma belongs to the scope name.
    expect(parseCustomApiOAuthScopes("read,write\nadmin")).toEqual(["read,write", "admin"]);
  });

  test("a new confidential app needs its secret; an edit with the same client keeps it", () => {
    const draft = { ...customApiOAuthAppDraft(null, ["read"]) };
    draft.authorizationUrl = stored.authorizationUrl;
    draft.tokenUrl = stored.tokenUrl;
    draft.clientId = "client-1";
    expect(customApiOAuthAppRequest(draft, null)).toEqual({ error: "Enter the client secret." });

    const edit = customApiOAuthAppRequest(customApiOAuthAppDraft(stored), stored);
    expect("request" in edit && edit.request).toEqual({
      authorizationUrl: stored.authorizationUrl,
      tokenUrl: stored.tokenUrl,
      clientId: "client-1",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: stored.scopes,
      sendResourceParameter: false,
      expectedVersion: 3,
    });

    const newClient = { ...customApiOAuthAppDraft(stored), clientId: "client-2" };
    expect(customApiOAuthAppRequest(newClient, stored)).toEqual({
      error: "Enter the client secret.",
    });
  });

  test("a public client sends no secret, and the resource is sent only when turned on", () => {
    const draft = {
      ...customApiOAuthAppDraft(stored),
      tokenEndpointAuthMethod: "none" as const,
      clientSecret: "typed-before-switching",
      sendResourceParameter: true,
      resource: "",
    };
    expect(customApiOAuthAppRequest(draft, stored)).toEqual({
      error: "Enter the resource to send, or turn the resource parameter off.",
    });
    const result = customApiOAuthAppRequest(
      { ...draft, resource: "https://api.example.test" },
      stored,
    );
    expect("request" in result && result.request.clientSecret).toBeUndefined();
    expect("request" in result && result.request.resource).toBe("https://api.example.test");
  });

  test("Reconnect renews the install's own sign-in Connection; anything else signs in anew", () => {
    const instance = {
      ...customApiInstance("finance", "Finance API", "api.example.test"),
      connectionId: "c1",
    };
    const original = {
      ...connection("c1", "API.example.test", null, "oauth2"),
      status: "needs_reauth" as const,
      metadata: { credentialRole: "custom_api_oauth" },
    };
    const reconnect = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "reconnect",
      instance,
      connection: original,
    });
    // An expired sign-in is exactly what Reconnect renews.
    expect(customApiSignInRenewal(reconnect, [original], "api.example.test")?.id).toBe("c1");
    // A pasted token, another provider, or a missing Connection signs in anew.
    const pasted = { ...connection("c1", "api.example.test", null, "oauth2") };
    expect(customApiSignInRenewal(reconnect, [pasted], "api.example.test")).toBeNull();
    expect(customApiSignInRenewal(reconnect, [original], "other.example.test")).toBeNull();
    expect(customApiSignInRenewal(reconnect, [], "api.example.test")).toBeNull();
    // Only Reconnect renews; a review of updates or a new API never does.
    const update = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "update",
      instance,
      connection: original,
    });
    expect(customApiSignInRenewal(update, [original], "api.example.test")).toBeNull();
  });

  test("before a preview, sign-in follows the API the source now names", () => {
    const graphql = {
      ...customApiInstance("finance", "Finance API", "api.example.test"),
      protocol: "graphql" as const,
      baseUrl: "https://api.example.test/graphql",
    };
    let state = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "reconnect",
      instance: graphql,
      connection: null,
    });
    expect(customApiSignInDomainBeforePreview(state)).toBe("api.example.test");
    // Back, then the endpoint moves to another host: sign-in follows it.
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { graphqlEndpoint: "https://graph.other.test/graphql" },
    });
    expect(customApiSignInDomainBeforePreview(state)).toBe("graph.other.test");

    // An OpenAPI spec on another host: the base URL names the API.
    const openapi = {
      ...customApiInstance("billing", "Billing API", "api.example.test"),
      baseUrl: "https://api.example.test/",
      sourceUrl: "https://docs.example.test/openapi.json",
    };
    state = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "reconnect",
      instance: openapi,
      connection: null,
    });
    expect(customApiSignInDomainBeforePreview(state)).toBe("api.example.test");
    // Without a base URL the installed domain holds while the source is unchanged...
    state = customApiFlowReducer(state, { type: "draft", patch: { baseUrl: "" } });
    expect(customApiSignInDomainBeforePreview(state)).toBe("api.example.test");
    // ...and an edited source names its own host.
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { url: "https://spec.new.test/openapi.json", openApiUrl: "" },
    });
    expect(customApiSignInDomainBeforePreview(state)).toBe("spec.new.test");
  });

  test("signing in again keeps the tools the person unchecked", () => {
    const tools = [
      { ...basePreview.tools[0]!, id: "read", safety: "read" as const },
      { ...basePreview.tools[0]!, id: "write", safety: "write" as const },
    ];
    const first = { ...basePreview, tools };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "preview", preview: first });
    expect(state.selectedTools).toEqual(["read", "write"]);
    state = customApiFlowReducer(state, { type: "tools", selectedTools: ["read"] });
    const signedIn = connection("c1", "linear.example.test", null, "oauth2");
    // The sign-in's preview also drops a tool the API no longer offers.
    const again = { ...basePreview, tools: [...tools, { ...tools[0]!, id: "admin" }] };
    for (const action of customApiPreviewActions(
      { kind: "preview", preview: again },
      { connection: signedIn, adopt: true, previewError: () => ({ type: "reset" }) },
    )) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.selectedTools).toEqual(["read"]);
    // A first preview through a sign-in still starts from every available tool.
    let fresh = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    for (const action of customApiPreviewActions(
      { kind: "preview", preview: first },
      { connection: signedIn, adopt: true, previewError: () => ({ type: "reset" }) },
    )) {
      fresh = customApiFlowReducer(fresh, action);
    }
    expect(fresh.selectedTools).toEqual(["read", "write"]);
  });

  test("a retried preview of the same API keeps the tool choice; another API starts over", () => {
    const tools = [
      { ...basePreview.tools[0]!, id: "read", safety: "read" as const },
      { ...basePreview.tools[0]!, id: "write", safety: "write" as const },
    ];
    const preview = { ...basePreview, tools };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "preview", preview });
    state = customApiFlowReducer(state, { type: "tools", selectedTools: ["read"] });
    const signedIn = connection("c1", "linear.example.test", null, "oauth2");
    // Sign in; the authenticated preview times out (the Connection is kept)...
    for (const action of [
      ...customApiPreviewStartActions(true),
      ...customApiPreviewActions(
        { kind: "error", error: "timed out" },
        {
          connection: signedIn,
          adopt: true,
          previewError: () => ({
            type: "preview_error",
            message: "timed out",
            authenticationMayBeRequired: true,
          }),
        },
      ),
    ]) {
      state = customApiFlowReducer(state, action);
    }
    // ...then Retry takes the ordinary path, which clears the preview while it loads.
    for (const action of [
      ...customApiPreviewStartActions(false),
      ...customApiPreviewActions(
        { kind: "preview", preview },
        { connection: signedIn, adopt: false, previewError: () => ({ type: "reset" }) },
      ),
    ]) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.selectedTools).toEqual(["read"]);
    // Another source starts from its defaults.
    state = customApiFlowReducer(state, {
      type: "preview",
      preview: { ...preview, sourceUrl: "https://other.example.test/openapi.json" },
    });
    expect(state.selectedTools).toEqual(["read", "write"]);
  });

  test("a sign-in's failed preview leaves no stale review to install from", () => {
    const read = { ...basePreview.tools[0]!, id: "read", safety: "read" as const };
    const write = { ...basePreview.tools[0]!, id: "write", safety: "write" as const };
    const preview = { ...basePreview, tools: [read, write] };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "preview", preview });
    state = customApiFlowReducer(state, { type: "tools", selectedTools: ["read"] });
    const signedIn = connection("c1", "linear.example.test", null, "oauth2");
    const options = {
      connection: signedIn,
      adopt: true,
      previewError: () => ({
        type: "preview_error" as const,
        message: "timed out",
        authenticationMayBeRequired: false,
      }),
    };
    for (const action of customApiPreviewActions({ kind: "error", error: "timed out" }, options)) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.preview).toBeNull();
    expect(state.selectedTools).toEqual([]);
    expect(state.connection?.id).toBe("c1");
    // A retry of the same source still gets the remembered choice.
    for (const action of customApiPreviewActions(
      { kind: "preview", preview },
      { ...options, adopt: false },
    )) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.selectedTools).toEqual(["read"]);
  });

  test("signing in to a second API keeps the first API's Connection", () => {
    const signIn = (
      state: CustomApiFlowState,
      url: string,
      connectionId: string,
      domain: string,
      subjectId: string | null,
    ) => {
      let next = customApiFlowReducer(state, { type: "draft", patch: { url } });
      for (const action of customApiPreviewActions(
        { kind: "error", error: "timed out" },
        {
          connection: connection(connectionId, domain, subjectId, "oauth2"),
          adopt: true,
          previewError: () => ({
            type: "preview_error",
            message: "timed out",
            authenticationMayBeRequired: false,
          }),
        },
      )) {
        next = customApiFlowReducer(next, action);
      }
      return next;
    };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "draft", patch: { protocol: "openapi" } });
    // A is a personal Connection, B a workspace one.
    state = signIn(
      state,
      "https://a.example.test/openapi.json",
      "ca",
      "a.example.test",
      "subject-a",
    );
    state = signIn(state, "https://b.example.test/openapi.json", "cb", "b.example.test", null);
    expect(customApiPreviewConnection(state)?.id).toBe("cb");
    expect(state.draft.ownership).toBe("workspace");
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { url: "https://a.example.test/openapi.json" },
    });
    expect(customApiPreviewConnection(state)?.id).toBe("ca");
    // A successful preview with A's Connection makes it the account shown on
    // Back and sent on Install, with its own ownership.
    for (const action of customApiPreviewActions(
      {
        kind: "preview",
        preview: {
          ...basePreview,
          providerDomain: "a.example.test",
          sourceUrl: "https://a.example.test/openapi.json",
        },
      },
      {
        connection: customApiPreviewConnection(state),
        adopt: false,
        previewError: () => ({
          type: "preview_error",
          message: "timed out",
          authenticationMayBeRequired: false,
        }),
      },
    )) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.connection?.id).toBe("ca");
    expect(state.draft.ownership).toBe("personal");
    expect(state.draft.connectionMode).toBe("existing");
    expect(state.draft.existingConnectionId).toBe("ca");
    expect(customApiPreviewConnection(state)?.id).toBe("ca");
    // A third API with no sign-in previews without either.
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { url: "https://c.example.test/openapi.json" },
    });
    expect(customApiPreviewConnection(state)).toBeNull();
  });

  test("coming back from another API keeps the first API's unchecked tools", () => {
    const read = { ...basePreview.tools[0]!, id: "read", safety: "read" as const };
    const write = { ...basePreview.tools[0]!, id: "write", safety: "write" as const };
    const apiA = { ...basePreview, tools: [read, write] };
    const apiB = {
      ...basePreview,
      providerDomain: "other.example.test",
      sourceUrl: "https://other.example.test/openapi.json",
      tools: [read, write],
    };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "preview", preview: apiA });
    state = customApiFlowReducer(state, { type: "tools", selectedTools: ["read"] });
    state = customApiFlowReducer(state, { type: "preview", preview: apiB });
    expect(state.selectedTools).toEqual(["read", "write"]);
    state = customApiFlowReducer(state, { type: "preview", preview: apiA });
    expect(state.selectedTools).toEqual(["read"]);
  });

  test("a signed-in Connection is left out once the source changes to another API", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { protocol: "openapi", url: "https://api.example.test/openapi.json" },
    });
    const signedIn = connection("c1", "api.example.test", null, "oauth2");
    // The sign-in's authenticated preview times out; the Connection is adopted.
    for (const action of customApiPreviewActions(
      { kind: "error", error: "timed out" },
      {
        connection: signedIn,
        adopt: true,
        previewError: () => ({
          type: "preview_error",
          message: "timed out",
          authenticationMayBeRequired: false,
        }),
      },
    )) {
      state = customApiFlowReducer(state, action);
    }
    // A retry of the same source sends it.
    expect(customApiPreviewConnection(state)?.id).toBe("c1");
    // Another API: Find tools leaves it out (the Connection itself stays saved).
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { url: "https://other.example.test/openapi.json" },
    });
    expect(customApiPreviewConnection(state)).toBeNull();
    expect(state.connection?.id).toBe("c1");
    // Another API's preview completes without it, leaving review/Install unbound...
    for (const action of customApiPreviewActions(
      {
        kind: "preview",
        preview: { ...basePreview, providerDomain: "other.example.test" },
      },
      { connection: null, adopt: false, previewError: () => ({ type: "reset" }) },
    )) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.connection).toBeNull();
    // ...and going back to the first source still uses the account just connected.
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { url: "https://api.example.test/openapi.json" },
    });
    expect(customApiPreviewConnection(state)?.id).toBe("c1");

    // An installed API's own Connection is kept while its source is edited.
    const installed = customApiInstance("finance", "Finance API", "api.example.test");
    let update = customApiFlowReducer(initialCustomApiFlowState(), {
      type: "edit",
      intent: "update",
      instance: installed,
      connection: { ...signedIn, id: "connection-1" },
    });
    update = customApiFlowReducer(update, {
      type: "draft",
      patch: { openApiUrl: "https://api.example.test/v2/openapi.json" },
    });
    expect(customApiPreviewConnection(update)?.id).toBe("connection-1");
  });

  test("signing in with another account never preselects tools it newly exposes", () => {
    const read = { ...basePreview.tools[0]!, id: "read", safety: "read" as const };
    const write = { ...basePreview.tools[0]!, id: "write", safety: "write" as const };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    // The first account's schema shows only the read tool; nothing is toggled.
    state = customApiFlowReducer(state, {
      type: "preview",
      preview: { ...basePreview, tools: [read] },
    });
    expect(state.selectedTools).toEqual(["read"]);
    // Another account's schema for the same API also has a write mutation.
    const signedIn = connection("c2", "linear.example.test", null, "oauth2");
    for (const action of customApiPreviewActions(
      { kind: "preview", preview: { ...basePreview, tools: [read, write] } },
      { connection: signedIn, adopt: true, previewError: () => ({ type: "reset" }) },
    )) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.selectedTools).toEqual(["read"]);
  });

  test("auto-detect ignores a hidden OpenAPI base URL", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { protocol: "openapi", baseUrl: "https://api.example.test/" },
    });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { protocol: "auto", url: "https://graph.other.test/graphql" },
    });
    expect(customApiSourceFromDraft(state.draft)).toEqual({
      kind: "auto",
      url: "https://graph.other.test/graphql",
    });
    expect(customApiSignInDomainBeforePreview(state)).toBe("graph.other.test");
  });

  test("auto-detect signs in to the URL it reads, not a hidden OpenAPI URL", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: {
        protocol: "openapi",
        openApiUrl: "https://docs.example.test/openapi.json",
        url: "https://docs.example.test/openapi.json",
      },
    });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { protocol: "auto", url: "https://graph.other.test/graphql" },
    });
    expect(customApiSignInDomainBeforePreview(state)).toBe("graph.other.test");
  });

  test("a sign-in's Connection joins the wizard only once its preview settles", () => {
    const signedIn = connection("c1", "api.example.test", null, "oauth2");
    const previewError = (error: unknown) => ({
      type: "preview_error" as const,
      message: String(error),
      authenticationMayBeRequired: false,
    });
    const options = { connection: signedIn, adopt: true, previewError };
    // Cancelled while loading: nothing changes, so a pasted-token fallback stays.
    expect(customApiPreviewActions({ kind: "superseded" }, options)).toEqual([]);
    const preview = { ...basePreview, providerDomain: "api.example.test" };
    expect(customApiPreviewActions({ kind: "preview", preview }, options)).toEqual([
      { type: "connection", connection: signedIn },
      { type: "preview", preview, connection: signedIn },
    ]);
    expect(customApiPreviewActions({ kind: "error", error: "boom" }, options)).toEqual([
      { type: "connection", connection: signedIn },
      { type: "phase", phase: "previewing", error: null },
      previewError("boom"),
    ]);
    // Without a sign-in to adopt, a preview just shows.
    expect(
      customApiPreviewActions({ kind: "preview", preview }, { ...options, adopt: false }),
    ).toEqual([{ type: "preview", preview, connection: signedIn }]);

    // Applied in order from the start of the read, a cancelled attempt leaves
    // the fallback draft and the preview it needs as they were.
    const oauthPreview = {
      ...basePreview,
      providerDomain: "api.example.test",
      auth: { kind: "oauth2" as const, providerDomain: "api.example.test", scopes: ["read"] },
    };
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "preview", preview: oauthPreview });
    state = customApiFlowReducer(state, { type: "phase", phase: "auth" });
    state = customApiFlowReducer(state, {
      type: "draft",
      patch: { ownership: "personal", credentialValue: "fallback-token" },
    });
    const before = state;
    for (const action of [
      ...customApiPreviewStartActions(true),
      ...customApiPreviewActions({ kind: "superseded" }, options),
    ]) {
      state = customApiFlowReducer(state, action);
    }
    expect(state).toEqual(before);
    expect(state.preview?.auth.kind).toBe("oauth2");
    // An ordinary read does clear the old preview while it loads.
    for (const action of customApiPreviewStartActions(false)) {
      state = customApiFlowReducer(state, action);
    }
    expect(state.preview).toBeNull();
  });

  test("the Connection in use sets the ownership that preview and Install send", () => {
    let state = customApiFlowReducer(initialCustomApiFlowState(), { type: "new" });
    state = customApiFlowReducer(state, { type: "draft", patch: { ownership: "personal" } });
    // A renewed workspace sign-in comes back: Install follows it, not the draft.
    state = customApiFlowReducer(state, {
      type: "connection",
      connection: connection("c1", "api.example.test", null, "oauth2"),
    });
    expect(state.draft.ownership).toBe("workspace");
  });

  test("only an active sign-in Connection with the chosen ownership counts", () => {
    const signIn = {
      ...connection("c1", "API.example.test", "subject-a", "oauth2"),
      metadata: { credentialRole: "custom_api_oauth" },
    };
    expect(isCustomApiOAuthConnection(signIn, "api.example.test", "personal")).toBe(true);
    expect(isCustomApiOAuthConnection(signIn, "api.example.test", "workspace")).toBe(false);
    expect(
      isCustomApiOAuthConnection(
        connection("c2", "api.example.test", "subject-a", "oauth2"),
        "api.example.test",
        "personal",
      ),
    ).toBe(false);
  });

  test("callback reasons read as words", () => {
    expect(customApiOAuthFailureMessage("provider_denied")).toContain("cancelled");
    expect(customApiOAuthFailureMessage("narrower_grant")).toContain("more access");
    expect(customApiOAuthFailureMessage("renewal_not_granted")).toContain("renewed access");
    expect(customApiOAuthFailureMessage("something_new")).toBe(
      "The sign-in didn't finish. Try again.",
    );
  });
});

describe("custom API sign-in attempts", () => {
  test("the return path names this attempt and drops an earlier attempt's result", () => {
    const path = customApiSignInReturnPath(
      {
        pathname: "/w/ws/capabilities",
        search:
          "?section=integrations&custom_api_oauth=success&connectionId=old&custom_api_attempt=old",
      },
      "attempt-2",
    );
    const params = new URLSearchParams(path.split("?")[1]);
    expect(path.startsWith("/w/ws/capabilities?")).toBe(true);
    expect(params.get("section")).toBe("integrations");
    expect(params.get("custom_api_attempt")).toBe("attempt-2");
    expect(params.get("custom_api_oauth")).toBeNull();
    expect(params.get("connectionId")).toBeNull();
  });

  test("a returned window reports its own attempt's result", () => {
    expect(
      customApiSignInResultFromSearch(
        "?custom_api_oauth=success&connectionId=c1&custom_api_attempt=a1",
      ),
    ).toEqual({ attempt: "a1", outcome: "success", connectionId: "c1" });
    // A sign-in without a refresh token says so.
    expect(
      customApiSignInResultFromSearch(
        "?custom_api_oauth=success&connectionId=c1&renewal=unavailable&custom_api_attempt=a1",
      ),
    ).toEqual({ attempt: "a1", outcome: "success", connectionId: "c1", renewalUnavailable: true });
    expect(
      customApiSignInResultFor(
        { attempt: "a1", outcome: "success", connectionId: "c1", renewalUnavailable: true },
        "a1",
      ),
    ).toEqual({ attempt: "a1", outcome: "success", connectionId: "c1", renewalUnavailable: true });
    expect(
      customApiSignInResultFromSearch(
        "?custom_api_oauth=error&reason=provider_denied&custom_api_attempt=a1",
      ),
    ).toEqual({ attempt: "a1", outcome: "error", reason: "provider_denied" });
    // Without an attempt (opened some other way) there is nothing to report.
    expect(customApiSignInResultFromSearch("?custom_api_oauth=success&connectionId=c1")).toBeNull();
  });

  test("only the waiting attempt's result counts, never a sibling sign-in's", () => {
    const mine = { attempt: "a1", outcome: "success", connectionId: "c1" } as const;
    expect(customApiSignInResultFor(mine, "a1")).toEqual(mine);
    expect(customApiSignInResultFor({ ...mine, attempt: "a2" }, "a1")).toBeNull();
    expect(customApiSignInResultFor({ attempt: "a1", outcome: "success" }, "a1")).toBeNull();
    expect(customApiSignInResultFor("a1", "a1")).toBeNull();
    expect(customApiSignInResultFor({ attempt: "a1", outcome: "error", reason: 3 }, "a1")).toEqual({
      attempt: "a1",
      outcome: "error",
      reason: null,
    });
  });
});

describe("one custom API sign-in attempt", () => {
  function fakeWindow() {
    return {
      closed: false,
      location: { href: "about:blank" },
      close() {
        this.closed = true;
      },
    };
  }
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  test("each attempt opens its own window", () => {
    expect(customApiSignInWindowName("a1")).not.toBe(customApiSignInWindowName("a2"));
  });

  test("a cancelled attempt's late start never steers a window or reaches the wizard", async () => {
    for (const late of ["answers", "fails"] as const) {
      const abort = new AbortController();
      const popup = fakeWindow();
      const start = deferred<{ authorizationUrl: string | null }>();
      const run = runCustomApiSignInAttempt({
        signal: abort.signal,
        popup,
        start: () => start.promise,
        result: new Promise<CustomApiSignInResult | null>(() => {}),
        findConnection: async () => null,
      });
      // The person cancels (or retries) while the start request is pending.
      abort.abort();
      if (late === "answers") start.resolve({ authorizationUrl: "https://login.example/first" });
      else start.reject(new Error("late failure"));
      expect(await run).toEqual({ kind: "superseded" });
      expect(popup.location.href).toBe("about:blank");
      expect(popup.closed).toBe(true);
    }
  });

  test("Cancel closes the window before a pending start answers", async () => {
    const abort = new AbortController();
    const popup = fakeWindow();
    const start = deferred<{ authorizationUrl: string | null }>();
    const run = runCustomApiSignInAttempt({
      signal: abort.signal,
      popup,
      start: () => start.promise,
      result: new Promise<CustomApiSignInResult | null>(() => {}),
      findConnection: async () => null,
    });
    abort.abort();
    expect(popup.closed).toBe(true);
    start.resolve({ authorizationUrl: "https://login.example/late" });
    expect(await run).toEqual({ kind: "superseded" });
    expect(popup.location.href).toBe("about:blank");
  });

  test("the deadline also covers a start request that never answers", async () => {
    const popup = fakeWindow();
    const start = deferred<{ authorizationUrl: string | null }>();
    const outcome = await runCustomApiSignInAttempt({
      signal: new AbortController().signal,
      popup,
      start: () => start.promise,
      // The deadline passes while the start request is still pending.
      result: Promise.resolve(null),
      findConnection: async () => null,
    });
    expect(outcome).toEqual({ kind: "failed", result: null });
    expect(popup.closed).toBe(true);
    // A start answer after the deadline steers nothing.
    start.resolve({ authorizationUrl: "https://login.example/late" });
    await Promise.resolve();
    expect(popup.location.href).toBe("about:blank");
  });

  test("no result in time closes the window", async () => {
    const popup = fakeWindow();
    const outcome = await runCustomApiSignInAttempt({
      signal: new AbortController().signal,
      popup,
      start: async () => ({ authorizationUrl: "https://login.example/authorize" }),
      // The ten-minute wait ends without a result.
      result: Promise.resolve(null),
      findConnection: async () => null,
    });
    expect(outcome).toEqual({ kind: "failed", result: null });
    expect(popup.closed).toBe(true);
  });

  test("a cancelled attempt ignores its window's late result", async () => {
    const abort = new AbortController();
    const popup = fakeWindow();
    const result = deferred<CustomApiSignInResult | null>();
    let looked = 0;
    const run = runCustomApiSignInAttempt({
      signal: abort.signal,
      popup,
      start: async () => ({ authorizationUrl: "https://login.example/a" }),
      result: result.promise,
      findConnection: async () => {
        looked += 1;
        return { id: "c1" };
      },
    });
    await Promise.resolve();
    abort.abort();
    result.resolve({ attempt: "a", outcome: "success", connectionId: "c1" });
    expect(await run).toEqual({ kind: "superseded" });
    expect(looked).toBe(0);
  });

  test("the current attempt signs in, or reports what went wrong", async () => {
    const popup = fakeWindow();
    expect(
      await runCustomApiSignInAttempt({
        signal: new AbortController().signal,
        popup,
        start: async () => ({ authorizationUrl: "https://login.example/a" }),
        result: Promise.resolve({ attempt: "a", outcome: "success", connectionId: "c1" }),
        findConnection: async (id) => ({ id }),
      }),
    ).toEqual({ kind: "connected", connection: { id: "c1" } });
    expect(popup.location.href).toBe("https://login.example/a");
    // A sign-in without a refresh token carries that to the wizard.
    expect(
      await runCustomApiSignInAttempt({
        signal: new AbortController().signal,
        popup: fakeWindow(),
        start: async () => ({ authorizationUrl: "https://login.example/a" }),
        result: Promise.resolve({
          attempt: "a",
          outcome: "success",
          connectionId: "c1",
          renewalUnavailable: true,
        }),
        findConnection: async (id) => ({ id }),
      }),
    ).toEqual({ kind: "connected", connection: { id: "c1" }, renewalUnavailable: true });

    const failing = fakeWindow();
    await expect(
      runCustomApiSignInAttempt({
        signal: new AbortController().signal,
        popup: failing,
        start: async () => {
          throw new Error("refused");
        },
        result: new Promise<CustomApiSignInResult | null>(() => {}),
        findConnection: async () => null,
      }),
    ).rejects.toThrow("refused");
    expect(failing.closed).toBe(true);
  });
});

describe("a sign-in attempt's preview", () => {
  test("a preview that returns after the wizard was closed leaves the next setup alone", async () => {
    // Sign-in finished and the preview read started; the person closes the
    // wizard (aborting the attempt) and starts another setup before it returns.
    const abort = new AbortController();
    const pending = Promise.withResolvers<string>();
    const read = previewForCustomApiAttempt({ signal: abort.signal, read: () => pending.promise });
    abort.abort();
    pending.resolve("previous API");
    expect(await read).toEqual({ kind: "superseded" });

    const failing = new AbortController();
    const rejected = Promise.withResolvers<string>();
    const failed = previewForCustomApiAttempt({
      signal: failing.signal,
      read: () => rejected.promise,
    });
    failing.abort();
    rejected.reject(new Error("401"));
    expect(await failed).toEqual({ kind: "superseded" });
  });

  test("the current attempt's preview and errors reach the wizard", async () => {
    const live = new AbortController();
    expect(
      await previewForCustomApiAttempt({ signal: live.signal, read: async () => "this API" }),
    ).toEqual({ kind: "preview", preview: "this API" });
    const error = new Error("401");
    expect(
      await previewForCustomApiAttempt({
        signal: live.signal,
        read: async () => {
          throw error;
        },
      }),
    ).toEqual({ kind: "error", error });
    expect(await previewForCustomApiAttempt({ read: async () => "no attempt" })).toEqual({
      kind: "preview",
      preview: "no attempt",
    });
  });
});
