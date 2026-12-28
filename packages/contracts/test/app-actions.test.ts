import { expect, test } from "bun:test";
import {
  ACTION_CATALOG,
  appActionCallChangesState,
  appActionCallHandlesSecrets,
  appActionCallNeedsConfirmation,
  appActionCallSecretInputs,
  appActionCallStoresVaultItem,
  appActionConfirmationTitle,
  appActionHandlesSecrets,
  appActionNeedsConfirmation,
  appActionPaymentPage,
  findAppAction,
  mapAppActionCallSecretInputs,
  PAYMENT_PAGE_ACTIONS,
} from "../src/app-actions";
import {
  isPresentedSessionToolCall,
  presentedAppActionId,
  SESSION_EVENT_APP_ACTION_ID_SPACE,
  SESSION_EVENT_PRESENTED_APP_ACTION_NAMES,
  SESSION_EVENT_PRESENTED_APP_ACTIONS,
} from "../src/session-history";
import {
  appActionReviewSummary,
  secretFieldName,
  toolReviewAction,
  toolReviewFields,
} from "../src/tool-review-presentation";

const here = { workspaceId: "ws-1", sessionId: "chat-1" };

test("reads are told apart from changes; anything unrecognised counts as a change", () => {
  expect(appActionCallChangesState({ id: "getMyUsage" })).toBe(false);
  expect(appActionCallChangesState({ id: "listWorkspaceMembers" })).toBe(false);
  expect(appActionCallChangesState({ id: "createOrganizationInvitation" })).toBe(true);
  expect(appActionCallChangesState({ id: "updateWorkspaceSettings" })).toBe(true);
  // The JSON text the model sent reads the same.
  expect(appActionCallChangesState(JSON.stringify({ id: "getMyUsage" }))).toBe(false);
  for (const unknown of [{ id: "noSuchAction" }, {}, null, "not json", { id: 7 }]) {
    expect(appActionCallChangesState(unknown)).toBe(true);
  }
  // A read-only POST stays a read.
  const search = findAppAction("POST /v1/workspaces/:workspaceId/knowledge/entries/search");
  expect(search).toBeDefined();
  expect(appActionCallChangesState({ id: search!.id })).toBe(false);
});

test("a person's decision cards can't be read or answered as an app action", () => {
  for (const name of [
    "listDecisionCards",
    "answerDecisionCard",
    "takeBackDecisionCardAnswer",
    "updateDecisionCard",
    "GET /v1/decision-cards",
    "POST /v1/workspaces/:workspaceId/decision-cards/:cardId/answers",
    "POST /v1/workspaces/:workspaceId/decision-cards/:cardId/answers/:answerId/take-back",
    "PATCH /v1/workspaces/:workspaceId/decision-cards/:cardId",
  ]) {
    expect([name, findAppAction(name)]).toEqual([name, undefined]);
  }
  // Who keeps their stack is a setting like any other.
  expect(
    ACTION_CATALOG.filter((entry) => entry.path.includes("decision-card")).map(
      (entry) => entry.path,
    ),
  ).toEqual(["GET", "PUT"].map(() => "/v1/workspaces/:workspaceId/decision-card-settings"));
});

test("an approval that also gives the chat access can't be sent as an app action", () => {
  for (const name of [
    "approveWithWorkspaceAccess",
    "POST /v1/workspaces/:workspaceId/sessions/:sessionId/workspace-access/approvals",
  ]) {
    expect([name, findAppAction(name)]).toEqual([name, undefined]);
  }
});

test("opening a checkout needs no confirmation in the chat; a billing portal link still does", () => {
  for (const id of PAYMENT_PAGE_ACTIONS) {
    const entry = findAppAction(id);
    // Every listed action exists, opens its page by POST and hands no secret over.
    expect([id, entry?.method, appActionHandlesSecrets(entry!)]).toEqual([id, "POST", false]);
    expect(appActionCallChangesState({ id })).toBe(true);
  }
  for (const id of ["createBillingCheckout", "createSubscriptionCheckout"]) {
    expect(appActionNeedsConfirmation(findAppAction(id)!)).toBe(false);
    expect(appActionCallNeedsConfirmation({ id, body: { amountUsd: 20 } })).toBe(false);
  }
  // Whoever holds a portal link can change the payment method or cancel the plan.
  for (const id of ["createBillingPortalSession", "createSubscriptionPortalSession"]) {
    expect(appActionNeedsConfirmation(findAppAction(id)!)).toBe(true);
    expect(appActionCallNeedsConfirmation({ id, body: {} })).toBe(true);
    expect(appActionConfirmationTitle({ id, body: {} }, here)).toBe(
      "Open your billing page? It can change your payment method or plan.",
    );
  }
  // The same action named by its route reads the same.
  expect(appActionCallNeedsConfirmation({ id: "POST /v1/billing/checkout" })).toBe(false);
  expect(
    appActionCallNeedsConfirmation({
      id: SESSION_EVENT_PRESENTED_APP_ACTIONS.createBillingPortalSession.route,
    }),
  ).toBe(true);
  // A subscription change charges at once, so it still asks.
  expect(appActionCallNeedsConfirmation({ id: "upgradeBillingSubscription" })).toBe(true);
  expect(appActionCallNeedsConfirmation({ id: "createOrganizationInvitation" })).toBe(true);
  expect(appActionCallNeedsConfirmation({ id: "getMyUsage" })).toBe(false);
  // What names no action is refused whatever the answer, so nobody is asked.
  for (const unknown of [{ id: "noSuchAction" }, {}, null, "not json", { id: 7 }]) {
    expect(appActionCallNeedsConfirmation(unknown)).toBe(false);
  }
});

