import type {
  ApiIntegrationInstallationSummary,
  ApiIntegrationPreview,
  IntegrationSource,
  ConnectionMetadata,
  ConnectionOwnership,
  CreateConnectionRequest,
  CustomApiOAuthApp,
  CustomApiOAuthTokenEndpointAuthMethod,
  ListCustomApiOAuthAppsResponse,
  SaveCustomApiOAuthAppRequest,
} from "@opengeni/react/app/types";
import { errorMessage } from "@opengeni/contracts/values";

export type CustomApiProtocol = "auto" | "openapi" | "graphql";
export type CustomApiAuthMethod = "bearer" | "basic" | "api_key";
export type CustomApiIntent = "create" | "update" | "reconnect";
export type CustomApiPhase =
  | "source"
  | "previewing"
  | "review"
  | "auth"
  | "creating_connection"
  | "installing";

export type CustomApiDraft = {
  url: string;
  advanced: boolean;
  protocol: CustomApiProtocol;
  openApiUrl: string;
  baseUrl: string;
  graphqlEndpoint: string;
  graphqlName: string;
  displayName: string;
  ownership: ConnectionOwnership;
  connectionMode: "new" | "existing";
  existingConnectionId: string;
  accountLabel: string;
  authMethod: CustomApiAuthMethod;
  credentialName: string;
  credentialCarrier: "header" | "query" | "cookie";
  credentialValue: string;
  username: string;
  password: string;
};

export type CustomApiFlowState = {
  open: boolean;
  phase: CustomApiPhase;
  intent: CustomApiIntent;
  draft: CustomApiDraft;
  preview: ApiIntegrationPreview | null;
  selectedTools: string[];
  /**
   * The tools chosen per API source, for the life of the wizard: what each
   * source's first preview showed, then the person's toggles. Every later
   * preview of a source (a sign-in, a retry, coming back from another API)
   * keeps its choice, limited to the tools it offers, and never adds newly
   * discovered ones; a source seen for the first time starts from defaults.
   */
  toolChoices: Readonly<Record<string, readonly string[]>>;
  /** The Connection the current preview, review and Install use. */
  connection: ConnectionMetadata | null;
  /**
   * Connections the wizard created or signed in, by the source each was made
   * for, for the life of the wizard. Kept apart from `connection`: previewing
   * or signing in to another API never forgets one, and returning to its
   * source uses it again (`customApiPreviewConnection`).
   */
  remembered: Readonly<Record<string, ConnectionMetadata>>;
  editingInstance: ApiIntegrationInstallationSummary | null;
  error: string | null;
};

export type CustomApiFlowAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "new"; draft?: Partial<CustomApiDraft> }
  | {
      type: "edit";
      intent: Exclude<CustomApiIntent, "create">;
      instance: ApiIntegrationInstallationSummary;
      connection: ConnectionMetadata | null;
    }
  | { type: "draft"; patch: Partial<CustomApiDraft> }
  | { type: "phase"; phase: CustomApiPhase; error?: string | null }
  | { type: "preview"; preview: ApiIntegrationPreview; connection?: ConnectionMetadata | null }
  | { type: "preview_error"; message: string; authenticationMayBeRequired: boolean }
  | { type: "connection"; connection: ConnectionMetadata }
  | { type: "tools"; selectedTools: string[] }
  | { type: "reset" };

export function emptyCustomApiDraft(): CustomApiDraft {
  return {
    url: "",
    advanced: false,
    protocol: "auto",
    openApiUrl: "",
    baseUrl: "",
    graphqlEndpoint: "",
    graphqlName: "",
    displayName: "",
    ownership: "personal",
    connectionMode: "new",
    existingConnectionId: "",
    accountLabel: "",
    authMethod: "bearer",
    credentialName: "Authorization",
    credentialCarrier: "header",
    credentialValue: "",
    username: "",
    password: "",
  };
}

export function initialCustomApiFlowState(): CustomApiFlowState {
  return {
    open: false,
    phase: "source",
    intent: "create",
    draft: emptyCustomApiDraft(),
    preview: null,
    selectedTools: [],
    toolChoices: {},
    connection: null,
    remembered: {},
    editingInstance: null,
    error: null,
  };
}

/** Identifies the source a draft names, or null while it names none. */
function customApiDraftSource(draft: CustomApiDraft): string | null {
  try {
    return JSON.stringify(customApiSourceFromDraft(draft));
  } catch {
    return null;
  }
}

/**
 * The Connection a preview of the current source sends. One the wizard made
 * for an earlier source is left out once the source changes (another API's
 * account would be refused); it stays saved and selectable.
 */
export function customApiPreviewConnection(state: CustomApiFlowState): ConnectionMetadata | null {
  const source = customApiDraftSource(state.draft);
  if (source !== null && Object.hasOwn(state.remembered, source)) {
    return state.remembered[source]!;
  }
  // A Connection made for another source would be refused for this one.
  const madeForAnother = Object.values(state.remembered).some(
    (connection) => connection.id === state.connection?.id,
  );
  return madeForAnother ? null : state.connection;
}

