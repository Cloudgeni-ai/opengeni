/**
 * Names for creators frozen without one, without React or the web app's
 * context, so the phone app names people by the same rule. `creator-labels`
 * holds the web app's hooks over it. Display only.
 */
import type { WorkspaceMember } from "@opengeni/sdk";

import { creatorType, type CreatorRef } from "./creator-initials";

/** Reads the people of a workspace. */
export type MembersClient = {
  listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]>;
};

/** Names by subject id. */
export type MemberLabels = ReadonlyMap<string, string>;

// One read per workspace, shared by every row; an entry belongs to the
// client that read it, so another account or access key reads again.
const MEMBER_READ_RETRY_MS = 60_000;

const memberLabelCache = new Map<string, { client: object; pending: Promise<MemberLabels> }>();

/** Forget cached member names (tests; a later read fetches them again). */
export function forgetCreatorLabels(): void {
  memberLabelCache.clear();
}

/** The workspace members' names: one read per workspace, empty when it can't be read. */
export function memberLabels(client: MembersClient, workspaceId: string): Promise<MemberLabels> {
  const cached = memberLabelCache.get(workspaceId);
  if (cached && cached.client === client) return cached.pending;
  const pending = client.listWorkspaceMembers(workspaceId).then(
    (members) => {
      const labels = new Map<string, string>();
      for (const member of members) {
        const label = member.subjectLabel?.trim();
        if (label) labels.set(member.subjectId, label);
      }
      return labels as MemberLabels;
    },
    () => {
      // Unreadable now: no names. Every row shares this answer for a while,
      // then a later row asks again.
      setTimeout(() => {
        if (memberLabelCache.get(workspaceId)?.pending === pending) {
          memberLabelCache.delete(workspaceId);
        }
      }, MEMBER_READ_RETRY_MS);
      return new Map() as MemberLabels;
    },
  );
  memberLabelCache.set(workspaceId, { client, pending });
  return pending;
}

/** Whether a creator is a person the app has no frozen name for. */
export function creatorNeedsLabel(createdBy: CreatorRef | null | undefined): boolean {
  return Boolean(
    createdBy &&
    createdBy.kind === "subject" &&
    creatorType(createdBy) === "person" &&
    !createdBy.label?.trim(),
  );
}

/**
 * The creator with a name filled in when it was frozen without one: the
 * signed-in person's own label, else the member's name once members load.
 * Unchanged otherwise, and unchanged while no name is known.
 */
export function resolveCreatorLabel(
  createdBy: CreatorRef | null,
  self: { subjectId: string; subjectLabel?: string | undefined } | null,
  members: MemberLabels | null,
): CreatorRef | null {
  if (!createdBy || !creatorNeedsLabel(createdBy)) return createdBy;
  const own =
    self && self.subjectId === createdBy.subjectId ? self.subjectLabel?.trim() || null : null;
  const label = own ?? members?.get(createdBy.subjectId) ?? null;
  return label ? { ...createdBy, label } : createdBy;
}
