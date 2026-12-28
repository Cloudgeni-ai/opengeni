import type { WorkspaceMemoryPromptMode } from "@opengeni/contracts";
import type { AccessGrantAuthorization } from "@opengeni/core";
import type { MemoryAgentScope } from "@opengeni/db";
import type { SessionAdminAccessDispatch } from "./session-admin-access-tools";

export type McpServerOptions = {
  // Origin of the HTTP request that reached the MCP route. Browser-oriented
  // tools use it only when no configured public base URL is available.
  requestOrigin?: string | null;
  /** Aborted once this process starts shutting down; ends held command waits. */
  drain?: AbortSignal | undefined;
  /** @deprecated Ignored compatibility input since Knowledge replaced agent Memory. */
  workspaceMemoryEnabled?: boolean | undefined;
  /** @deprecated Ignored compatibility input since Knowledge replaced agent Memory. */
  workspaceMemoryPromptMode?: WorkspaceMemoryPromptMode | undefined;
  /** @deprecated Ignored compatibility input; Knowledge resolves scope at execution. */
  sessionMemory?: MemoryAgentScope | null | undefined;
  /**
   * Set by the route for a bound session: how app actions reach the API, and
   * the facts that list the app-action tools. A session a person started lists
   * them when selected (fixed for the session's life); one with full access
   * lists them whatever its selection, as before. Each call checks, live, as
   * whom it runs and whether a change was confirmed.
   */
  appActions?:
    | {
        access: SessionAdminAccessDispatch;
        startedByPerson: boolean;
        fullAccess: boolean;
        /** The full access covers this workspace only, so anything further asks. */
        inWorkspaceOnly?: boolean;
      }
    | null
    | undefined;
  /**
   * Whether the workspace has an Opengeni Slack bot available, resolved by the
   * route with `resolveSlackBotToolAvailability`. `false` leaves every
   * `slack_bot_*` tool unlisted; omitted keeps them listed.
   */
  slackBotAvailable?: boolean | undefined;
  /**
   * The bound session is a ready-made agent's guided setup chat, resolved by
   * the route (`readyMadeAgentSetup`). Only such a chat lists
   * `agent_setup_plan_save`; omitted, it isn't.
   */
  setupChat?: boolean | undefined;
  /**
   * Whether the bound session lists `decision_card`: its workspace has
   * decision cards on, and it is not a chat another agent started (such a
   * chat reports to that agent, which posts the card). Omitted, it doesn't.
   */
  decisionCards?: boolean | undefined;
  /**
   * Whether the bound session's workspace has tasks between chats on, so that
   * `task_set` and `task_read` are listed. Omitted, they aren't.
   */
  agentTasks?: boolean | undefined;
  /**
   * Native social providers a Nango-backed integration currently serves
   * (docs/nango.md). Their provider tools are not listed; calls are refused
   * either way.
   */
  nangoReplacedSocialProviders?: ReadonlySet<string> | undefined;
  /**
   * The caller's resolved authorization, set by the routes. First-party tools
   * use it only to prove organization powers that a chat or schedule they
   * create gives its agent; absent, such powers are refused.
   */
  organizationAuthority?: AccessGrantAuthorization | undefined;
  /**
   * Trusted: told which connected account a tool that picks its own (Fiken, X,
   * Reddit, the Slack bot) is about to use, before anything is sent with it. Throwing refuses.
   */
  onAccountUse?: ((account: string) => void) | undefined;
};