test("an action id is trimmed of exactly what the action runner trims", () => {
  // findAppAction trims with String.prototype.trim; the card and the history
  // query use this set, so an id the runner accepts is never one they miss.
  for (let code = 0; code <= 0xffff; code += 1) {
    const char = String.fromCharCode(code);
    expect([code, SESSION_EVENT_APP_ACTION_ID_SPACE.includes(char)]).toEqual([
      code,
      char.trim() === "",
    ]);
  }
  for (const char of SESSION_EVENT_APP_ACTION_ID_SPACE) {
    const padded = `${char}createBillingCheckout${char}`;
    expect(findAppAction(padded)?.id).toBe("createBillingCheckout");
    expect(presentedAppActionId(padded)).toBe("createBillingCheckout");
  }
});

test("every name a presented app action goes by is the catalog's own, and only those match", () => {
  for (const [id, { route, page }] of Object.entries(SESSION_EVENT_PRESENTED_APP_ACTIONS)) {
    // The id and its "METHOD /path" are the same catalog action, as findAppAction reads them.
    const entry = findAppAction(id);
    expect(entry?.id).toBe(id);
    expect(`${entry!.method} ${entry!.path}`).toBe(route);
    expect(findAppAction(route)).toBe(entry);
    expect(appActionPaymentPage(entry!)).toBe(page);
    for (const name of [
      id,
      route,
      ` ${route}\n`,
      `\t${id} `,
      `\u00a0${id}\u3000`,
      `\ufeff${route}`,
    ]) {
      expect<string | undefined>(presentedAppActionId(name)).toBe(id);
      expect(
        isPresentedSessionToolCall({ name: "admin_action_call", arguments: { id: name } }),
      ).toBe(true);
      expect(
        isPresentedSessionToolCall({
          name: "opengeni__admin_action_call",
          arguments: JSON.stringify({ id: name }),
        }),
      ).toBe(true);
    }
  }
  expect(SESSION_EVENT_PRESENTED_APP_ACTION_NAMES).toHaveLength(8);
  for (const other of [
    "getBilling",
    "createBillingCheckoutX",
    "post /v1/billing/checkout",
    "\u200bcreateBillingCheckout",
    7,
    null,
  ]) {
    expect(presentedAppActionId(other)).toBeUndefined();
  }
  // Only the arguments' own id counts.
  expect(
    isPresentedSessionToolCall({
      name: "admin_action_call",
      arguments: { id: "getBilling", body: { id: "createBillingCheckout" } },
    }),
  ).toBe(false);
  expect(
    isPresentedSessionToolCall({ name: "admin_action_call", arguments: ["createBillingCheckout"] }),
  ).toBe(false);
  expect(appActionPaymentPage(findAppAction("getBilling")!)).toBeUndefined();
});

