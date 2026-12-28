import { FIRST_PARTY_MCP_TOOL_NAMES, type FirstPartyMcpToolName } from "@opengeni/contracts";

/**
 * The built-in tools each of Opengeni's own connectors brings. Connecting one
 * in a chat adds its tools there; every catalog row names them from here.
 */
export const FIKEN_FIRST_PARTY_TOOLS: readonly FirstPartyMcpToolName[] =
  FIRST_PARTY_MCP_TOOL_NAMES.filter((name) => name.startsWith("fiken_"));

export const SOCIAL_PROVIDER_FIRST_PARTY_TOOLS = {
  x: [
    "x_accounts_list",
    "x_search_live",
    "x_mentions_live",
    "x_thread_fetch",
    "x_posts_sync",
    "x_post_reply",
  ],
  reddit: [
    "reddit_accounts_list",
    "reddit_search_live",
    "reddit_mentions_live",
    "reddit_thread_fetch",
    "reddit_posts_sync",
    "reddit_post_reply",
  ],
} as const satisfies Record<string, readonly FirstPartyMcpToolName[]>;

export const GITHUB_APP_FIRST_PARTY_TOOLS: readonly FirstPartyMcpToolName[] = [
  "github_connect_link",
  "github_repositories_list",
  "github_repository_attach",
];

export const PERSONAL_GITHUB_FIRST_PARTY_TOOLS: readonly FirstPartyMcpToolName[] = [
  "github_connect_link",
];

export const CONNECTED_MACHINE_FIRST_PARTY_TOOLS: readonly FirstPartyMcpToolName[] = [
  "sandboxes_list",
  "sandbox_swap",
  "run_on",
  "connected_machine_enroll_token",
  "connected_machine_enable_screen_control",
];

export const EXCEL_ADDIN_FIRST_PARTY_TOOLS: readonly FirstPartyMcpToolName[] = ["excel_run"];

const CONNECTOR_FIRST_PARTY_TOOLS: ReadonlySet<FirstPartyMcpToolName> = new Set([
  ...FIKEN_FIRST_PARTY_TOOLS,
  ...Object.values(SOCIAL_PROVIDER_FIRST_PARTY_TOOLS).flat(),
  ...GITHUB_APP_FIRST_PARTY_TOOLS,
  ...PERSONAL_GITHUB_FIRST_PARTY_TOOLS,
  ...CONNECTED_MACHINE_FIRST_PARTY_TOOLS,
  ...EXCEL_ADDIN_FIRST_PARTY_TOOLS,
]);

/** Whether connecting one of Opengeni's own connectors in a chat can add this tool. */
export function isConnectorFirstPartyTool(tool: FirstPartyMcpToolName): boolean {
  return CONNECTOR_FIRST_PARTY_TOOLS.has(tool);
}