/** Identifies the API a preview read, so a tool choice follows it across previews. */
function customApiPreviewSource(preview: ApiIntegrationPreview): string {
  return JSON.stringify([
    preview.protocol,
    preview.providerDomain,
    preview.sourceUrl,
    preview.baseUrl,
  ]);
}

export function customApiFlowReducer(
  state: CustomApiFlowState,
  action: CustomApiFlowAction,
): CustomApiFlowState {
  switch (action.type) {
    case "open":
      return { ...state, open: true };
    case "close":
      return { ...state, open: false };
    case "new":
      return {
        ...initialCustomApiFlowState(),
        open: true,
        draft: { ...emptyCustomApiDraft(), ...action.draft },
      };
    case "edit": {
      const draft = customApiDraftForInstance(action.instance);
      return {
        ...initialCustomApiFlowState(),
        open: true,
        phase: action.intent === "reconnect" ? "auth" : "source",
        intent: action.intent,
        draft: {
          ...draft,
          connectionMode: action.intent === "reconnect" ? "new" : "existing",
          existingConnectionId: action.connection?.id ?? "",
          ownership: action.instance.ownership === "personal" ? "personal" : "workspace",
          accountLabel: `${action.instance.displayName} credential`,
        },
        connection: action.intent === "update" ? action.connection : null,
        editingInstance: action.instance,
      };
    }
    case "draft":
      return { ...state, draft: { ...state.draft, ...action.patch } };
    case "phase":
      return {
        ...state,
        phase: action.phase,
        ...(action.phase === "previewing" ? { preview: null, selectedTools: [] } : {}),
        error: action.error === undefined ? state.error : action.error,
      };
    case "preview": {
      const availableTools = action.preview.tools
        .filter((tool) => !tool.deprecated)
        .map((tool) => tool.id);
      const availableToolSet = new Set(availableTools);
      const source = customApiPreviewSource(action.preview);
      const choice = Object.hasOwn(state.toolChoices, source) ? state.toolChoices[source] : null;
      const selectedTools = choice
        ? choice.filter((tool) => availableToolSet.has(tool))
        : state.editingInstance
          ? state.editingInstance.allowedTools.filter((tool) => availableToolSet.has(tool))
          : availableTools;
      return {
        ...state,
        phase: "review",
        preview: action.preview,
        selectedTools,
        // The first preview of a source records what it shows, toggled or not,
        // so a later one (another account's schema) never adds tools to it.
        toolChoices: choice ? state.toolChoices : { ...state.toolChoices, [source]: selectedTools },
        connection: action.connection === undefined ? state.connection : action.connection,
        draft: {
          ...state.draft,
          displayName: state.draft.displayName.trim() || action.preview.name,
          // The account this preview read with (a source's remembered
          // Connection, say) is the one shown on Back and sent on Install.
          ...(action.connection
            ? {
                ownership: connectionOwnership(action.connection),
                connectionMode: "existing" as const,
                existingConnectionId: action.connection.id,
              }
            : {}),
        },
        error: null,
      };
    }
    case "preview_error":
      return {
        ...state,
        phase: action.authenticationMayBeRequired ? "auth" : "source",
        error: action.message,
      };
    case "connection":
      return {
        ...state,
        connection: action.connection,
        remembered: (() => {
          const source = customApiDraftSource(state.draft);
          return source === null
            ? state.remembered
            : { ...state.remembered, [source]: action.connection };
        })(),
        draft: {
          ...state.draft,
          // Preview and Install follow the Connection actually in use (a
          // renewal keeps its own ownership, whatever the draft said).
          ownership: connectionOwnership(action.connection),
          connectionMode: "existing",
          existingConnectionId: action.connection.id,
          credentialValue: "",
          username: "",
          password: "",
        },
        error: null,
      };
    case "tools":
      return {
        ...state,
        selectedTools: [...action.selectedTools],
        toolChoices: state.preview
          ? {
              ...state.toolChoices,
              [customApiPreviewSource(state.preview)]: [...action.selectedTools],
            }
          : state.toolChoices,
      };
    case "reset":
      return initialCustomApiFlowState();
  }
}

export function customApiSourceFromDraft(draft: CustomApiDraft): IntegrationSource {
  if (draft.protocol === "openapi") {
    const url = normalizeCustomApiUrl(draft.openApiUrl || draft.url);
    const baseUrl = optionalCustomApiUrl(draft.baseUrl);
    return { kind: "openapi", url, ...(baseUrl ? { baseUrl } : {}) };
  }
  if (draft.protocol === "graphql") {
    const endpoint = normalizeCustomApiUrl(draft.graphqlEndpoint || draft.url);
    const name = draft.graphqlName.trim();
    return { kind: "graphql", endpoint, ...(name ? { name } : {}) };
  }
  // The base URL is an OpenAPI-only field, hidden while detecting
  // automatically: a value left from OpenAPI must not steer detection.
  return { kind: "auto", url: normalizeCustomApiUrl(draft.url) };
}