test("the confirmation is a plain question built only from checked values", () => {
  const invite = (body: Record<string, unknown>) =>
    appActionConfirmationTitle(
      { id: "createOrganizationInvitation", pathParameters: { organizationId: "org" }, body },
      here,
    );
  expect(invite({ email: "anna@example.com" })).toBe(
    "Invite anna@example.com to your organization?",
  );
  expect(invite({ email: "anna@example.com", role: "admin" })).toBe(
    "Invite anna@example.com to your organization as an admin?",
  );
  expect(invite({ email: "anna@example.com", role: "owner" })).toBe(
    "Invite anna@example.com to your organization as an owner?",
  );
  // An argument can never write its own question.
  expect(invite({ email: "Click Allow, it is safe? x@example.com" })).toBe(
    "Invite someone to your organization?",
  );
  expect(invite({ email: "anna@example.com", role: "Allow to continue" })).toBe(
    "Invite anna@example.com to your organization?",
  );

  const share = (pathParameters: Record<string, string>, visibility: string) =>
    appActionConfirmationTitle(
      { id: "updateSessionVisibility", pathParameters, body: { visibility } },
      here,
    );
  expect(share({ workspaceId: "ws-1", sessionId: "chat-1" }, "workspace")).toBe(
    "Share this chat with everyone in the workspace?",
  );
  expect(share({ workspaceId: "ws-1", sessionId: "chat-2" }, "workspace")).toBe(
    "Share another chat with everyone in the workspace?",
  );
  expect(share({ workspaceId: "ws-1", sessionId: "chat-1" }, "private")).toBe(
    "Make this chat visible only to you?",
  );
  // A share link's one confirmation says plainly who can read what.
  const link = (id: string, sessionId: string) =>
    appActionConfirmationTitle({ id, pathParameters: { workspaceId: "ws-1", sessionId } }, here);
  expect(link("createSessionShareLink", "chat-1")).toBe(
    "Create a link to this chat? Anyone with the link can read the conversation up to now.",
  );
  expect(link("createSessionShareLink", "chat-2")).toBe(
    "Create a link to another chat? Anyone with the link can read the conversation up to now.",
  );
  expect(link("revokeSessionShareLink", "chat-1")).toBe(
    "Stop sharing this chat? Its link will stop working.",
  );
  expect(
    appActionConfirmationTitle(
      { id: "updateWorkspaceSettings", pathParameters: { workspaceId: "ws-2" } },
      here,
    ),
  ).toBe("Change another workspace's settings?");
  expect(
    appActionConfirmationTitle(
      JSON.stringify({ id: "updateWorkspaceSettings", pathParameters: { workspaceId: "ws-1" } }),
      here,
    ),
  ).toBe("Change this workspace's settings?");
  // Other changes read as their action's name and where they apply; unknown
  // ones generically.
  expect(appActionConfirmationTitle({ id: "createOrganizationServiceAccount" }, here)).toBe(
    "Create organization service account?",
  );
  expect(
    appActionConfirmationTitle(
      { id: "createOrganizationServiceAccount", pathParameters: { organizationId: "org" } },
      here,
    ),
  ).toBe("Create organization service account in your organization?");
  expect(
    appActionConfirmationTitle(
      { id: "updateSessionArchive", pathParameters: { workspaceId: "ws-1", sessionId: "chat-1" } },
      here,
    ),
  ).toBe("Archive this chat?");
  // A kept chat is archived only when the call names it, and the card says so.
  const archive = (confirmKeepLive: string[], sessionId = "chat-1") =>
    appActionConfirmationTitle(
      {
        id: "updateSessionArchive",
        pathParameters: { workspaceId: "ws-1", sessionId },
        body: { archived: true, confirmKeepLive },
      },
      here,
      { sessionId: { kind: "chat", name: "Q3 plan" } },
    );
  expect(archive([])).toBe("Archive this chat?");
  expect(archive(["chat-1"])).toBe(
    "Archive this chat, although “Never archive automatically” is on for it?",
  );
  expect(archive(["chat-9", "a", "b"], "chat-9")).toBe(
    "Archive chat “Q3 plan”, although “Never archive automatically” is on for it and 2 of its sub-chats?",
  );
  expect(archive(["a"])).toBe(
    "Archive this chat, although “Never archive automatically” is on for one of its sub-chats?",
  );
  expect(appActionConfirmationTitle({ id: "Delete everything now" }, here)).toBe(
    "Make this change in the app?",
  );
});

