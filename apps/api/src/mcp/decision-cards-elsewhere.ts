// The person's cards in their other workspaces, for a private chat with full
// access (docs/decision-cards.md). Everything runs as the person who gave that
// access, so an agent reaches exactly the cards and chats they can open there.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AccessGrant } from "@opengeni/contracts";
import { type ApiRouteDeps, hasPermission, verifiedPersonWorkspaceGrants } from "@opengeni/core";
import {
  assertWorkspaceContentFlowAllowed,
  getWorkspace,
  listWorkspacesWithDecisionCards,
  WorkspaceContentFlowRefusedError,
} from "@opengeni/db";
import type { ElsewhereCall, SessionAdminReach } from "./session-admin-access-tools";
import { personWithFullAccess } from "./session-other-workspace";
import { ToolRefusal } from "./tool-refusal";
import {
  contentFlowCheckFailure,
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
  /** The call that reaches there. */
  call: ElsewhereCall;
};

const NOT_REACHABLE =
  "There is no workspace with that id where the person who gave this session full access can use decision cards.";
const READS_ONLY =
  "The person who gave this session full access can read that workspace but not write in its chats, so they can't answer cards there.";

/**
 * The person's own live grants, their Personal workspace's among them. Throws
 * unless this turn may act on their cards in their other workspaces.
 */
async function requireReach(
  deps: ApiRouteDeps,
  { call, inPrivate, reach, subjectId }: CardsElsewhere,
): Promise<readonly AccessGrant[]> {
  const what = { reach: "decision_card reaches", things: "cards" } as const;
  const acting = await personWithFullAccess(reach, call, what, subjectId);
  if ("refused" in acting) throw new ToolRefusal(acting.refused);
  if (!inPrivate) {
    throw new ToolRefusal(
      "Others can read this chat, so it reaches only cards in this workspace. A private chat with full access reaches the others.",
    );
  }
  const { caller } = acting.person;
  if (caller.kind !== "person") return [];
  return await verifiedPersonWorkspaceGrants(deps, {
    organizationId: caller.accountId,
    subjectId: caller.subjectId,
    permissions: caller.access.permissions,
    workspaceScope: caller.access.workspaceScope,
  });
}

async function openWorkspace(
  deps: ApiRouteDeps,
  grants: readonly AccessGrant[],
  workspaceId: string,
): Promise<CardWorkspace | null> {
  const grant = grants.find((each) => each.workspaceId === workspaceId);
  if (!grant || !hasPermission(grant.permissions, "sessions:read", grant.permissionMode)) {
    return null;
  }
  const workspace = await getWorkspace(deps.db, workspaceId);
  return workspace && { grant, name: workspace.name };
}

/** One other workspace, for a call that also carries this chat's words there. */
export async function requireCardWorkspace(
  deps: ApiRouteDeps,
  input: CardsElsewhere,
  workspaceId: string,
  use: "read" | "write",
): Promise<CardWorkspace> {
  const grants = await requireReach(deps, input);
  const on = await listWorkspacesWithDecisionCards(deps.db, input.here.accountId);
  const found = on.includes(workspaceId) ? await openWorkspace(deps, grants, workspaceId) : null;
  if (!found) throw new ToolRefusal(NOT_REACHABLE);
  const { permissions, permissionMode } = found.grant;
  if (use === "write" && !hasPermission(permissions, "sessions:control", permissionMode)) {
    throw new ToolRefusal(READS_ONLY);
  }
  await requireContentMay("both_ways", deps, input, workspaceId);
  return found;
}

/**
 * The other workspaces whose cards `list` may bring here: the one asked for, or
 * every one, with the names of those whose content must not come to this one.
 */
export async function readableCardWorkspaces(
  deps: ApiRouteDeps,
  input: CardsElsewhere,
  asked: string,
): Promise<{ open: CardWorkspace[]; refused: string[] }> {
  const grants = await requireReach(deps, input);
  const every = asked === EVERY_WORKSPACE;
  const on = (await listWorkspacesWithDecisionCards(deps.db, input.here.accountId)).filter(
    (id) => id !== input.here.workspaceId && (every || id === asked),
  );
  const open: CardWorkspace[] = [];
  const refused: string[] = [];
  for (const id of on) {
    const found = await openWorkspace(deps, grants, id);
    if (!found) continue;
    if (every && !(await contentMayCome(deps, input, id))) {
      refused.push(found.name);
      continue;
    }
    if (!every) await requireContentMay("from_there", deps, input, id);
    open.push(found);
  }
  if (!every && open.length === 0) throw new ToolRefusal(NOT_REACHABLE);
  return { open, refused };
}

/** Whether a workspace's content may come to this one; throws when that can't be read. */
async function contentMayCome(
  deps: ApiRouteDeps,
  { here }: CardsElsewhere,
  workspaceId: string,
): Promise<boolean> {
  try {
    const source = { accountId: here.accountId, workspaceId };
    await assertWorkspaceContentFlowAllowed(deps.db, { source, target: here });
    return true;
  } catch (error) {
    if (error instanceof WorkspaceContentFlowRefusedError) return false;
    throw new ToolRefusal(refusalText(contentFlowCheckFailure(error, "after")));
  }
}

/** Throws where one workspace's content may not reach the other. */
async function requireContentMay(
  flow: OtherWorkspaceContentFlow,
  deps: ApiRouteDeps,
  { here }: CardsElsewhere,
  thereWorkspaceId: string,
): Promise<void> {
  const refused = await otherWorkspaceContentRefusal(deps.db, { here, thereWorkspaceId, flow });
  if (refused) throw new ToolRefusal(refusalText(refused));
}

const refusalText = ({ content: [first] }: CallToolResult): string =>
  first?.type === "text" ? first.text : NOT_REACHABLE;
