import type { SessionAdminAccess } from "@opengeni/sdk";
import type { PendingApproval, StandingApproval } from "./approvals";

/* ----------------------------------------------------------------------------
   Full access for one session (named "admin access" in the API), shared by
   the web header and the phone app: how far it can reach, the time limits
   offered and the words that say who gave it and when it ends.
   -------------------------------------------------------------------------- */

/** Changes in the session's own workspace, or everywhere the person can make them. */
export type SessionAccessReach = "workspace" | "everywhere";

export const SESSION_ACCESS_REACHES: ReadonlyArray<{ value: SessionAccessReach; label: string }> = [
  { value: "workspace", label: "This workspace" },
  { value: "everywhere", label: "Everywhere" },
];

/** The full access that is on now; everywhere covers the workspace too. Null when it asks. */
export function activeSessionAccess(state: SessionAdminAccess): {
  reach: SessionAccessReach;
  expiresAt: string | null;
  grantedBy: SessionAdminAccess["grantedBy"];
} | null {
  if (state.active)
    return { reach: "everywhere", expiresAt: state.expiresAt, grantedBy: state.grantedBy };
  const workspace = state.workspaceAccess;
  return workspace?.active
    ? { reach: "workspace", expiresAt: workspace.expiresAt, grantedBy: workspace.grantedBy }
    : null;
}

/**
 * The server's answer, keeping access in the workspace that is known to be on
 * when the answer doesn't mention it. During an upgrade a request can still
 * reach a server from before that access existed: it can't see it or turn it
 * off, and says that nothing is on. An organization that no longer allows full
 * access has ended it already. Returns `answer` itself when it can be taken as
 * it is, so a different object means the access is still on.
 */
export function withKnownWorkspaceAccess(
  known: SessionAdminAccess | null | undefined,
  answer: SessionAdminAccess,
  now: Date = new Date(),
): SessionAdminAccess {
  const workspace = known?.workspaceAccess;
  if (answer.workspaceAccess !== undefined || answer.allowed === false) return answer;
  if (!known || !workspace?.active) return answer;
  if (workspace.expiresAt && Date.parse(workspace.expiresAt) <= now.getTime()) return answer;
  return {
    ...answer,
    canRevoke: answer.canRevoke || known.canRevoke,
    workspaceAccess: workspace,
  };
}

/** Whether the viewer has anything to see or do about it: it is on, just ended, or theirs to give. */
export function sessionAccessConcerns(state: SessionAdminAccess): boolean {
  return activeSessionAccess(state) !== null || state.canGrant || Boolean(state.ended);
}

/** Whether the server can give access in the workspace only. */
export function offersWorkspaceAccess(state: SessionAdminAccess): boolean {
  return state.canGrant && Boolean(state.workspaceAccess);
}

/** Whether the viewer can give it now with their yes to a waiting action, in one request. */
export function offersAccessWithApproval(state: SessionAdminAccess): boolean {
  return (
    offersWorkspaceAccess(state) &&
    state.workspaceAccess?.withApproval === true &&
    activeSessionAccess(state) === null
  );
}

/** The time limit offered first: none in the workspace, an hour everywhere. */
export function defaultAccessDuration(reach: SessionAccessReach): AdminAccessDuration {
  return reach === "workspace" ? "none" : "1";
}

/** "Full access in this workspace is on", or "Full access is on" everywhere. */
export function accessOnText(reach: SessionAccessReach): string {
  return reach === "workspace" ? "Full access in this workspace is on" : "Full access is on";
}

/** How long full access lasts, as offered in the apps. */
export type AdminAccessDuration = "1" | "8" | "24" | "none";

export const ADMIN_ACCESS_DURATIONS: ReadonlyArray<{
  value: AdminAccessDuration;
  label: string;
}> = [
  { value: "1", label: "1 hour" },
  { value: "8", label: "8 hours" },
  { value: "24", label: "1 day" },
  { value: "none", label: "No limit" },
];

/** The `durationHours` to send for a duration: null means no time limit. */
export function adminAccessDurationHours(duration: AdminAccessDuration): number | null {
  return duration === "none" ? null : Number(duration);
}