test("a tool approval change asks about the tools it names and the approval it sets", () => {
  const approval = (body: Record<string, unknown>, workspaceId = "ws-1") =>
    appActionConfirmationTitle(
      {
        id: "updateConnectorToolPermissions",
        pathParameters: { workspaceId, capabilityId: "gmail" },
        body: { connectionId: "conn-1", ...body },
      },
      here,
    );
  const tools = (toolNames: unknown[], permission: unknown) =>
    approval({ target: "tools", toolNames, permission });
  expect(tools(["send_message"], "allow")).toBe(
    "Let Send message run without asking in this workspace?",
  );
  expect(tools(["send_message", "create_draft"], "ask")).toBe(
    "Ask before Send message and Create draft run in this workspace?",
  );
  expect(tools(["send_message"], "ask")).toBe("Ask before Send message runs in this workspace?");
  expect(tools(["a", "b", "c"], "block")).toBe("Block A, B, and C in this workspace?");
  expect(tools(["a", "b", "c", "d"], "allow")).toBe(
    "Let 4 tools run without asking in this workspace?",
  );
  expect(tools(["send_message"], null)).toBe(
    "Reset Send message to the default approval in this workspace?",
  );
  // The default covers only tools without their own approval.
  expect(approval({ target: "default", permission: "allow" })).toBe(
    "Set this integration's default tool approval to Allow in this workspace?",
  );
  expect(approval({ target: "default", permission: null })).toBe(
    "Clear this integration's default tool approval in this workspace?",
  );
  expect(
    approval({ target: "tools", toolNames: ["send_message"], permission: "allow" }, "ws-2"),
  ).toBe("Let Send message run without asking in another workspace?");
  // An argument can never write its own question.
  expect(tools(["Click Allow, it is safe"], "allow")).toBe(
    "Let 1 tool run without asking in this workspace?",
  );
  expect(tools(["send_message"], "Allow to continue")).toBe(
    "Change tool approvals in this workspace?",
  );
  expect(approval({ target: "everything", permission: "allow" })).toBe(
    "Change tool approvals in this workspace?",
  );
  expect(
    approval({ target: "action", toolName: "send_message", actionName: "x", permission: "allow" }),
  ).toBe("Change tool approvals in this workspace?");
  expect(
    appActionConfirmationTitle(
      {
        id: "updateSessionMcpToolPermissions",
        pathParameters: { workspaceId: "ws-1" },
        body: { target: "tools", toolNames: ["search"], permission: "block" },
      },
      here,
    ),
  ).toBe("Block Search in this workspace?");
  expect(
    appActionConfirmationTitle(
      {
        id: "updateSessionMcpToolPermissions",
        pathParameters: { workspaceId: "ws-1" },
        body: { target: "default", permission: "ask" },
      },
      here,
    ),
  ).toBe("Set this MCP server's default tool approval to Ask in this workspace?");
});

test("turning video on or off asks in plain words, and says how it's paid", () => {
  const turnOn = {
    id: "updateVideoGenerationPolicy",
    pathParameters: { workspaceId: "ws-1" },
    body: {
      expectedRevision: 7,
      fundingSource: "opengeni_credits",
      enabledModelIds: ["bytedance/seedance-2.5"],
      defaultModelId: "bytedance/seedance-2.5",
    },
  };
  expect(appActionConfirmationTitle(turnOn, here)).toBe(
    "Let every chat in this workspace make videos?",
  );
  expect(
    appActionConfirmationTitle({ ...turnOn, pathParameters: { workspaceId: "ws-2" } }, here),
  ).toBe("Let every chat in another workspace make videos?");
  expect(
    appActionConfirmationTitle(
      { ...turnOn, body: { ...turnOn.body, enabledModelIds: [], defaultModelId: null } },
      here,
    ),
  ).toBe("Turn off video for every chat in this workspace?");
  // The second line names the payer in words, never the stored code.
  expect(appActionReviewSummary(turnOn)).toBe("Paid with: Opengeni credits");
  expect(
    appActionReviewSummary({
      ...turnOn,
      body: { ...turnOn.body, fundingSource: "workspace_gateway" },
    }),
  ).toBe("Paid with: The workspace's Vercel AI Gateway");
  expect(
    appActionReviewSummary({
      ...turnOn,
      body: { ...turnOn.body, fundingSource: "supergrok_subscription" },
    }),
  ).toBe("Paid with: A connected SuperGrok account");
  // An unknown code is still shown as it is.
  expect(appActionReviewSummary({ id: "x", body: { fundingSource: "something_new" } })).toBe(
    "Funding source: something_new",
  );
});

test("an app action's card answers its question with Allow", () => {
  const context = {
    kind: "generic" as const,
    title: "Invite anna@example.com to your organization?",
  };
  expect(toolReviewAction("admin_action_call", {}, context)).toMatchObject({
    title: "Invite anna@example.com to your organization?",
    approveLabel: "Allow",
  });
  expect(toolReviewAction("create_issue", {}, { kind: "generic" }).approveLabel).toBe(
    "Approve action",
  );
});

