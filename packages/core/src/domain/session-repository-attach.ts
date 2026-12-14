import {
  ResourceRefConflictError,
  githubRepositoryIdOf,
  mergeResourceRefs,
  resourcesIncludeRepository,
  type RepositoryResourceRef,
  type ResourceRef,
  type Session,
} from "@opengeni/contracts";
import {
  admitRequestedRepositories,
  appendSessionEventsWithLockedSessionUpdate,
  assertSessionIsNotImported,
  requireSession,
  type Database,
  type RepositoryAttachRequester,
} from "@opengeni/db";
import { publishDurableSessionEvents, type EventBus } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import { validateGitHubRepositorySelection } from "./resources";

export const SESSION_RESOURCES_ADDED_EVENT = "session.resources.added" as const;

/** What attaching one repository to a running chat did. */
export type SessionRepositoryAttachResult = {
  /** False when the chat already attached the repository; nothing changed. */
  attached: boolean;
  /** True when a person had removed the repository from the chat earlier. */
  reattached: boolean;
  session: Session;
  /** The events written; already published unless the caller deferred them. */
  events: Awaited<ReturnType<typeof appendSessionEventsWithLockedSessionUpdate>>;
};

/**
 * Attach one repository to a chat that has already started, on behalf of a
 * person: the caller has already checked that a person asked for or approved
 * exactly this repository. The repository joins the chat's live repository
 * membership, which the Git broker, the GitHub tools and every new Git
 * credential mint read, and the next turn clones it like any attached
 * repository. A turn already running keeps the credentials it started with.
 *
 * A person attaching a repository they removed earlier ends its removal
 * record, as when they attach it from the composer. The GitHub App allowlist
 * is checked again here; attaching a repository the chat already has is a
 * no-op, so a retry is safe.
 */
export async function attachSessionRepositoryResource(
  deps: { db: Database; bus: EventBus },
  input: { workspaceId: string; sessionId: string; resource: RepositoryResourceRef },
  options: {
    /** A caller in a transaction publishes the returned events after it commits. */
    deferPublication?: boolean;
    /**
     * Who asks (default a person). Anyone else, such as the scheduler, can't
     * undo a person's removal: a removed repository throws
     * `SessionRepositoryRemovedError`.
     */
    requester?: RepositoryAttachRequester;
  } = {},
): Promise<SessionRepositoryAttachResult> {
  const { workspaceId, sessionId, resource } = input;
  const current = await requireSession(deps.db, workspaceId, sessionId);
  assertSessionIsNotImported(current);
  if (resourcesIncludeRepository(current.resources, resource.uri)) {
    return { attached: false, reattached: false, session: current, events: [] };
  }
  // Only the new repository: the chat's others were checked when they were
  // attached, and one the App has since lost must not block every attach.
  await validateGitHubRepositorySelection(deps.db, workspaceId, [resource]);
  let attached = false;
  let reattached = false;
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    workspaceId,
    sessionId,
    (session) => {
      // Re-read under the session lock: a concurrent attach wins once.
      if (resourcesIncludeRepository(session.resources, resource.uri)) return { events: [] };
      let resources;
      try {
        resources = mergeResourceRefs(session.resources, [resource], { rejectConflicts: true });
      } catch (error) {
        if (error instanceof ResourceRefConflictError) {
          throw new HTTPException(409, { message: error.message });
        }
        throw error;
      }
      const admission = admitRequestedRepositories({
        removedRepositories: session.removedRepositories ?? [],
        requested: [resource],
        requester: options.requester ?? "person",
      });
      attached = true;
      reattached = admission.changed;
      return {
        events: [
          {
            type: SESSION_RESOURCES_ADDED_EVENT,
            payload: { resources: [resource], ...(reattached ? { reattached: true } : {}) },
          },
        ],
        update: {
          resources,
          ...(admission.changed ? { removedRepositories: admission.removedRepositories } : {}),
        },
      };
    },
    { activity: "semantic" },
  );
  if (events.length > 0 && !options.deferPublication) {
    await publishDurableSessionEvents(deps.bus, workspaceId, sessionId, events);
  }
  return {
    attached,
    reattached,
    session: attached ? await requireSession(deps.db, workspaceId, sessionId) : current,
    events,
  };
}