/** Clock times stay 24-hour, whatever the browser or phone is set to, as in the rest of the app. */
function clockTime(date: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** "Ends at 21:30", "Ends tomorrow at 09:00", "Ends Oct 14 at 09:00" or "No time limit". */
export function endsText(expiresAt: string | null, now: Date = new Date()): string {
  if (!expiresAt) return "No time limit";
  const end = new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return "No time limit";
  const time = clockTime(end);
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((day(end).getTime() - day(now).getTime()) / 86_400_000);
  if (days <= 0) return `Ends at ${time}`;
  if (days === 1) return `Ends tomorrow at ${time}`;
  const date = end.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `Ends ${date} at ${time}`;
}

/** Who the agent acts as while full access is on. */
export function adminAccessGrantedByText(state: SessionAdminAccess): string {
  const access = activeSessionAccess(state);
  const name = (access?.grantedBy ?? state.grantedBy)?.name;
  if (access?.reach === "workspace")
    return `This agent changes things in this workspace without asking, as ${name ?? "the person who gave it access"}. It still asks before it ${WORKSPACE_ACCESS_STILL_ASKS}.`;
  return name
    ? `This agent can do what ${name} can in the app, and acts as them.`
    : "This agent can do what the person who gave it access can in the app, and acts as them.";
}

const WORKSPACE_ACCESS_STILL_ASKS =
  "gives anyone more access, handles a secret, spends credits, deletes the workspace, or reads or changes anything outside it";

/** What giving full access means, shown before it is given. */
export const ADMIN_ACCESS_GRANT_DESCRIPTION =
  "Its agent can then do what you can in the app: your chats, workspace settings, connections and anything else you manage. Everything it does runs as you, and never goes beyond your own access.";

/** The same for access in the session's own workspace. */
export const WORKSPACE_ACCESS_GRANT_DESCRIPTION = `Its agent can then change what you can in this workspace without asking you: chats and their goals, agents, settings and more. It still asks before it ${WORKSPACE_ACCESS_STILL_ASKS}.`;

/** "Full access in this workspace ended at 09:39.", for the person who gave it. */
export function accessEndedText(
  ended: NonNullable<SessionAdminAccess["ended"]>,
  now: Date = new Date(),
): string {
  const what = ended.reach === "workspace" ? "Full access in this workspace" : "Full access";
  const end = new Date(ended.endedAt);
  if (Number.isNaN(end.getTime())) return `${what} ended.`;
  const time = clockTime(end);
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((day(now).getTime() - day(end).getTime()) / 86_400_000);
  if (days <= 0) return `${what} ended at ${time}.`;
  if (days === 1) return `${what} ended yesterday at ${time}.`;
  const date = end.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${what} ended ${date} at ${time}.`;
}

/** What the session's agent does now that its access ended. */
export function accessEndedEffect(state: SessionAdminAccess): string {
  return activeSessionAccess(state)
    ? "This chat still has full access in this workspace."
    : "This chat's agent now asks you before each change.";
}

/** The worker marks a waiting change that full access in the workspace would have let run. */
export function coveredByWorkspaceAccess(approval: PendingApproval): boolean {
  const raw = approval.raw;
  return (
    raw !== null &&
    typeof raw === "object" &&
    (raw as { coveredByWorkspaceAccess?: unknown }).coveredByWorkspaceAccess === true
  );
}

/**
 * The approval card's second yes: allow this change, and give the session full
 * access in its workspace from now on. Only on a change that access covers, only
 * for someone who may give it, and only where the server takes both in the one
 * request `approve` sends. Undefined offers nothing.
 */
export function workspaceAccessApproval(
  state: SessionAdminAccess | null | undefined,
  approve: (approval: PendingApproval) => Promise<void | false>,
  whereToTurnOff: string,
): StandingApproval | undefined {
  if (!state || !offersAccessWithApproval(state)) return undefined;
  return {
    label: "Allow, and don't ask again in this chat",
    description: `Gives this chat full access in this workspace. It still asks before it ${WORKSPACE_ACCESS_STILL_ASKS}. Turn it off from ${whereToTurnOff}.`,
    offered: coveredByWorkspaceAccess,
    onApprove: approve,
  };
}