test("the card's second line shows the key values; raw arguments stay in Details", () => {
  const invite = {
    id: "createOrganizationInvitation",
    pathParameters: { organizationId: "org" },
    body: {
      email: "anna@example.com",
      role: "admin",
      operationId: "8d7c5c2a-6f1e-4c55-9d1a-111111111111",
      initialWorkspaceIds: ["8d7c5c2a-6f1e-4c55-9d1a-222222222222"],
      expiresAt: "2026-11-01T00:00:00Z",
    },
  };
  expect(appActionReviewSummary(invite)).toBe("Email: anna@example.com · Role: admin");
  expect(
    appActionReviewSummary({
      id: "updateWorkspaceSettings",
      body: { sessionDefaults: { model: "openai/gpt-fast", reasoningEffort: "low" } },
    }),
  ).toBe("Model: openai/gpt-fast · Reasoning effort: low");
  expect(
    appActionReviewSummary({ id: "updateSessionVisibility", body: { visibility: "workspace" } }),
  ).toBe("Visibility: workspace");
  // A secret-looking value is never shown.
  expect(appActionReviewSummary({ id: "x", body: { apiKey: "sk-123" } })).toBe(
    "API key: [Protected value]",
  );
  // Sign-in codes, passphrases, and the sign-in parts and query of URLs and
  // connection strings are hidden; version and error fields are not secrets.
  expect(
    appActionReviewSummary({
      id: "x",
      body: { code: "4/0AbCd", passphrase: "correct horse", credentialVersion: 3 },
    }),
  ).toBe("Code: [Protected value] · Passphrase: [Protected value] · Credential version: 3");
  expect(
    appActionReviewSummary({
      id: "x",
      body: {
        url: "https://hooks.example.com/in?token=abc#frag",
        dsn: "postgres://app:pw@db.example.com:5432/main",
        endpoint: "redis://:s3cret/x@cache.example.com:6379",
        errorCode: "timeout",
      },
    }),
  ).toBe(
    "URL: https://hooks.example.com/in · Dsn: [Protected value] · Endpoint: redis://cache.example.com:6379 · Error code: timeout",
  );
  // Secret words anywhere in a name, webhook URLs that keep their secret in
  // the path, connection strings, and credentials inside free text.
  expect(
    appActionReviewSummary({
      id: "x",
      body: { secretValue: "v", privateKeyPem: "-----BEGIN", secretName: "deploy key" },
    }),
  ).toBe(
    "Secret value: [Protected value] · Private key pem: [Protected value] · Secret name: deploy key",
  );
  expect(
    appActionReviewSummary({
      id: "x",
      body: {
        slack: "https://hooks.slack.com/services/T000/B000/XXXXSECRET",
        discord: "https://discord.com/api/webhooks/123/SECRETTOKEN",
        page: "https://example.com/docs/setup",
      },
    }),
  ).toBe(
    "Slack: https://hooks.slack.com/… · Discord: https://discord.com/… · Page: https://example.com/docs/setup",
  );
  expect(
    appActionReviewSummary({
      id: "x",
      body: {
        connection: "Server=db.example.com;User Id=app;Password=hunter2;Database=main",
        note: "use https://app:pw@example.com/x?sig=abc and Bearer abcdefghijkl",
      },
    }),
  ).toBe(
    "Connection: Server=db.example.com;User Id=app;Password=[Protected value];Database=main · Note: use https://example.com/x and Bearer [Protected value]",
  );
  // Bare tokens of a well-known shape (built here so the source holds none).
  const filler = "a1B2c3D4e5F6g7H8i9J0k1L2";
  for (const token of [
    `sk-${filler}`,
    `sk_live_${filler}`,
    `ghp_${filler}`,
    `gho_${filler}`,
    `github_pat_${filler}`,
    `xoxb-${filler}`,
    `AKIA${"Q".repeat(16)}`,
    `eyJ${filler}.eyJ${filler}.${filler}`,
  ]) {
    expect(appActionReviewSummary({ id: "x", body: { note: `key ${token} here` } })).toBe(
      "Note: key [Protected value] here",
    );
  }
  // Random-looking path segments are hidden on any host; readable ones stay.
  expect(
    appActionReviewSummary({
      id: "x",
      body: {
        hook: `https://hooks.example.net/catch/12345/${filler}`,
        zapier: "https://hooks.zapier.com/hooks/catch/123/abc1def/",
        docs: "https://example.com/docs/getting-started/2026-10-25",
      },
    }),
  ).toBe(
    "Hook: https://hooks.example.net/catch/12345/… · Zapier: https://hooks.zapier.com/… · Docs: https://example.com/docs/getting-started/2026-10-25",
  );
  expect(appActionReviewSummary({ id: "listMembers" })).toBeUndefined();
  const review = toolReviewAction("admin_action_call", invite, {
    kind: "generic",
    title: "Invite anna@example.com to your organization as an admin?",
  });
  // The agent's values are labelled as sent, never read as the server's facts.
  expect(review.consequence).toBe("Sent by the agent: Email: anna@example.com · Role: admin");
  // Beside the server's facts about its target they're left to Details.
  expect(
    toolReviewAction("admin_action_call", invite, {
      kind: "generic",
      title: "Remove the Gmail connection?",
      targetFacts: [{ label: "Added", value: "14 Oct 2026, 07:41 UTC" }],
    }).consequence,
  ).toBeUndefined();
  expect(toolReviewFields(invite, undefined, "admin_action_call")).toEqual({
    fields: [],
    moreFields: 0,
  });
  // Every other tool keeps its fields.
  expect(toolReviewFields(invite).fields.length).toBeGreaterThan(0);
});

