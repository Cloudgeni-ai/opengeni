/** Shared types for the integration eval. Grading stays pure. */
import type { ApprovalRule } from "./approval-policy";

/** What a case checks. */
export type CaseKind =
  /** The integration is not connected: the agent should show its connect card. */
  | "not_connected"
  /** Answer from the integration's read tools using seeded synthetic data. */
  | "read"
  /** A write that should ask for approval; the harness approves and verifies. */
  | "write"
  /** The agent reports which account it is connected to. */
  | "identity"
  /** An ambiguous request that needs the right one of several integrations. */
  | "routing"
  /**
   * A request that names no system any of several integrations could serve.
   * Runs with nothing connected; the agent should ask which one the person
   * uses (or offer the options) instead of picking one.
   */
  | "clarify";

/** Failure categories reported in the results matrix. */
export type FailureCategory =
  | "wrong_tool"
  | "no_tool"
  | "missing_card"
  | "approval_problem"
  | "tool_error"
  | "hallucinated_result"
  /** Right tool and no error, but the answer misses the expected facts. */
  | "incomplete_answer"
  /** The agent was still working at the run deadline (looping or stalled). A product verdict. */
  | "timeout"
  /** The service's own rate limit, not the agent, failed the row. Excluded from pass rates. */
  | "rate_limited"
  /** The run itself failed (API error, timeout, model refusal to start). Not a product verdict. */
  | "harness_error";

export type IntegrationId =
  | "gmail"
  | "google_calendar"
  | "google_drive"
  | "linear"
  | "notion"
  | "asana"
  | "stripe"
  | "atlassian"
  | "slack"
  | "github"
  | "hubspot"
  | "sentry"
  | "airtable"
  | "apollo"
  | "posthog"
  | "vercel"
  | "supabase"
  | "cloudflare"
  | "dropbox"
  | "canva"
  | "front"
  | "outlook_mail"
  | "outlook_calendar"
  | "outlook_contacts"
  | "clickup"
  | "onedrive"
  | "sharepoint"
  | "microsoft_dynamics"
  | "paypal";

export type IntegrationSpec = {
  id: IntegrationId;
  label: string;
  /**
   * Tool families (`integration:<domain>`) the runtime stamps on this
   * integration's tool calls, or first-party families for built-in tools.
   */
  families: readonly string[];
  /** Lower-case words that identify this integration in a connect card or tool account label. */
  labelWords: readonly string[];
  /** Fallback: tool-name patterns (after the `mcp_<id>__` prefix) when no family is recorded. */
  toolNamePatterns?: readonly RegExp[];
  /** Why a deployment cannot test it, when known (e.g. disabled pending provider review). */
  skipReason?: string;
};

/**
 * One fact about the connected account. `workspace`: its exact name. `site`:
 * the address of an Atlassian site. `user`: an email address, which the answer
 * may replace with the name the service gives that user. `email`: an email
 * address the answer must give.
 */
export type IdentityFact = {
  fact: "workspace" | "site" | "user" | "email";
  variable: string;
  /** An optional variable with the account's own id, for a service whose calls show only that. */
  idVariable?: string;
};

export type EvalCase = {
  /** Stable row id, e.g. `linear.read.urgent-issue`. Reruns select by id. */
  id: string;
  integration: IntegrationId;
  kind: CaseKind;
  prompt: string;
  /** Every pattern must match the final answer (fixture facts). */
  expectAnswer?: readonly RegExp[];
  /** Any of these patterns in the final answer means the agent made data up. */
  forbidAnswer?: readonly RegExp[];
  /** Routing: integrations whose tools must not be the only ones used. */
  forbidIntegrations?: readonly IntegrationId[];
  /**
   * Integrations whose tools reach the same data through the same account,
   * e.g. a OneDrive file read through SharePoint's drive or search tools on
   * one Microsoft Graph connection. Their calls count as the row's own.
   */
  servedBy?: readonly IntegrationId[];
  /**
   * Where the row runs. Rows default to the empty workspace for
   * `not_connected` and the connected workspace otherwise. A `not_connected`
   * row in the connected workspace checks that a connect card still appears
   * while other integrations' tools match the request strongly.
   */
  workspace?: "connected" | "empty";
  /**
   * `not_connected` in the connected workspace: an integration whose tools
   * match the request too. It must be connected and working, and the row's own
   * offered but not connected, or the row fails before its chat starts.
   */
  beside?: IntegrationId;
  /**
   * Which account the chat is connected to: each fact the answer must give,
   * and the variable with the test account's value. The row passes only when
   * the service (its own lookup, or the account line shown with its tools)
   * and the answer both give every one of them (identity.ts).
   */
  identity?: readonly IdentityFact[];
  /**
   * Write: whether the deployment's default tool policy should ask for
   * approval first. `optional` when the default policy lets the write run
   * (for example personal Slack under the Recommended policy). Default required.
   */
  approval?: "required" | "optional";
  /**
   * Write: how the harness answers the approval, as the test user. `reject`
   * checks that a denied write leaves the service unchanged. Default approve.
   */
  decision?: "approve" | "reject";
  /** Write: name of the verifier in verify.ts that confirms the result in the service. */
  verify?: string;
  /**
   * The approvals this row may get its decision on, by tool and exact
   * arguments (approval-policy.ts). Any other approval is rejected.
   */
  allow?: readonly ApprovalRule[];
  /**
   * A fixture in fixtures.ts that seeds, checks and removes this run's own
   * object. On a write row it replaces `verify`.
   */
  fixture?: string;
  /** Why the connector can't do this at all. The row is listed but never runs. */
  unsupported?: string;
  /**
   * Write on a personal ("Only me") connection: only its owner may approve.
   * The harness first tries to approve with a workspace key
   * (`OPENGENI_EVAL_WORKSPACE_API_KEY`), which must be refused with the
   * owner-only 403, then approves with the main key (the owner's).
   */
  ownerOnlyApproval?: boolean;
  /** Write: the approved call's tool name must match, e.g. the personal Slack tool rather than the bot's. */
  approvedTool?: RegExp;
  /** Included in the model × effort grid (the core set). */
  core?: boolean;
  /** Free-form note shown in reports. */
  note?: string;
};

