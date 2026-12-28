import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ErrorEnvelope, type OrganizationAccessPolicy } from "@opengeni/contracts";
import type { ActionCatalogEntry } from "@opengeni/contracts/app-actions";
import type { OutsideAgentReach } from "@opengeni/core";
import type { OrganizationMcpConnectionSettings } from "@opengeni/db";
import type { ActionAuditProvenance } from "../http/disconnect-audit-actor";
import type { PersonPresence } from "../http/person-present";
import { failure } from "./results";

/* ----------------------------------------------------------------------------
   The organization MCP server (`/v1/mcp`).

   Every public API action is reachable through three tools: find an action,
   describe it, run it. A call runs the real route in this process as the
   caller, so the route's own permission checks decide, exactly as for the
   app:

   - a person who signed in (MCP OAuth): the request carries the verified
     person proof, re-resolving their live access and capping it by the
     connection's access setting on every call;
   - an organization API key: the request carries that key.

   The proof lives on the exact Request object in process memory; nothing a
   client sends can create it.
   -------------------------------------------------------------------------- */

export type OrganizationMcpCaller =
  | {
      kind: "person";
      accountId: string;
      subjectId: string;
      access: OrganizationAccessPolicy;
    }
  | { kind: "key"; authorization: string; accessKey: string | null };

/**
 * Someone who uses Opengeni through another product (an external user of the
 * organization, for example a person in an embedded chat) acts in exactly one
 * workspace, with no organization-level authority. Their one workspace, or
 * null for anyone else.
 */
export function externalPersonWorkspace(caller: OrganizationMcpCaller): string | null {
  if (caller.kind !== "person" || !caller.subjectId.startsWith("external_user:")) return null;
  const scope = caller.access.workspaceScope;
  return scope.kind === "selected" && scope.workspaceIds.length === 1
    ? scope.workspaceIds[0]!
    : null;
}

/** Whether an action works inside one named workspace, all an external person can reach. */
export function actionInOneWorkspace(entry: ActionCatalogEntry): boolean {
  return (
    entry.path === "/v1/workspaces/:workspaceId" ||
    entry.path.startsWith("/v1/workspaces/:workspaceId/")
  );
}

/** Whether a 403 body is the billing routes' refusal for a missing billing:manage. */
export async function refusedForBillingManage(response: Response): Promise<boolean> {
  try {
    const envelope = ErrorEnvelope.safeParse(await response.clone().json());
    return envelope.success && envelope.data.error.details?.permission === "billing:manage";
  } catch {
    return false;
  }
}

export type OrganizationActionContext = {
  caller: OrganizationMcpCaller;
  /**
   * Who acts for the person (an agent session with admin access, a connected
   * agent, a personal key), for audit records. Trusted server state only.
   */
  auditProvenance?: ActionAuditProvenance;
  /** This API's own origin; the call never leaves the process. */
  origin: string;
  /** The web app's public origin, when configured; serves the PNG icon. */
  publicOrigin?: string | null;
  dispatch: (request: Request) => Promise<Response>;
  signal?: AbortSignal;
  /**
   * The caller is a coding agent outside Opengeni (a connection or a personal
   * key used on this server): its grants carry this app data reach, and it
   * reaches only members-only apps. Trusted server state only.
   */
  outsideAgent?: OutsideAgentReach;
  /**
   * The caller is a person acting from their own chat, not a credential they
   * limited to selected workspaces.
   * Trusted server state only.
   */
  personInChat?: boolean;
  /**
   * The caller is a person whose chat has full access. Its workspace limit is
   * where the chat is, not a limit on a credential, so what they make here isn't
   * marked as sent with one. Unlike `personInChat` it allows nothing more.
   * Trusted server state only.
   */
  ownChat?: boolean;
  /**
   * The person is there for this very action: they confirmed it in the chat,
   * or sent the message themselves in a chat they gave full access. Absent for
   * schedules, goals and other turns nobody sent.
   * Trusted server state only.
   */
  personPresent?: PersonPresence;
  /** The connection's own settings, for a caller that signed in (not a key). */
  connection?: {
    id: string;
    settings: OrganizationMcpConnectionSettings;
    setDefaultWorkspace: (workspaceId: string) => Promise<void>;
  };
  /**
   * Per-connection rate limit: seconds until the named tool may run again, or
   * 0 to run it now. Absent means no limit (in-process callers).
   */
  admit?: (toolName: string) => number | Promise<number>;
  /**
   * Reads every Skill folder of a GitHub repository at one commit, for
   * `skills_sync` with `direction: "repository"`. Absent: that direction is
   * unavailable.
   */
  readSkillRepository?: (url: string) => Promise<import("@opengeni/core").SkillRepositorySnapshot>;
};

/** A browser-only action: say why, and what an agent can do instead, else that the person has to. */
export function browserOnly(entry: ActionCatalogEntry): CallToolResult {
  return failure(
    `${entry.id} isn't available to connected agents or API keys: ${entry.browserOnly}. ${entry.agentAlternative ?? "The person has to do it in the web app in a browser."}`,
  );
}