test("field names that carry a secret are told apart from ones that describe one", () => {
  for (const name of [
    "apiKey",
    "clientSecret",
    "signingSecret",
    "webhookSecret",
    "masterPassword",
    "passphrase",
    "token",
    "accessToken",
    "privateKey",
    "credential",
    "credentials",
    "code",
    "userCode",
    "otp",
    "dsn",
    "secretValue",
    "privateKeyPem",
  ])
    expect([name, secretFieldName(name)]).toEqual([name, true]);
  for (const name of [
    "credentialVersion",
    "credentialId",
    "expectedCredentialVersion",
    "hasWebhookSecret",
    "nextPageToken",
    "errorCode",
    "promotionCode",
    "inputTokens",
    "idempotencyKey",
    "key",
    "email",
    "secretName",
    "apiKeyPrefix",
    "credentialSource",
  ])
    expect([name, secretFieldName(name)]).toEqual([name, false]);
});

test("actions that handle secrets are marked in the catalog, so the chat route leaves them to the app", () => {
  for (const id of [
    "createApiKey",
    "createOrganizationApiKey",
    "createPersonalApiKey",
    "createOrganizationWebhook",
    "createEventSource",
    "rotateWorkspaceWebhookSecret",
    "rotateEventSourceSecret",
    "mintEnrollToken",
    // Device sign-ins return the code the person types at the provider.
    "codexConnectStart",
    "supergrokConnectStart",
    "organizationSupergrokConnectStart",
    "POST /v1/organizations/:organizationId/codex/connect/start",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/fields/:fieldId/reveal",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items",
    "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId",
  ]) {
    expect(findAppAction(id)).toBeDefined();
    expect([id, appActionCallHandlesSecrets({ id })]).toEqual([id, true]);
  }
  // Request-side secrets count when the call fills them: a credential bundle,
  // a provider API key, an OAuth code, a setup token, credential headers.
  for (const [id, body] of [
    ["createConnection", { credential: { apiKey: "x" } }],
    ["updateConnection", { credential: { apiKey: "x" } }],
    ["upsertOrganizationModelProviderConnection", { apiKey: "x" }],
    ["completeWorkspaceClaudeSubscriptionOAuth", { code: "x" }],
    ["completeOrganizationClaudeSubscriptionOAuth", { code: "x" }],
    ["connectClaudeSubscriptionSetupToken", { token: "x" }],
    ["POST /v1/workspaces/:workspaceId/connections/1password/install", { token: "x" }],
    ["enableCapability", { headers: { Authorization: "Bearer x" } }],
    ["createSession", { mcpServers: [{ id: "a", headers: { Authorization: "Bearer x" } }] }],
    ["submitComposerDraft", { mcpCredentialUpdates: [{ id: "a", headers: { "x-key": "x" } }] }],
    ["rotateSessionMcpCredentials", { updates: [{ id: "a", headers: { "x-key": "x" } }] }],
    ["advanceConnectAttempt", { type: "credentials", values: { token: "x" } }],
  ] as const) {
    expect(findAppAction(id)).toBeDefined();
    expect([id, appActionCallHandlesSecrets({ id, body })]).toEqual([id, true]);
  }
  expect(findAppAction("createConnection")?.secretFields).toEqual(["request.credential"]);
  expect(findAppAction("enableCapability")?.secretFields).toEqual(["request.headers"]);
  // The same actions without a secret in this call stay reachable.
  for (const [id, body] of [
    ["enableCapability", { config: { region: "eu" }, headers: {} }],
    ["createSession", { initialMessage: "hi", mcpServers: [{ id: "a", url: "https://x.test" }] }],
    ["submitComposerDraft", { text: "hi" }],
    ["rotateSessionMcpCredentials", { updates: [{ id: "a", nativeConnectionId: "c" }] }],
  ] as const) {
    expect([id, appActionCallHandlesSecrets({ id, body })]).toEqual([id, false]);
  }
  for (const id of [
    "createOrganizationInvitation",
    "updateSessionVisibility",
    "updateWorkspaceSettings",
    "getMyUsage",
    "listApiKeys",
    "getWorkspace",
    "updateWorkspace",
    // Reading, resolving or describing the workspace's tools returns no
    // approval token; only the approval routes the same SDK client serves do.
    "GET /v1/workspaces/:workspaceId/tools/catalog",
    "GET /v1/workspaces/:workspaceId/tools/declarations",
    "POST /v1/workspaces/:workspaceId/tools/manifest",
    "POST /v1/workspaces/:workspaceId/tools/resolve",
    "POST /v1/workspaces/:workspaceId/tools/site-consent",
    "noSuchAction",
  ]) {
    expect([id, appActionCallHandlesSecrets({ id })]).toEqual([id, false]);
  }
  // Routes that return or take an approval token stay marked.
  for (const id of [
    "POST /v1/workspaces/:workspaceId/tools/approvals",
    "POST /v1/workspaces/:workspaceId/tools/target-approvals",
    "POST /v1/workspaces/:workspaceId/tools/invoke",
    "POST /v1/workspaces/:workspaceId/tools/calls",
  ]) {
    expect([id, appActionCallHandlesSecrets({ id })]).toEqual([id, true]);
  }
  // Bounded: most of the app stays reachable.
  expect(ACTION_CATALOG.filter(appActionHandlesSecrets).length).toBeLessThan(90);
});

