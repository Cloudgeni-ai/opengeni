// The person's cards in their other workspaces, for a private chat with full
// access (docs/decision-cards.md). Everything runs as the person who gave that
// access, so an agent reaches exactly the cards and chats they can open there.
import type { AccessGrant, Permission } from "@opengeni/contracts";
import { type ApiRouteDeps, hasPermission } from "@opengeni/core";
import { getWorkspace, listWorkspacesWithDecisionCards } from "@opengeni/db";
import { liveMemberGrant } from "../site-tool-data";
import type { SessionAdminReach } from "./session-admin-access-tools";
import { personWithFullAccess } from "./session-other-workspace";
import { ToolRefusal } from "./tool-refusal";
import {
  type OtherWorkspaceContentFlow,
  otherWorkspaceContentRefusal,
} from "./workspace-content-flow";

/** `list` with this instead of an id: every workspace, in the person's one order. */
export const EVERY_WORKSPACE = "all";

/** A workspace whose cards the person can use, as themselves. */
export type CardWorkspace = { grant: AccessGrant; name: string };

export type CardsElsewhere = {
  /** This chat's own grant. */
  here: AccessGrant;
  /** Only a private chat: what others can read here must not come from elsewhere. */
  inPrivate: boolean;
  reach: SessionAdminReach | null;
  /** Whom this turn works for. */
  subjectId: string;
};

const NOT_REACHABLE =
  "There is no workspace with that id where the person who gave this session full access can use decision cards.";

/** Throws unless this turn may act on the person's cards in their other workspaces. */
async function requireReach({ inPrivate, reach, subjectId }: CardsElsewhere): Promise<void> {
  const what = { reach: "decision_card reaches", things: "cards" } as const;
  const acting = await personWithFullAccess(reach, what, subjectId);
  if ("refused" in acting) throw new ToolRefusal(acting.refused);
  if (!inPrivate) {
    throw new ToolRefusal(
      "Others can read this chat, so it reaches only cards in this workspace. A private chat with full access reaches the others.",
    );
  }
}

async function openWorkspace(
  deps: ApiRouteDeps,
  { here, subjectId }: CardsElsewhere,
  workspaceId: string,
  permission: Permission,
): Promise<CardWorkspace | null> {
  const grant = await liveMemberGrant(deps, { accountId: here.accountId, workspaceId }, subjectId);
  if (!grant || !hasPermission(grant.permissions, permission, grant.permissionMode)) return null;
  const workspace = await getWorkspace(deps.db, workspaceId);
  return workspace && { grant, name: workspace.name };
}

/** One other workspace, for a call that also carries this chat's words there. */
export async function requireCardWorkspace(
  deps: ApiRouteDeps,
  input: CardsElsewhere,
  workspaceId: string,
  permission: Permission,
): Promise<CardWorkspace> {
  await requireReach(input);
  const on = await listWorkspacesWithDecisionCards(deps.db, input.here.accountId);
  const found = on.includes(workspaceId)
    ? await openWorkspace(deps, input, workspaceId, permission)
    : null;
  if (!found) throw new ToolRefusal(NOT_REACHABLE);
  await requireContentMay("both_ways", deps, input, workspaceId);
  return found;
}

/** The other workspaces whose cards `list` may bring here: the one asked for, or every one. */
export async function readableCardWorkspaces(
  deps: ApiRouteDeps,
  input: CardsElsewhere,
  asked: string,
): Promise<CardWorkspace[]> {
  await requireReach(input);
  const every = asked === EVERY_WORKSPACE;
  const on = (await listWorkspacesWithDecisionCards(deps.db, input.here.accountId)).filter(
    (id) => id !== input.here.workspaceId && (every || id === asked),
  );
  const open: CardWorkspace[] = [];
  for (const id of on) {
    const found = await openWorkspace(deps, input, id, "sessions:read");
    if (!found) continue;
    await requireContentMay("from_there", deps, input, id);
    open.push(found);
  }
  if (!every && open.length === 0) throw new ToolRefusal(NOT_REACHABLE);
  return open;
}

/** Throws where one workspace's content may not reach the other. */
async function requireContentMay(
  flow: OtherWorkspaceContentFlow,
  deps: ApiRouteDeps,
  { here }: CardsElsewhere,
  thereWorkspaceId: string,
): Promise<void> {
  const refused = await otherWorkspaceContentRefusal(deps.db, { here, thereWorkspaceId, flow });
  if (!refused) return;
  const [text] = refused.content;
  throw new ToolRefusal(text?.type === "text" ? text.text : NOT_REACHABLE);
}