/**
 * Move a chat's GitHub App repository to another installation of the same
 * repository, such as after the App was reinstalled: the held binding keeps
 * its ref, folder and options and only its installation changes. For the
 * scheduler, when a chat it continues holds an agent's repository under an
 * installation the workspace no longer allows. The new pair is checked
 * against the allowlist here; Your GitHub bindings and repositories the chat
 * doesn't hold are left alone. Returns no events when nothing changed.
 */
export async function rebindSessionGitHubRepositoryInstallation(
  deps: { db: Database; bus: EventBus },
  input: {
    workspaceId: string;
    sessionId: string;
    githubRepositoryId: number;
    githubInstallationId: number;
  },
  options: { deferPublication?: boolean } = {},
): Promise<{ session: Session | null; events: SessionRepositoryAttachResult["events"] }> {
  const { workspaceId, sessionId, githubRepositoryId, githubInstallationId } = input;
  // Held through the GitHub App, in either shape: `githubRepositoryId` and
  // `githubInstallationId`, or a legacy binding's `repositoryId` and
  // `installationId` under provider `github` (as the selection check reads them).
  const installationOf = (resource: RepositoryResourceRef): number | null => {
    const raw =
      resource.githubInstallationId ??
      (resource.provider === "github" ? resource.installationId : undefined);
    const value = typeof raw === "string" && /^\d+$/u.test(raw) ? Number(raw) : raw;
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const heldApp = (resources: readonly ResourceRef[]) =>
    resources.find(
      (resource): resource is RepositoryResourceRef =>
        resource.kind === "repository" &&
        resource.connectionType !== "github_personal" &&
        githubRepositoryIdOf(resource) === githubRepositoryId &&
        installationOf(resource) !== null,
    );
  const current = await requireSession(deps.db, workspaceId, sessionId);
  assertSessionIsNotImported(current);
  const before = heldApp(current.resources);
  if (!before || installationOf(before) === githubInstallationId) {
    return { session: null, events: [] };
  }
  // Only when the held installation no longer reaches it: one still allowed stays.
  const stillAllowed = await validateGitHubRepositorySelection(deps.db, workspaceId, [before]).then(
    () => true,
    (error: unknown) => {
      if (error instanceof HTTPException && error.status === 422) return false;
      throw error;
    },
  );
  if (stillAllowed) return { session: null, events: [] };
  const moved = (resource: RepositoryResourceRef): RepositoryResourceRef => {
    const {
      credentialBindingId: _binding,
      installationId: _alias,
      repositoryId: _legacyId,
      connectionId: _connection,
      ...rest
    } = resource;
    // The GitHub App's own shape, bound through the allowlisted installation.
    return { ...rest, githubRepositoryId, githubInstallationId };
  };
  await validateGitHubRepositorySelection(deps.db, workspaceId, [moved(before)]);
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    workspaceId,
    sessionId,
    (session) => {
      const held = heldApp(session.resources);
      if (!held || installationOf(held) === githubInstallationId) return { events: [] };
      const next = moved(held);
      return {
        events: [
          { type: SESSION_RESOURCES_ADDED_EVENT, payload: { resources: [next], rebound: true } },
        ],
        update: {
          resources: session.resources.map((resource) => (resource === held ? next : resource)),
        },
      };
    },
    { activity: "semantic" },
  );
  if (events.length > 0 && !options.deferPublication) {
    await publishDurableSessionEvents(deps.bus, workspaceId, sessionId, events);
  }
  return {
    session: events.length > 0 ? await requireSession(deps.db, workspaceId, sessionId) : null,
    events,
  };
}