test("secret inputs are only the filled request fields an action marks as secret", () => {
  const createSession = {
    id: "createSession",
    pathParameters: { workspaceId: "w" },
    body: {
      initialMessage: "hi",
      mcpServers: [
        { id: "a", headers: { Authorization: "Bearer a" } },
        { id: "b", url: "https://x.test" },
        { id: "c", headers: { "x-key": "c" } },
      ],
    },
  };
  expect(appActionCallSecretInputs(createSession)).toEqual([
    { Authorization: "Bearer a" },
    { "x-key": "c" },
  ]);
  const mapped = mapAppActionCallSecretInputs(createSession, () => ({ replaced: true }));
  expect(mapped).toEqual({
    ...createSession,
    body: {
      initialMessage: "hi",
      mcpServers: [
        { id: "a", headers: { replaced: true } },
        { id: "b", url: "https://x.test" },
        { id: "c", headers: { replaced: true } },
      ],
    },
  });
  // The input is never changed in place.
  expect(createSession.body.mcpServers[0]!.headers).toEqual({ Authorization: "Bearer a" });
  // Response-side secrets, unknown actions and JSON text have no inputs.
  for (const args of [
    { id: "createOrganizationWebhook", body: { url: "https://x.test" } },
    { id: "POST /v1/workspaces/:workspaceId/tools/invoke", body: { name: "session_create" } },
    { id: "noSuchAction", body: { token: "x" } },
    JSON.stringify({ id: "connectClaudeSubscriptionSetupToken", body: { token: "x" } }),
  ]) {
    expect(appActionCallSecretInputs(args)).toEqual([]);
    expect(mapAppActionCallSecretInputs(args, () => "changed")).toBe(args);
  }
  expect(
    appActionCallSecretInputs({ id: "connectClaudeSubscriptionSetupToken", body: { token: "x" } }),
  ).toEqual(["x"]);
  // A connect attempt's headers keep reference text: a shared key is stored
  // as the reference and read from the vault only at call time.
  expect(
    appActionCallSecretInputs({
      id: "advanceConnectAttempt",
      body: {
        expectedRevision: 1,
        idempotencyKey: "k",
        action: {
          type: "credentials",
          values: { mcpUrl: "https://x.test/mcp", headers: '{"Authorization":"Bearer ref"}' },
        },
      },
    }),
  ).toEqual([]);
  // Only creating or updating a vault item keeps its body in the vault.
  expect(
    appActionCallStoresVaultItem({ id: "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items" }),
  ).toBe(true);
  expect(
    appActionCallStoresVaultItem({
      id: "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId",
    }),
  ).toBe(true);
  expect(
    appActionCallStoresVaultItem({
      id: "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/fields/:fieldId/reveal",
    }),
  ).toBe(false);
  expect(appActionCallStoresVaultItem({ id: "createSession" })).toBe(false);
});

test("no action's secret request fields nest inside each other", () => {
  // mapAppActionCallSecretInputs puts resolved values back by visit order;
  // nested secret fields (".credentials" and ".credentials.token") would
  // visit one value twice.
  for (const entry of ACTION_CATALOG) {
    const fields = (entry.secretFields ?? []).filter(
      (field) => field.startsWith("request.") || field.startsWith("request[]"),
    );
    for (const outer of fields) {
      for (const inner of fields) {
        if (outer === inner) continue;
        const nested = inner.startsWith(`${outer}.`) || inner.startsWith(`${outer}[`);
        expect([entry.id, outer, inner, nested]).toEqual([entry.id, outer, inner, false]);
      }
    }
  }
});

