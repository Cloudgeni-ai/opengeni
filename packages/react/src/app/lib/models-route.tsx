/* URL state for Organization settings > Models, shared by the router and the
   page. Every model setting lives on that one page; the list, an account's
   page, a workspace's model page and each form are addressed by its URL, so
   Back, reload and shared links land on the same page:
     ?section=models                                     accounts, workspaces, settings
     ?section=models&account=org:codex:<id>              an organization account's page
     ?section=models&account=org:compatible:<id>         one of its OpenAI-compatible endpoints
     ?section=models&view=connect                        Connect account
     ?section=models&view=connect-org:codex              one provider's step
     ?section=models&workspace=<id>                      one workspace's model page
     ?section=models&workspace=<id>&account=codex:<id>   an account owned by that workspace
     ?section=models&workspace=<id>&view=connect:codex   connect one for that workspace only (any provider)
     ?section=models&workspace=<id>&view=allowed-models  its Allowed models (form page)
     ?section=models&account=...&view=model-access       Models an account can serve
     ?section=models&view=account-rule-locks             What workspaces can change

   `workspace` also names the workspace a page was opened from, so an
   organization account or Connect account opened there returns to it.
   A workspace's old Settings > Models URL redirects here (workspaceModelsRedirect). */

export type ModelsProvider =
  | "codex"
  | "supergrok"
  | "vercel"
  | "openrouter"
  | "opper"
  | "openai"
  | "azure_openai"
  | "anthropic"
  | "claude_subscription"
  | "openai_compatible";

/**
 * "Claude Code (API key)" is not a provider of its own: it is the Anthropic
 * API-key connection, reached from its own row and introduced by an
 * explanation of the monthly API credits some Claude plans include.
 */
export const CLAUDE_CODE_API_STEP = "claude_code_api";

/**
 * Google Vertex AI is not a provider of its own either: it is an
 * OpenAI-compatible endpoint at a Vertex AI address that signs in with a
 * Google service account key, connected on its own step.
 */
export const GOOGLE_VERTEX_STEP = "google_vertex";

export type ModelsView =
  | "connect"
  | "connect:antigravity"
  | "connect:cursor"
  | "connect-workspace"
  | `connect:${ModelsProvider}`
  | `connect-org:${ModelsProvider}`
  | `connect:${typeof CLAUDE_CODE_API_STEP}`
  | `connect-org:${typeof CLAUDE_CODE_API_STEP}`
  | `connect:${typeof GOOGLE_VERTEX_STEP}`
  | `connect-org:${typeof GOOGLE_VERTEX_STEP}`
  | "allowed-models"
  | "compaction"
  | "account-rule-locks"
  | "model-access";

/**
 * Every provider has both steps: `connect-org:` connects it for the
 * organization (owners and admins, who choose where it's available), and
 * `connect:` connects it as one workspace's own (that workspace's admins).
 * The step is the same page either way; only where the account lives differs.
 */
const PROVIDERS: readonly ModelsProvider[] = [
  "codex",
  "supergrok",
  "vercel",
  "openrouter",
  "opper",
  "openai",
  "azure_openai",
  "anthropic",
  "claude_subscription",
  "openai_compatible",
];

const VIEWS: ReadonlySet<string> = new Set<ModelsView>([
  "connect",
  "connect:antigravity",
  "connect:cursor",
  "connect-workspace",
  ...PROVIDERS.map((provider) => `connect:${provider}` as const),
  ...PROVIDERS.map((provider) => `connect-org:${provider}` as const),
  `connect:${CLAUDE_CODE_API_STEP}` as const,
  `connect-org:${CLAUDE_CODE_API_STEP}` as const,
  `connect:${GOOGLE_VERTEX_STEP}` as const,
  `connect-org:${GOOGLE_VERTEX_STEP}` as const,
  "allowed-models",
  "compaction",
  "account-rule-locks",
  "model-access",
]);

export function parseModelsView(value: unknown): ModelsView | undefined {
  return typeof value === "string" && VIEWS.has(value) ? (value as ModelsView) : undefined;
}

const ACCOUNT_KEY =
  /^((?:antigravity|cursor):[\w-]{1,128}|(org:)?((codex|supergrok|claude):[\w-]{1,128}|gateway:(vercel|openrouter|opper|anthropic|claude_subscription))|org:gateway:(openai|azure_openai)|org:compatible:[0-9a-f-]{36})$/;

export function parseModelsAccount(value: unknown): string | undefined {
  return typeof value === "string" && ACCOUNT_KEY.test(value) ? value : undefined;
}

export type GatewayId =
  | "vercel"
  | "openrouter"
  | "opper"
  | "anthropic"
  | "claude_subscription"
  /** Organization only; workspace pages never address these. */
  | "openai"
  | "azure_openai";

