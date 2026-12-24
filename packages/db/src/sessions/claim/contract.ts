import type {
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  Session,
  SessionSystemUpdate,
} from "@opengeni/contracts";
import type { Database } from "../../database";
import type { SessionWorkTrigger } from "../system-update-batches";
import type { SessionTurnForExecution } from "../turns";
import type { RefusedSystemUpdate } from "../update-refusal";

export type ClaimSessionWorkForAttemptInput = {
  /** Internal worker-build declaration, never request-derived or universally
   * stamped by createDb. Only builds that always reconstruct the warning opt in. */
  filesystemDiscontinuityProtocol?: 1 | 2 | 3 | 4;
  /** Internal worker-build declaration: this build adds the agent
   * instructions layer and channel. Without it, a claim of a chat bound to an
   * agent revision is refused (SQLSTATE 55000, migration 1276). */
  agentInstructionsProtocol?: 1;
  /** Internal worker-build declaration: this build pins organization agent
   * versions (Instructions layer, tool server logins). Without it, a claim of
   * a chat with `agent_version` is refused (SQLSTATE 55000, migration 1505). */
  orgAgentProtocol?: 1;
  /** The deployment lets a turn use Your GitHub when it covers only some of the
   * session's repositories (`githubPersonalPartialAccessEnabled`). */
  personalGitHubPartialAccess?: boolean;
  sessionId: string;
  workflowId: string;
  workflowRunId: string;
  attemptId: string;
  dispatchId: string;
  trigger: SessionWorkTrigger;
  /** Optional worker-owned mutable-authority fence for pending machine inputs. */
  validatePendingSystemUpdateAuthority?: (
    tx: Database,
    update: SessionSystemUpdate,
  ) => Promise<{ action: "accept" } | { action: "reject"; reason: string }>;
  /**
   * Worker-owned live account resolution for an inference that continues a
   * turn with an account intent (goal continuation, wait wake-up, command or
   * child result, informational input). It resolves the intent exactly as the
   * person's next message would, against the session's current connectors and
   * accounts. Without it, the continuation copies the exact earlier accounts.
   */
  resolveContinuedConnectionAccounts?: (
    tx: Database,
    input: {
      sessionId: string;
      intent: ConnectionAccountIntent;
      /** Connector configuration from the session row this claim already locks.
       * No UI/control/model projection or mutable account authority is reused. */
      session: Pick<
        Session,
        | "tools"
        | "toolPolicy"
        | "resources"
        | "mcpServers"
        | "firstPartyMcpTools"
        | "firstPartyMcpPermissions"
        | "agent"
      >;
    },
  ) => Promise<{
    mcpAccountBindings: McpConnectionAccountBinding[] | null;
    personalConnectionDelegations: McpPersonalConnectionDelegation[];
    /** Connectors the turn runs without because their account cannot be used. */
    gaps?: Array<{ serverId: string; connectionId: string | null; reason: string }>;
  }>;
  /**
   * A requires-action resume first persists its open tool-call result, then
   * re-enters this exact attempt to attach machine input that arrived while the
   * session was blocked. The dispatch metadata freezes the session's durable
   * pending-event sequence at attempt claim; timestamps cannot own this fence
   * because a producer transaction may wait on the session lock. Keeping this
   * opt-in prevents an ordinary activity retry from inserting a system message
   * ahead of the required call/result pair in canonical history.
   */
  attachPendingUpdatesToRunningAttempt?: boolean;
};

export type ClaimSessionWorkForAttemptResult =
  | {
      action: "claimed";
      turn: SessionTurnForExecution;
      /** Pending messages this running turn did not take in, dropped for good. */
      refusedUpdates?: Array<RefusedSystemUpdate & { errorClass: string }>;
    }
  | {
      action: "unclaimed";
      reason: "gate-closed" | "no-work" | "stale-approval" | "control-pending" | "dispatch-expired";
    };