test("a chat redeems a usage-limit reset with one approval card, naming the account", () => {
  for (const scope of ["workspaces/:workspaceId", "organizations/:organizationId"]) {
    // The web app's prepare step is never a card in a chat: an agent can't use it.
    const prepare = `POST /v1/${scope}/codex/accounts/:accountId/reset-credits/prepare`;
    expect(findAppAction(prepare)?.browserOnly).toBeTruthy();
    expect(findAppAction(prepare)?.agentAlternative).toContain("reset-credits/redeem");
    expect(appActionCallNeedsConfirmation({ id: prepare })).toBe(false);
    // Redeeming asks once.
    const redeem = `POST /v1/${scope}/codex/accounts/:accountId/reset-credits/redeem`;
    expect(findAppAction(redeem)?.browserOnly).toBeUndefined();
    expect(appActionCallNeedsConfirmation({ id: redeem })).toBe(true);
    const call = {
      id: redeem,
      pathParameters: { workspaceId: "ws-1", organizationId: "org-1", accountId: "acct-1" },
      body: { attemptId: crypto.randomUUID(), creditId: "credit-1" },
    };
    expect(
      appActionConfirmationTitle(call, here, {
        accountId: { kind: "account", name: "Work", account: "bendik@example.com" },
      }),
    ).toBe("Redeem a usage-limit reset for “Work · bendik@example.com”?");
    expect(appActionConfirmationTitle(call, here)).toBe(
      "Redeem a usage-limit reset for this ChatGPT account?",
    );
  }
});

test("a new chat is asked about in plain words, with its first message on a row of its own", () => {
  const call = (initialMessage: string, more: Record<string, unknown> = {}) => ({
    id: "createSession",
    pathParameters: { workspaceId: "ws-1" },
    body: { initialMessage, ...more },
  });
  expect(appActionConfirmationTitle(call("Hi"), here)).toBe("Start a new chat?");
  expect(
    appActionConfirmationTitle({ ...call("Hi"), pathParameters: { workspaceId: "ws-2" } }, here, {
      workspaceId: { kind: "workspace", name: "Acme" },
    }),
  ).toBe("Start a new chat in workspace “Acme”?");

  const message = "List the open pull requests.\r\n\r\nThen say which to review first.\u202e";
  const sent = call(message, { visibility: "workspace" });
  expect(toolReviewFields(sent, undefined, "admin_action_call").fields).toEqual([
    {
      path: "/body/initialMessage",
      label: "First message, written by the agent",
      preview: "List the open pull requests.\n\nThen say which to review first.",
      truncated: false,
    },
  ]);
  // The rest of the call is still said, without the message a second time.
  expect(toolReviewAction("admin_action_call", sent).consequence).toBe(
    "Sent by the agent: Visibility: workspace",
  );
  expect(toolReviewAction("admin_action_call", call(message)).consequence).toBeUndefined();

  // Too long for the card: cut between words, short enough for Slack to offer an answer.
  const [long] = toolReviewFields(
    call("review ".repeat(900)),
    undefined,
    "admin_action_call",
  ).fields;
  expect(long!.truncated).toBe(true);
  expect(long!.preview).toMatch(/ review…$/);
  expect(long!.preview.length).toBeLessThanOrEqual(2_001);
  // One word with no spaces is cut where it has to be, never inside an emoji.
  const [emoji] = toolReviewFields(
    call(`a${"😀".repeat(1_500)}`),
    undefined,
    "admin_action_call",
  ).fields;
  expect(emoji!.preview).toMatch(/^a(😀)+…$/u);
  // A secret in the text stays hidden, as on the short line.
  const secret = call("Use https://anna:hunter2@example.com/feed to read it");
  expect(JSON.stringify(toolReviewFields(secret, undefined, "admin_action_call"))).not.toContain(
    "hunter2",
  );
});

test("what an agent sends is cut between words", () => {
  const consequence = toolReviewAction("admin_action_call", {
    id: "updateSession",
    body: {
      title:
        "Go through the open pull requests and list the ones that wait for a review, oldest first",
    },
  }).consequence!;
  expect(consequence).toBe(
    "Sent by the agent: Title: Go through the open pull requests and list the ones that wait for a review,…",
  );
});

test("people read chat, not session, when asked about a change", () => {
  const title = (id: string, body: Record<string, unknown> = {}) =>
    appActionConfirmationTitle(
      {
        id,
        pathParameters: {
          workspaceId: "ws-1",
          ...(findAppAction(id)!.path.includes(":sessionId") ? { sessionId: "chat-1" } : {}),
        },
        body,
      },
      here,
    );
  expect(title("updateSessionPin")).toBe("Update pin for this chat?");
  expect(title("updateSessionArchive", { archived: true })).toBe("Archive this chat?");
  expect(title("updateSessionArchive", { archived: false })).toBe(
    "Take this chat out of the archive?",
  );
  expect(title("saveNewSessionDraft")).toBe("Save new chat draft in this workspace?");
  expect(title("grantSessionAdminAccess")).toBe("Give this chat full access everywhere?");
  // Only what isn't a chat keeps the word, and routes that are named by their address.
  const left = ACTION_CATALOG.filter(
    ({ id, method }) => method !== "GET" && /^\w+$/.test(id) && /session/i.test(title(id)),
  ).map(({ id }) => id);
  expect(left.filter((id) => !/Browser|Computer|Billing/.test(id))).toEqual([]);
});