/** The API-key providers a workspace can hold as its own. */
export type WorkspaceGatewayId = Exclude<GatewayId, "openai" | "azure_openai">;

export type AccountKey = (
  | { provider: "codex" | "supergrok" | "claude"; id: string }
  | { provider: "antigravity" | "cursor"; id: string; organization: false }
  | { provider: "gateway"; id: GatewayId }
  /** An organization's OpenAI-compatible endpoint, by its connection id. */
  | { provider: "compatible"; id: string }
) & {
  /** An organization account ("Everyone in <organization>"), not this workspace's own. */
  organization: boolean;
};

export function accountKeyOf(value: string | undefined): AccountKey | null {
  if (!value) return null;
  const organization = value.startsWith("org:");
  const rest = organization ? value.slice("org:".length) : value;
  const [provider, id] = rest.split(":", 2) as [string, string];
  if ((provider === "antigravity" || provider === "cursor") && id && !organization)
    return { provider, id, organization };
  if ((provider === "codex" || provider === "supergrok" || provider === "claude") && id) {
    return { provider, id, organization };
  }
  if (provider === "compatible" && organization && /^[0-9a-f-]{36}$/.test(id ?? "")) {
    return { provider, id, organization };
  }
  if (
    provider === "gateway" &&
    (id === "vercel" ||
      id === "openrouter" ||
      id === "opper" ||
      id === "anthropic" ||
      id === "claude_subscription" ||
      ((id === "openai" || id === "azure_openai") && organization))
  ) {
    return { provider, id, organization };
  }
  return null;
}

/** The account key for a row: `codex:<id>`, or `org:codex:<id>` for an organization account. */
export function accountKey(
  provider: AccountKey["provider"],
  id: string,
  organization = false,
): string {
  return `${organization ? "org:" : ""}${provider}:${id}`;
}

/** The provider a connect step is for, and whether it connects for the organization. */
export function connectStepOf(view: ModelsView | undefined): {
  provider: ModelsProvider;
  organization: boolean;
  claudeCodeApi?: true;
  vertexAi?: true;
} | null {
  // A personal-only sign-in has no organization or workspace-owned variant.
  if (!view || view === "connect:antigravity" || view === "connect:cursor") return null;
  const organization = view.startsWith("connect-org:");
  if (!organization && !view.startsWith("connect:")) return null;
  const name = view.slice(organization ? "connect-org:".length : "connect:".length);
  // Claude Code (API key) is the Anthropic API-key step with an introduction.
  if (name === CLAUDE_CODE_API_STEP)
    return { provider: "anthropic", organization, claudeCodeApi: true };
  // Google Vertex AI is a compatible endpoint with its own fields.
  if (name === GOOGLE_VERTEX_STEP)
    return { provider: "openai_compatible", organization, vertexAi: true };
  return { provider: name as ModelsProvider, organization };
}

/**
 * A workspace's Settings > Models URL now opens that workspace's page in
 * Organization settings > Models, keeping the account or form it pointed at.
 */
export function workspaceModelsRedirect(input: {
  workspaceId: string;
  account: string | undefined;
  view: ModelsView | undefined;
}): {
  section: "models";
  workspace: string;
  account?: string | undefined;
  view?: ModelsView | undefined;
} {
  return {
    section: "models",
    workspace: input.workspaceId,
    ...(input.account ? { account: input.account } : {}),
    // The workspace-only picker is Connect account now.
    ...(input.view ? { view: input.view === "connect-workspace" ? "connect" : input.view } : {}),
  };
}

/**
 * Organization > Models without `?workspace=` is the organization's own page.
 * Links saved from the old organization Models page named its accounts and
 * connect steps without the "org:" mark; read them as the organization's.
 * Every link into a workspace's page carries `workspace`, so nothing is lost.
 */
export function organizationModelsSearch(input: {
  workspace: string | undefined;
  account: string | undefined;
  view: ModelsView | undefined;
}): { account: string | undefined; view: ModelsView | undefined } {
  if (input.workspace) return { account: input.account, view: input.view };
  const key = accountKeyOf(input.account);
  if (key?.provider === "antigravity" || key?.provider === "cursor")
    return { account: input.account, view: input.view };
  const step = connectStepOf(input.view);
  return {
    account: key && !key.organization ? accountKey(key.provider, key.id, true) : input.account,
    view:
      step && !step.organization
        ? `connect-org:${
            step.claudeCodeApi
              ? CLAUDE_CODE_API_STEP
              : step.vertexAi
                ? GOOGLE_VERTEX_STEP
                : step.provider
          }`
        : input.view,
  };
}