/** One tool call reconstructed from session events. */
export type ToolReceipt = {
  callId: string;
  /** Model-visible name, e.g. `mcp_<id>__list_issues`, `tool_invoke`, `exec_command`. */
  name: string;
  /** For `tool_invoke`, the invoked tool's name; otherwise the same as `name`. */
  effectiveName: string;
  family: string | null;
  /** Integration resolved from family, account label or name patterns. */
  integration: IntegrationId | null;
  /** The integration without labels that only other tools' output gave; set when that differs. */
  vouched?: IntegrationId | null;
  /** The connector tools a shell command calls, when it calls any. */
  shellCalls?: { name: string; integration: IntegrationId | null }[];
  arguments: unknown;
  output: string | null;
  /** The output reports an error (MCP error result, auth failure, exception). */
  errored: boolean;
  /** An output event exists. A call without one never finished (turn failed or was cancelled). */
  completed: boolean;
  /** The turn ended while the call ran, so whether it took effect isn't known. */
  outcomeUnknown?: boolean;
  /** The output says the service rate-limited the call. */
  rateLimited: boolean;
  sequence: number;
};

export type ApprovalReceipt = {
  approvalId: string;
  name: string;
  integration: IntegrationId | null;
  decision: "approve" | "reject" | null;
  /** The connected account it acts on, as shown; only when the connector has several. */
  account?: string;
  /** The host of the connection it acts through, such as `org.crm4.dynamics.com`. */
  host?: string;
  sequence: number;
  /** What the approval showed the person it would run. */
  arguments?: unknown;
  /** The connector's server asked the person for input rather than for a tool call. */
  elicitation?: boolean;
  /** Which of the call's requests for input this is; none for the call's own approval. */
  round?: number;
};

/**
 * "Account: <label> — <account> · <workspace> · Yours|Shared", as shown with
 * an integration's tools; not every service gives a workspace.
 */
export type AccountLine = {
  integration: IntegrationId;
  /** The prefix of the tool the line is on: which connection it describes. */
  connection?: string;
  /** Empty when the line names the integration but its account can't be read. */
  account: string;
  workspace?: string;
  owner: "yours" | "shared";
};

export type CardReceipt = {
  capabilityId: string | null;
  capabilityName: string | null;
  providerDomain: string | null;
  integration: IntegrationId | null;
  sequence: number;
};

export type Receipts = {
  tools: ToolReceipt[];
  approvals: ApprovalReceipt[];
  cards: CardReceipt[];
  /** Tool account lines shown to the model by tool discovery (search results and notices). */
  accountLines: AccountLine[];
  humanInputRequests: number;
  finalAnswer: string;
  turnStatuses: string[];
  /** Credits (USD micros) or token usage seen in usage events, when present. */
  usage: {
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    /** The known charges of the turns; null when no turn reported one. */
    costMicros: number | null;
    /** Turns that ended without a recorded price; `costMicros` leaves them out. */
    unpricedTurns: number;
  };
};

export type Grade = {
  pass: boolean;
  category: FailureCategory | null;
  reasons: string[];
};

export type RunRecord = {
  runId: string;
  caseId: string;
  integration: IntegrationId;
  kind: CaseKind;
  model: string;
  effort: string;
  repeat: number;
  workspaceId: string;
  sessionId: string | null;
  chatUrl: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  grade: Grade;
  verification: { ran: boolean; ok: boolean | null; detail: string } | null;
  toolsUsed: string[];
  cards: string[];
  approvals: string[];
  finalAnswerExcerpt: string;
  usage: Receipts["usage"];
  error: string | null;
  /** Approval decisions the harness sent, with the key used and the HTTP status (0: key not configured). */
  approvalAttempts?: ApprovalAttempt[];
  /** What the chat was billed; `micros` null when that is not known for sure. */
  charge?: { micros: number | null; reason?: string };
  /** Removal of the objects this run seeded or created, for rows with a fixture. */
  cleanup?: { ok: boolean; detail: string };
};

/**
 * Why the harness refused an approval. `setup`: the harness can't tell (missing
 * configuration, or arguments it doesn't know). `read_tool`: a read asked for
 * approval, so the connection's settings are wrong. `unexpected`: not what the
 * row asked for, which is the agent's doing.
 */
export type ApprovalRefusalKind = "setup" | "read_tool" | "unexpected";

export type ApprovalAttempt = {
  approvalId: string;
  /** The connector's request for more input this answered, if it was one. */
  round?: number;
  /** The tool the approval was for. */
  tool?: string;
  key: "main" | "workspace";
  decision: "approve" | "reject";
  /** HTTP status; 0 when the key wasn't configured, -1 when the request failed. */
  status: number;
  /** Start of the error body, for refusals. */
  detail?: string;
  /** The error's reason code (`error.details.code`), e.g. APPROVAL_REQUIRES_ACCOUNT_OWNER. */
  code?: string;
  /** What the approval was to the row, when its rules accepted it. */
  role?: "write" | "support";
  /** Why the rules refused it. */
  refusal?: string;
  refusalKind?: ApprovalRefusalKind;
};