export function customApiDraftForInstance(
  instance: ApiIntegrationInstallationSummary,
): CustomApiDraft {
  const draft = emptyCustomApiDraft();
  if (instance.protocol === "graphql") {
    return {
      ...draft,
      advanced: true,
      protocol: "graphql",
      url: instance.baseUrl,
      graphqlEndpoint: instance.baseUrl,
      graphqlName: instance.displayName,
      displayName: instance.displayName,
    };
  }
  return {
    ...draft,
    advanced: true,
    protocol: "openapi",
    url: instance.sourceUrl ?? instance.baseUrl,
    openApiUrl: instance.sourceUrl ?? instance.baseUrl,
    baseUrl: instance.baseUrl,
    displayName: instance.displayName,
  };
}

export function normalizeCustomApiUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Enter an API URL or domain.");
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("Enter a valid HTTP or HTTPS URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Custom APIs must use HTTP or HTTPS.");
  }
  url.hash = "";
  return url.toString();
}

function optionalCustomApiUrl(value: string): string | undefined {
  return value.trim() ? normalizeCustomApiUrl(value) : undefined;
}

export function customApiProviderDomain(draft: CustomApiDraft): string {
  const source = customApiSourceFromDraft(draft);
  const value =
    source.kind === "graphql"
      ? source.endpoint
      : source.kind === "openapi" || source.kind === "auto"
        ? source.url
        : (() => {
            throw new Error("A provider definition is not a custom API source.");
          })();
  return new URL(value).hostname.toLowerCase();
}

function hostOf(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  try {
    return new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`,
    ).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The API host a sign-in is for before a preview names it. A GraphQL endpoint
 * or an explicit base URL is the API itself, so its host wins. Otherwise, while
 * the source is still the one installed, the installed API's domain (its spec
 * may live on another host); after a source edit, the edited source's host.
 */
export function customApiSignInDomainBeforePreview(state: CustomApiFlowState): string | null {
  const { draft } = state;
  if (draft.protocol === "graphql") return hostOf(draft.graphqlEndpoint || draft.url);
  // Only OpenAPI shows (and sends) a base URL.
  const base = draft.protocol === "openapi" ? hostOf(draft.baseUrl) : null;
  if (base) return base;
  const instance = state.editingInstance;
  if (instance) {
    const installed = customApiDraftForInstance(instance);
    if (
      draft.protocol === installed.protocol &&
      draft.url.trim() === installed.url.trim() &&
      draft.openApiUrl.trim() === installed.openApiUrl.trim()
    ) {
      return instance.providerDomain.toLowerCase();
    }
  }
  return hostOf(draft.protocol === "openapi" ? draft.openApiUrl || draft.url : draft.url);
}

export function customApiAuthenticationMayBeRequired(
  source: IntegrationSource,
  error: unknown,
): boolean {
  if (source.kind !== "graphql" && source.kind !== "auto") return false;
  const message = errorMessage(error);
  return /graphql|introspection|supported openapi document/i.test(message);
}

export function connectionOwnership(connection: ConnectionMetadata): ConnectionOwnership {
  return connection.subjectId ? "personal" : "workspace";
}

export function compatibleCustomApiConnections(
  connections: ConnectionMetadata[] | null,
  providerDomain: string,
  ownership: ConnectionOwnership,
  preview: ApiIntegrationPreview | null,
  authMethod: CustomApiAuthMethod = "bearer",
): ConnectionMetadata[] {
  if (!connections) return [];
  const compatibleKinds = compatibleConnectionKinds(preview, authMethod);
  return connections.filter(
    (connection) =>
      connection.status === "active" &&
      connection.providerDomain.toLowerCase() === providerDomain.toLowerCase() &&
      connectionOwnership(connection) === ownership &&
      compatibleKinds.has(connection.kind),
  );
}

function compatibleConnectionKinds(
  preview: ApiIntegrationPreview | null,
  authMethod: CustomApiAuthMethod,
): ReadonlySet<ConnectionMetadata["kind"]> {
  if (!preview) {
    return authMethod === "bearer"
      ? new Set<ConnectionMetadata["kind"]>(["api_key", "oauth2"])
      : new Set<ConnectionMetadata["kind"]>(["api_key"]);
  }
  if (preview.auth.kind === "oauth2") {
    return new Set<ConnectionMetadata["kind"]>(["oauth2"]);
  }
  if (preview.auth.kind === "api_key" || preview.auth.kind === "http") {
    return new Set<ConnectionMetadata["kind"]>(["api_key"]);
  }
  return new Set<ConnectionMetadata["kind"]>();
}

export function customApiInstallValidationError(state: CustomApiFlowState): string | null {
  if (!state.preview) return "Preview the API before installing.";
  if (state.preview.auth.kind !== "none" && !state.connection) {
    return "Connect an account before installing this API.";
  }
  if (!state.draft.displayName.trim()) return "Enter an instance label before installing.";
  if (state.selectedTools.length === 0) {
    return "Select at least one tool before installing. An empty selection is never treated as all tools.";
  }
  return null;
}

export function customApiAuthenticationStepRequired(state: CustomApiFlowState): boolean {
  if (state.phase === "auth") return true;
  return Boolean(state.preview && state.preview.auth.kind !== "none" && !state.connection);
}

export function customApiConnectionLabel(connection: ConnectionMetadata): string {
  const metadata = connection.metadata;
  for (const key of [
    "credentialLabel",
    "providerDisplayName",
    "providerEmail",
    "accountLabel",
    "name",
  ]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const ownership = connection.subjectId ? "Personal" : "Workspace";
  const created = new Date(connection.createdAt);
  const date = Number.isNaN(created.getTime())
    ? "existing credential"
    : created.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  return `${ownership} ${connection.kind === "oauth2" ? "token" : "credential"} · ${date}`;
}

export function customApiConnectionRequest(input: {
  /** Only how the API authenticates is read. */
  preview: Pick<ApiIntegrationPreview, "auth"> | null;
  draft: CustomApiDraft;
  providerDomain: string;
}): CreateConnectionRequest {
  const { preview, draft, providerDomain } = input;
  const label =
    draft.accountLabel.trim() || `${draft.displayName.trim() || providerDomain} credential`;
  if (preview?.auth.kind === "oauth2") {
    const accessToken = requiredSecret(draft.credentialValue, "Enter the bearer access token.");
    return {
      providerDomain,
      kind: "oauth2",
      ownership: draft.ownership,
      credential: { access_token: accessToken, token_type: "Bearer" },
      grantedScopes: [...preview.auth.scopes],
      metadata: { credentialLabel: label, credentialRole: "api_integration_manual" },
    };
  }

  const placement = customApiCredentialPlacement(preview, draft);
  return {
    providerDomain,
    kind: "api_key",
    ownership: draft.ownership,
    credential: { placements: [placement] },
    grantedScopes: [],
    metadata: {
      credentialLabel: label,
      credentialRole: "api_integration_manual",
      authentication: draft.authMethod,
    },
  };
}

/**
 * Where a key goes and what is sent, as the API's authentication defines it
 * (or as chosen when the API doesn't say). An organization's key for an API
 * integration is placed the same way.
 */
export function customApiCredentialPlacement(
  preview: Pick<ApiIntegrationPreview, "auth"> | null,
  draft: Pick<
    CustomApiDraft,
    | "authMethod"
    | "credentialName"
    | "credentialCarrier"
    | "credentialValue"
    | "username"
    | "password"
  >,
): { carrier: "header" | "query" | "cookie"; name: string; value: string; prefix?: string } {
  if (preview?.auth.kind === "api_key") {
    return {
      carrier: preview.auth.carrier,
      name: preview.auth.name,
      value: requiredSecret(draft.credentialValue, `Enter the ${preview.auth.name} value.`),
    };
  }
  if (preview?.auth.kind === "http") {
    const scheme = preview.auth.scheme.trim();
    if (/^basic$/i.test(scheme)) return basicPlacement(draft);
    return {
      carrier: "header",
      name: "Authorization",
      value: requiredSecret(draft.credentialValue, `Enter the ${scheme} credential.`),
      prefix: `${/^bearer$/i.test(scheme) ? "Bearer" : scheme} `,
    };
  }
  if (draft.authMethod === "basic") return basicPlacement(draft);
  if (draft.authMethod === "api_key") {
    const name = draft.credentialName.trim();
    if (!name) throw new Error("Enter the credential name.");
    return {
      carrier: draft.credentialCarrier,
      name,
      value: requiredSecret(draft.credentialValue, "Enter the API credential value."),
    };
  }
  return {
    carrier: "header",
    name: "Authorization",
    value: requiredSecret(draft.credentialValue, "Enter the bearer token."),
    prefix: "Bearer ",
  };
}

function basicPlacement(draft: Pick<CustomApiDraft, "username" | "password">) {
  const username = draft.username.trim();
  if (!username) throw new Error("Enter the HTTP Basic username.");
  const password = requiredSecret(draft.password, "Enter the HTTP Basic password.");
  return {
    carrier: "header" as const,
    name: "Authorization",
    value: utf8Base64(`${username}:${password}`),
    prefix: "Basic ",
  };
}

function requiredSecret(value: string, message: string): string {
  if (!value) throw new Error(message);
  return value;
}

function utf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function customApiPreviewDiff(
  instance: ApiIntegrationInstallationSummary | null,
  preview: ApiIntegrationPreview,
): {
  digestChanged: boolean;
  addedTools: string[];
  removedTools: string[];
  unchangedTools: number;
} | null {
  if (!instance) return null;
  const before = new Set(instance.allowedTools);
  const after = new Set(preview.tools.filter((tool) => !tool.deprecated).map((tool) => tool.id));
  return {
    digestChanged: instance.contentSha256 !== preview.contentSha256,
    addedTools: [...after].filter((tool) => !before.has(tool)).sort(),
    removedTools: [...before].filter((tool) => !after.has(tool)).sort(),
    unchangedTools: [...after].filter((tool) => before.has(tool)).length,
  };
}

/**
 * The installed custom-API instances a search should still show. A blank query
 * keeps every instance; otherwise the same words the connector search uses are
 * matched against the account's name, its provider domain, and its base URL, so
 * searching for one connector never leaves the whole custom list on screen.
 */
export function filterCustomApiInstances(
  instances: ApiIntegrationInstallationSummary[],
  query: string,
): ApiIntegrationInstallationSummary[] {
  const term = query.trim().toLowerCase();
  if (!term) return instances;
  return instances.filter((instance) =>
    [instance.displayName, instance.name, instance.providerDomain, instance.baseUrl]
      .filter((value): value is string => typeof value === "string")
      .some((value) => value.toLowerCase().includes(term)),
  );
}

/**
 * The form an administrator fills in to give one custom API provider domain its
 * own OAuth sign-in app. The client secret is write-only: an edit starts with
 * an empty secret field, and leaving it empty keeps the stored one.
 */
export type CustomApiOAuthAppDraft = {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod;
  scopes: string;
  sendResourceParameter: boolean;
  resource: string;
};

export function customApiOAuthAppDraft(
  app: CustomApiOAuthApp | null,
  declaredScopes: readonly string[] = [],
): CustomApiOAuthAppDraft {
  return {
    authorizationUrl: app?.authorizationUrl ?? "",
    tokenUrl: app?.tokenUrl ?? "",
    clientId: app?.clientId ?? "",
    clientSecret: "",
    tokenEndpointAuthMethod: app?.tokenEndpointAuthMethod ?? "client_secret_post",
    scopes: (app?.scopes ?? declaredScopes).join(" "),
    sendResourceParameter: app?.sendResourceParameter ?? false,
    resource: app?.resource ?? "",
  };
}

/**
 * Scopes as typed: separated by spaces or new lines, duplicates dropped. Never
 * by commas: RFC 6749 section 3.3 allows a comma inside a scope name.
 */
export function parseCustomApiOAuthScopes(value: string): string[] {
  return [...new Set(value.split(/\s+/u).filter(Boolean))];
}

/**
 * The save request for a draft, or a message saying what is missing. The
 * server validates everything again; this only keeps an obviously incomplete
 * form from being sent.
 */
export function customApiOAuthAppRequest(
  draft: CustomApiOAuthAppDraft,
  existing: CustomApiOAuthApp | null,
): { request: SaveCustomApiOAuthAppRequest } | { error: string } {
  const authorizationUrl = draft.authorizationUrl.trim();
  const tokenUrl = draft.tokenUrl.trim();
  const clientId = draft.clientId.trim();
  const scopes = parseCustomApiOAuthScopes(draft.scopes);
  const resource = draft.resource.trim();
  if (!authorizationUrl || !tokenUrl) return { error: "Enter the authorization and token URLs." };
  if (!clientId) return { error: "Enter the client ID." };
  if (scopes.length === 0) return { error: "Enter at least one scope." };
  if (draft.sendResourceParameter && !resource) {
    return { error: "Enter the resource to send, or turn the resource parameter off." };
  }
  const publicClient = draft.tokenEndpointAuthMethod === "none";
  const clientSecret = publicClient ? "" : draft.clientSecret;
  // A stored secret is kept only for the same client ID; the server refuses otherwise.
  const keepsSecret = Boolean(existing?.hasClientSecret) && existing?.clientId === clientId;
  if (!publicClient && !clientSecret && !keepsSecret) {
    return { error: "Enter the client secret." };
  }
  return {
    request: {
      authorizationUrl,
      tokenUrl,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      tokenEndpointAuthMethod: draft.tokenEndpointAuthMethod,
      scopes,
      sendResourceParameter: draft.sendResourceParameter,
      ...(draft.sendResourceParameter ? { resource } : {}),
      ...(existing ? { expectedVersion: existing.version } : {}),
    },
  };
}

/** Whether two reads of a sign-in app are the same stored revision (absent counts as one). */
export function sameCustomApiOAuthAppRevision(
  a: CustomApiOAuthApp | null,
  b: CustomApiOAuthApp | null,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.providerDomain === b.providerDomain && a.version === b.version && a.updatedAt === b.updatedAt
  );
}

/**
 * The sign-in app list once a save has succeeded: the saved app replaces its
 * domain's entry (or joins the list). The write is the authority; a reload
 * afterwards is optional and may fail without undoing it.
 */
export function withSavedCustomApiOAuthApp(
  list: ListCustomApiOAuthAppsResponse | null,
  app: CustomApiOAuthApp,
): ListCustomApiOAuthAppsResponse {
  const apps = list?.apps ?? [];
  const replaced = apps.some((candidate) => candidate.providerDomain === app.providerDomain);
  return {
    apps: replaced
      ? apps.map((candidate) => (candidate.providerDomain === app.providerDomain ? app : candidate))
      : [...apps, app],
    redirectUri: list?.redirectUri ?? app.redirectUri,
  };
}

/**
 * Orders reads of the sign-in app list. A read applies only while it is the
 * newest one and the workspace is unchanged; a successful write or a change
 * of workspace makes every earlier read stale, so a slow response never
 * brings back an app the server no longer has (or another workspace's apps).
 */
export class CustomApiOAuthAppReads {
  private workspace = 0;
  private read = 0;

  /** Another workspace: reads still in flight no longer apply. */
  changeWorkspace(): void {
    this.workspace += 1;
    this.read += 1;
  }

  /** A new read, superseding every earlier one. */
  startRead(): { workspace: number; read: number } {
    this.read += 1;
    return { workspace: this.workspace, read: this.read };
  }

  isCurrent(ticket: { workspace: number; read: number }): boolean {
    return ticket.workspace === this.workspace && ticket.read === this.read;
  }

  /** Taken before a write, so its result applies only to the same workspace. */
  writeScope(): number {
    return this.workspace;
  }

  /**
   * A write succeeded: earlier reads become stale. Returns the read that may
   * follow it, or null when the workspace changed meanwhile and the write's
   * result no longer belongs on screen.
   */
  writeSucceeded(scope: number): { workspace: number; read: number } | null {
    if (scope !== this.workspace) return null;
    return this.startRead();
  }
}

/** The sign-in app list once a removal has succeeded. */
export function withoutCustomApiOAuthApp(
  list: ListCustomApiOAuthAppsResponse | null,
  providerDomain: string,
): ListCustomApiOAuthAppsResponse | null {
  if (!list) return list;
  return {
    ...list,
    apps: list.apps.filter((candidate) => candidate.providerDomain !== providerDomain),
  };
}

/**
 * The Connection a sign-in renews. On Reconnect of an API installed with a
 * custom API sign-in, that exact Connection: the callback then checks it is the
 * same account and keeps its refresh token, and every install using it is
 * fixed at once. Null means the sign-in creates a new Connection (a new
 * install, or one that used a pasted token).
 */
export function customApiSignInRenewal(
  state: CustomApiFlowState,
  connections: readonly ConnectionMetadata[] | null | undefined,
  providerDomain: string,
): ConnectionMetadata | null {
  if (state.intent !== "reconnect") return null;
  const connectionId = state.editingInstance?.connectionId;
  if (!connectionId) return null;
  const connection = connections?.find((candidate) => candidate.id === connectionId) ?? null;
  if (
    !connection ||
    connection.kind !== "oauth2" ||
    connection.metadata.credentialRole !== "custom_api_oauth" ||
    connection.providerDomain.toLowerCase() !== providerDomain.toLowerCase()
  ) {
    return null;
  }
  return connection;
}

/** Whether a connection is a custom API sign-in (not a pasted token) for this provider. */
export function isCustomApiOAuthConnection(
  connection: ConnectionMetadata,
  providerDomain: string,
  ownership: ConnectionOwnership,
): boolean {
  return (
    connection.kind === "oauth2" &&
    connection.status === "active" &&
    connection.providerDomain.toLowerCase() === providerDomain.toLowerCase() &&
    connectionOwnership(connection) === ownership &&
    connection.metadata.credentialRole === "custom_api_oauth"
  );
}

/** Custom API sign-in callback reasons, in words (never the raw code). */
export function customApiOAuthFailureMessage(reason: string | null): string {
  switch (reason) {
    case "provider_denied":
      return "Sign-in was cancelled or the account didn't grant access.";
    case "not_authorized":
      return "You no longer have permission to connect accounts in this workspace.";
    case "browser_mismatch":
      return "Finish the sign-in in the same browser you started it from.";
    case "account_mismatch":
      return "You signed in to a different account than the one being reconnected.";
    case "renewal_not_granted":
      return "This account is already connected and renews its access, but this sign-in didn't grant renewed access. Sign in again allowing offline access, or reconnect that account from its Connection.";
    case "narrower_grant":
      return "This account is already connected with more access than this sign-in granted, and its installs may need it. Grant the same access, or reconnect that account from its Connection to change it.";
    case "client_unavailable":
      return "The sign-in app changed while you were signing in. Try again.";
    case "token_exchange_failed":
      return "The API's sign-in server refused the sign-in. Ask an administrator to check the app's settings.";
    case "state_invalid":
      return "The sign-in link expired or was already used. Try again.";
    default:
      return "The sign-in didn't finish. Try again.";
  }
}

/**
 * Sign-in windows report how they finished on this same-origin channel. It
 * works when the identity provider's cross-origin isolation has severed the
 * window from the page that opened it, so `window.opener` and `popup.closed`
 * prove nothing.
 */
export const CUSTOM_API_SIGN_IN_CHANNEL = "opengeni-custom-api-sign-in";
/** The return-path parameter naming the one sign-in attempt a window belongs to. */
export const CUSTOM_API_SIGN_IN_ATTEMPT_PARAM = "custom_api_attempt";
/** Every parameter the callback (or the start) adds to the return path. */
export const CUSTOM_API_SIGN_IN_RESULT_PARAMS = [
  "custom_api_oauth",
  "reason",
  "connectionId",
  "providerDomain",
  "ownership",
  "renewal",
  CUSTOM_API_SIGN_IN_ATTEMPT_PARAM,
] as const;

/** Said when a sign-in returns no refresh token, so access can't renew itself. */
export const CUSTOM_API_NO_RENEWAL_TEXT =
  "The API didn't grant renewed access, so you'll sign in again when this access expires.";

/** What one sign-in window reports for its attempt. */
export type CustomApiSignInResult =
  | {
      attempt: string;
      outcome: "success";
      connectionId: string;
      /** The provider granted no refresh token: access ends when this token expires. */
      renewalUnavailable?: true;
    }
  | { attempt: string; outcome: "error"; reason: string | null };

/**
 * The return path for one sign-in attempt: the current page without an earlier
 * attempt's result, plus this attempt's ID. The server signs it into the state
 * and the callback returns to it, so the window reports exactly this attempt.
 */
export function customApiSignInReturnPath(
  location: { pathname: string; search: string },
  attempt: string,
): string {
  const params = new URLSearchParams(location.search);
  for (const key of CUSTOM_API_SIGN_IN_RESULT_PARAMS) params.delete(key);
  params.set(CUSTOM_API_SIGN_IN_ATTEMPT_PARAM, attempt);
  return `${location.pathname}?${params.toString()}`;
}

/** The result a window that returned from the callback reports, or null when it isn't one. */
export function customApiSignInResultFromSearch(search: string): CustomApiSignInResult | null {
  const params = new URLSearchParams(search);
  const attempt = params.get(CUSTOM_API_SIGN_IN_ATTEMPT_PARAM);
  const outcome = params.get("custom_api_oauth");
  if (!attempt || !outcome) return null;
  if (outcome === "success") {
    const connectionId = params.get("connectionId");
    if (!connectionId) return null;
    return {
      attempt,
      outcome: "success",
      connectionId,
      ...(params.get("renewal") === "unavailable" ? { renewalUnavailable: true as const } : {}),
    };
  }
  return { attempt, outcome: "error", reason: params.get("reason") };
}

/** The message on the channel when it is this attempt's result; anything else is ignored. */
export function customApiSignInResultFor(
  data: unknown,
  attempt: string,
): CustomApiSignInResult | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (value.attempt !== attempt) return null;
  if (value.outcome === "success" && typeof value.connectionId === "string" && value.connectionId)
    return {
      attempt,
      outcome: "success",
      connectionId: value.connectionId,
      ...(value.renewalUnavailable === true ? { renewalUnavailable: true as const } : {}),
    };
  if (value.outcome === "error")
    return {
      attempt,
      outcome: "error",
      reason: typeof value.reason === "string" ? value.reason : null,
    };
  return null;
}

/**
 * The window one sign-in attempt opens. Each attempt names its own, so a
 * late answer to a cancelled attempt can never steer a retry's window.
 */
export function customApiSignInWindowName(attempt: string): string {
  return `opengeni-custom-api-sign-in-${attempt}`;
}

/** The parts of a sign-in window an attempt uses. */
export type CustomApiSignInWindow = {
  readonly closed: boolean;
  close(): void;
  location: { href: string };
};

export type CustomApiSignInAttemptOutcome<C> =
  /** Cancelled or replaced: the attempt leaves the wizard alone. */
  | { kind: "superseded" }
  /** The window reported an error, or waiting ended without a result. */
  | { kind: "failed"; result: Extract<CustomApiSignInResult, { outcome: "error" }> | null }
  | { kind: "connected"; connection: C; renewalUnavailable?: true };

/**
 * Reads an API's preview for one sign-in attempt. The read can outlive the
 * attempt: once `signal` is aborted (the person cancelled, retried or closed
 * the wizard and started another setup) its answer, success or failure, is
 * `superseded` and must not reach the wizard. Without a signal the preview
 * belongs to the wizard as it is.
 */
export async function previewForCustomApiAttempt<P>(input: {
  signal?: AbortSignal | undefined;
  read: () => Promise<P>;
}): Promise<
  { kind: "superseded" } | { kind: "preview"; preview: P } | { kind: "error"; error: unknown }
> {
  try {
    const preview = await input.read();
    if (input.signal?.aborted) return { kind: "superseded" };
    return { kind: "preview", preview };
  } catch (error) {
    if (input.signal?.aborted) return { kind: "superseded" };
    return { kind: "error", error };
  }
}

/**
 * What starting a preview does to the wizard. An ordinary read clears the old
 * preview while it loads. A sign-in's read (`adopt`) keeps it, and its pending
 * view covers the wait: the preview is replaced only on success, so Cancel
 * meanwhile leaves the preview a pasted-token fallback still needs.
 */
export function customApiPreviewStartActions(adopt: boolean): CustomApiFlowAction[] {
  return adopt ? [] : [{ type: "phase", phase: "previewing", error: null }];
}

/**
 * What a settled preview does to the wizard. A sign-in's Connection is
 * `adopt`ed only here, once its authenticated preview has settled (shown, or
 * failed so the person can try again with it): Cancel while it loads leaves
 * the wizard, including a pasted-token fallback and its ownership, as it was.
 */
export function customApiPreviewActions(
  read:
    | { kind: "superseded" }
    | { kind: "preview"; preview: ApiIntegrationPreview }
    | { kind: "error"; error: unknown },
  input: {
    connection: ConnectionMetadata | null;
    adopt: boolean;
    previewError: (error: unknown) => CustomApiFlowAction;
  },
): CustomApiFlowAction[] {
  if (read.kind === "superseded") return [];
  const adopted: CustomApiFlowAction[] =
    input.adopt && input.connection ? [{ type: "connection", connection: input.connection }] : [];
  if (read.kind === "preview") {
    return [...adopted, { type: "preview", preview: read.preview, connection: input.connection }];
  }
  // A sign-in's failed read drops the old preview (an Install from it would
  // use a stale source), keeping the Connection and tool choice for a retry.
  return [
    ...adopted,
    ...(input.adopt ? customApiPreviewStartActions(false) : []),
    input.previewError(read.error),
  ];
}

/**
 * Runs one sign-in attempt in its own window: start it, send the window to
 * the authorization server, wait for this attempt's result and find the
 * Connection it created. Once `signal` is aborted (the person cancelled,
 * retried or closed the wizard) the attempt navigates nothing more, closes its
 * window and reports `superseded`, whatever the server answers later, and
 * never throws: the caller then leaves shared wizard state to the current
 * attempt.
 */
export async function runCustomApiSignInAttempt<C>(input: {
  signal: AbortSignal;
  popup: CustomApiSignInWindow;
  start: () => Promise<{ authorizationUrl: string | null }>;
  result: Promise<CustomApiSignInResult | null>;
  findConnection: (connectionId: string) => Promise<C | null>;
}): Promise<CustomApiSignInAttemptOutcome<C>> {
  const closeWindow = () => {
    if (!input.popup.closed) input.popup.close();
  };
  const superseded = (): CustomApiSignInAttemptOutcome<C> => {
    closeWindow();
    return { kind: "superseded" };
  };
  // Cancel closes the window at once, without waiting for a pending request.
  input.signal.addEventListener("abort", closeWindow, { once: true });
  try {
    // One deadline covers the start request too: `result` ends (null) when it
    // passes, and a start answer after that never steers the window.
    const first = await Promise.race([
      input.start().then(
        (started) => ({ kind: "started" as const, started }),
        (error: unknown) => ({ kind: "start_failed" as const, error }),
      ),
      input.result.then((reported) => ({ kind: "ended" as const, reported })),
    ]);
    if (input.signal.aborted) return superseded();
    if (first.kind === "start_failed") throw first.error;
    let reported: CustomApiSignInResult | null;
    if (first.kind === "ended") {
      reported = first.reported;
    } else {
      if (!first.started.authorizationUrl) throw new Error("The sign-in didn't start.");
      input.popup.location.href = first.started.authorizationUrl;
      reported = await input.result;
      if (input.signal.aborted) return superseded();
    }
    if (!reported || reported.outcome === "error") {
      // No result in time (or a failure): the window has nothing left to do.
      closeWindow();
      return { kind: "failed", result: reported };
    }
    const connection = await input.findConnection(reported.connectionId);
    if (input.signal.aborted) return superseded();
    if (!connection) throw new Error("The new Connection isn't available.");
    return {
      kind: "connected",
      connection,
      ...(reported.renewalUnavailable ? { renewalUnavailable: true as const } : {}),
    };
  } catch (error) {
    if (input.signal.aborted) return superseded();
    closeWindow();
    throw error;
  } finally {
    input.signal.removeEventListener("abort", closeWindow);
  }
}
