import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import type { BillingPlanBalance } from "@opengeni/sdk";
import {
  isSeatLimitError,
  seatUpgradeFromError,
  type CatalogPlan,
  type SeatUpgrade,
} from "@opengeni/react/app/lib/subscription-plans";
import { retryOrganizationUserSetupDelivery } from "@opengeni/sdk/organization-user-setup";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { apiErrorFacts, userErrorText } from "@opengeni/react/ui/api-error";
import {
  beginOrganizationAdminOperation,
  isOrganizationConflict,
  organizationAdminIdentityKey,
  organizationAdminOperationSlot,
  ownsOrganizationAdminOperation,
  sameOrganizationAdminIdentity,
  type OrganizationAdminIdentity,
  type OrganizationAdminOperation,
  type OrganizationAdminOperationLane,
  type OrganizationAdminOperationSlot,
  type OrganizationAdminResource,
} from "@opengeni/react/app/lib/organization-admin";
import type {
  OrganizationAdministrationOverview,
  OrganizationAdministrationOverviewQuery,
  OrganizationInvitation,
  OrganizationMember,
  OrganizationMemberNames,
  OrganizationMembershipRole,
  OrganizationProductUser,
  OrganizationProductUsers,
  OrganizationWorkspaceAccess,
  OrganizationWorkspaceAccessMember,
} from "@opengeni/react/app/types";

/* ----------------------------------------------------------------------------
   The organization's people, invitations and shared workspaces, loaded once
   for the People, Workspaces and General pages, with every change they make.

   Shared workspaces arrive in pages (an organization can hold thousands):
   `overview.value.workspaces` is the pages read so far, in name order, and
   `loadMoreWorkspaces` reads the next. Re-reads after a change keep as many
   workspaces loaded as before. Lists that must reach a workspace the pages
   haven't (a search, a person's access) read pages straight from the server.

   Each read and write keeps the ownership fence it had before: a response
   that arrives after the signed-in identity or a newer request changed is
   dropped. Writes whose outcome is unknown keep their operation id, so trying
   again reconciles the same request instead of making a second one.
   -------------------------------------------------------------------------- */

export type WorkspaceRoleId = "viewer" | "member" | "admin";
export type MemberAction = "suspend" | "reactivate" | "offboard";

/** A user-facing error: what happened and what to do. Thrown by the actions. */
export class DirectoryActionError extends Error {}

interface Loaded<Value> {
  value: Value;
  loading: boolean;
  error: Error | null;
}

interface Owned<Value> extends Loaded<Value> {
  ownerKey: string;
}

type Pending<Request> = Request & { operationId: string };

export interface InviteResult {
  sent: OrganizationInvitation[];
  failed: {
    email: string;
    message: string;
    seatLimitReached?: boolean;
    /** The plan the seat refusal names, when the server sent one. */
    upgrade?: SeatUpgrade | null;
  }[];
}

export interface OrganizationDirectory {
  plan: BillingPlanBalance | null;
  /** The live plan catalog, for naming the plan that adds seats. */
  plans: readonly CatalogPlan[];
  identity: OrganizationAdminIdentity;
  /** How the signed-in person is named when the server has no name ("Local dev"). */
  youLabel: string | null;
  actorRole: OrganizationMembershipRole | null;
  /** Owners and admins manage people and workspaces. */
  canAdminister: boolean;
  /** Single-user local mode: no people, no invitations. */
  singleUser: boolean;
  /** A managed human session (people and invitations exist). */
  managedSession: boolean;
  overview: Loaded<OrganizationAdministrationOverview | null>;
  members: Loaded<OrganizationMember[]>;
  /**
   * Who is in the organization by name only, for a member who isn't an owner
   * or admin (they get `members`). `available` is false while the server
   * doesn't offer the names list yet.
   */
  memberNames: Loaded<OrganizationMemberNames>;
  invitations: Loaded<{ invitations: OrganizationInvitation[]; nextCursor: string | null }>;
  /** Workspace ids the signed-in person can open. */
  accessibleWorkspaceIds: ReadonlySet<string>;
  /** Your own organization membership, when the members list has it. */
  you: OrganizationMember | null;
  reload: () => Promise<void>;
  loadMoreInvitations: () => Promise<void>;
  /** Every shared workspace is in `overview.value.workspaces`. */
  workspacesComplete: boolean;
  loadingMoreWorkspaces: boolean;
  /** Reads the next page of shared workspaces into `overview`. */
  loadMoreWorkspaces: () => Promise<void>;
  /** One page of shared workspaces read straight from the server (searches, pickers). */
  readWorkspacePage: (
    page: OrganizationAdministrationOverviewQuery,
  ) => Promise<OrganizationAdministrationOverview>;
  /**
   * One shared workspace with one page of its roster (null when it isn't a
   * shared workspace of this organization), read straight from the server.
   */
  readWorkspace: (
    workspaceId: string,
    options?: { organizationMembershipId?: string; memberLimit?: number },
  ) => Promise<OrganizationWorkspaceAccess | null>;
  /**
   * A workspace opened by id, read with its whole roster when the loaded
   * pages lack it or part of its roster; null until `loadWorkspaceDetail`.
   */
  workspaceDetail: (workspaceId: string) => Loaded<OrganizationWorkspaceAccess | null> | null;
  loadWorkspaceDetail: (workspaceId: string) => Promise<void>;
  /** Reads the next page of an opened workspace's roster. */
  loadMoreWorkspaceMembers: (workspaceId: string) => Promise<void>;
  /**
   * A shared workspace's name when known, null when it's known to be gone,
   * undefined when no page read so far has it.
   */
  workspaceName: (workspaceId: string) => string | null | undefined;
  /** Looks up the names `workspaceName` doesn't know yet. */
  resolveWorkspaceNames: (workspaceIds: readonly string[]) => Promise<void>;
  /** Changes after every workspace or access change, so independent reads refresh. */
  accessRevision: number;

  renameOrganization: (name: string) => Promise<void>;
  createWorkspace: (name: string) => Promise<string | null>;
  renameWorkspace: (workspace: OrganizationWorkspaceAccess, name: string) => Promise<void>;
  deleteWorkspace: (workspace: OrganizationWorkspaceAccess) => Promise<void>;
  /** Names of the Slack agents that work in a workspace (deleted with it). */
  slackAgentNames: (workspaceId: string) => Promise<string[]>;
  /** Gives or changes a workspace role. `current` is the grant being replaced, if any. */
  setWorkspaceRole: (input: {
    workspaceId: string;
    organizationMembershipId: string;
    role: WorkspaceRoleId;
    current: OrganizationWorkspaceAccessMember | null;
  }) => Promise<void>;
  removeWorkspaceAccess: (input: {
    workspaceId: string;
    member: OrganizationWorkspaceAccessMember;
  }) => Promise<void>;
  changeOrganizationRole: (
    member: OrganizationMember,
    role: OrganizationMembershipRole,
  ) => Promise<void>;
  transitionMember: (member: OrganizationMember, action: MemberAction) => Promise<void>;
  /**
   * One page of the organization's product users (an embedding product's end
   * users, which `members` leaves out), read straight from the server.
   */
  readProductUsers: (page: {
    q?: string;
    cursor?: string;
    limit?: number;
  }) => Promise<OrganizationProductUsers>;
  /** Suspends, restores or removes a product user (the same member transition); returns them after. */
  transitionProductUser: (
    user: OrganizationProductUser,
    action: MemberAction,
  ) => Promise<OrganizationProductUser>;
  invite: (input: {
    emails: string[];
    role: OrganizationMembershipRole;
    workspaceIds: string[];
    /** Their Console role once they join (Console's invite only). */
    consoleRole?: "viewer" | "editor" | undefined;
  }) => Promise<InviteResult>;
  retryInvitation: (invitation: OrganizationInvitation) => Promise<OrganizationInvitation>;
  revokeInvitation: (invitation: OrganizationInvitation) => Promise<void>;
}

const DirectoryContext = createContext<OrganizationDirectory | null>(null);

export function useOrganizationDirectory(): OrganizationDirectory {
  const value = useContext(DirectoryContext);
  if (!value) throw new Error("useOrganizationDirectory needs an OrganizationDirectoryProvider");
  return value;
}

/** For the settings shell, which renders above or without the provider. */
export function useOptionalOrganizationDirectory(): OrganizationDirectory | null {
  return useContext(DirectoryContext);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isOutcomeUnknown(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { outcomeUnknown?: unknown }).outcomeUnknown === true
  );
}

/** One user-facing sentence for a failed write. */
function failure(error: unknown, conflict: string): DirectoryActionError {
  if (isOutcomeUnknown(error)) {
    return new DirectoryActionError(
      "We couldn't confirm whether that worked. Try again to finish the same change safely.",
    );
  }
  if (isOrganizationConflict(error)) return new DirectoryActionError(conflict);
  return new DirectoryActionError(userErrorText(error), { cause: error });
}

/** Invitations and their account setup links last 48 hours (CASA 1.1.2). */
export const INVITATION_LIFETIME_MS = 48 * 60 * 60 * 1000;

const EMPTY_INVITATIONS = { invitations: [] as OrganizationInvitation[], nextCursor: null };
/** The most access rows one read returns (the server's page limit). */
const ROSTER_PAGE = 200;

/** A later page appended to the pages read so far; the later page's summary wins. */
function appendWorkspacePage(
  pages: OrganizationAdministrationOverview,
  page: OrganizationAdministrationOverview,
): OrganizationAdministrationOverview {
  const seen = new Set(pages.workspaces.map((workspace) => workspace.id));
  return {
    ...page,
    workspaces: [
      ...pages.workspaces,
      ...page.workspaces.filter((workspace) => !seen.has(workspace.id)),
    ],
  };
}

function isNotFound(error: unknown): boolean {
  return apiErrorFacts(error).status === 404;
}
const NO_MEMBER_NAMES: OrganizationMemberNames = { available: false, members: [] };

export function OrganizationDirectoryProvider({
  client,
  identity,
  actorRole,
  managedSession,
  singleUser,
  accessibleWorkspaceIds,
  youLabel = null,
  onAuthorityChanged,
  onCreateWorkspace,
  onDeleteWorkspace,
  children,
}: {
  youLabel?: string | null;
  client: ChatClient<OpenGeniBrowserClient>;
  identity: OrganizationAdminIdentity;
  actorRole: OrganizationMembershipRole | null;
  /** A managed human session or the single-user local administrator. */
  managedSession: boolean;
  singleUser: boolean;
  accessibleWorkspaceIds: ReadonlySet<string>;
  /** Refreshes the signed-in person's grants after a change that affects them. */
  onAuthorityChanged: () => void | Promise<void>;
  /** Creates a shared workspace; returns its id when known. */
  onCreateWorkspace: (name: string, operationId: string) => Promise<string | null>;
  /** Deletes a shared workspace and moves away from it when it's the one in the URL. */
  onDeleteWorkspace: (workspaceId: string) => Promise<void>;
  children: ReactNode;
}) {
  const identityKey = organizationAdminIdentityKey(identity);
  const identityRef = useRef<OrganizationAdminIdentity | null>(identity);
  identityRef.current = identity;
  const sequenceRef = useRef(new Map<OrganizationAdminOperationSlot, number>());
  const activeRef = useRef(new Map<OrganizationAdminOperationSlot, OrganizationAdminOperation>());
  const canAdminister = actorRole === "owner" || actorRole === "admin";
  const peopleEnabled = managedSession && canAdminister && !singleUser;
  const namesEnabled = managedSession && actorRole === "member" && !singleUser;

  const [overview, setOverview] = useState<Owned<OrganizationAdministrationOverview | null>>({
    ownerKey: "",
    value: null,
    loading: true,
    error: null,
  });
  // How many workspaces the pages hold, so a re-read keeps the list as deep.
  const loadedWorkspacesRef = useRef({ ownerKey: "", count: 0 });
  const [loadingMoreWorkspaces, setLoadingMoreWorkspaces] = useState(false);
  const [details, setDetails] = useState<{
    ownerKey: string;
    value: Record<string, Loaded<OrganizationWorkspaceAccess | null>>;
  }>({ ownerKey: "", value: {} });
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const [knownNames, setKnownNames] = useState<{
    ownerKey: string;
    value: Record<string, string | null>;
  }>({ ownerKey: "", value: {} });
  const [accessRevision, setAccessRevision] = useState(0);
  const [members, setMembers] = useState<Owned<OrganizationMember[]>>({
    ownerKey: "",
    value: [],
    loading: true,
    error: null,
  });
  const [memberNames, setMemberNames] = useState<Owned<OrganizationMemberNames>>({
    ownerKey: "",
    value: NO_MEMBER_NAMES,
    loading: true,
    error: null,
  });
  const [invitations, setInvitations] = useState<
    Owned<{ invitations: OrganizationInvitation[]; nextCursor: string | null }>
  >({ ownerKey: "", value: EMPTY_INVITATIONS, loading: true, error: null });
  const [planState, setPlanState] = useState<{
    ownerKey: string;
    plan: BillingPlanBalance | null;
    plans: readonly CatalogPlan[];
  }>({ ownerKey: "", plan: null, plans: [] });
  // Both reads are necessary: existing plan rows can remain while the feature is off.
  // A re-read keeps the previous plan until it answers, so the seat notice
  // doesn't flicker after invitations change; another identity starts empty.
  useEffect(() => {
    let active = true;
    const empty = { ownerKey: identityKey, plan: null, plans: [] };
    if (!peopleEnabled) {
      setPlanState(empty);
      return;
    }
    setPlanState((current) => (current.ownerKey === identityKey ? current : empty));
    void (async () => {
      try {
        const billing = await client.getBilling({ accountId: identity.organizationId });
        if (!active) return;
        if (!billing.balance.plan) {
          setPlanState(empty);
          return;
        }
        const catalog = await client.getBillingSubscriptionPlans({
          accountId: identity.organizationId,
        });
        if (active)
          setPlanState(
            catalog.plan
              ? { ownerKey: identityKey, plan: catalog.plan, plans: catalog.plans }
              : empty,
          );
      } catch {
        /* Billing details are optional for people administrators. */
      }
    })();
    return () => {
      active = false;
    };
  }, [
    client,
    identity.organizationId,
    identityKey,
    peopleEnabled,
    members.value,
    invitations.value,
  ]);

  // Writes whose outcome is unknown, by target, so a retry reuses the operation id.
  const pendingRef = useRef(new Map<string, Pending<Record<string, unknown>>>());

  const claim = useCallback(
    (resource: OrganizationAdminResource, lane: OrganizationAdminOperationLane) => {
      const slot = organizationAdminOperationSlot(resource, lane);
      const operation = beginOrganizationAdminOperation({
        identity,
        resource,
        lane,
        previousSequence: sequenceRef.current.get(slot) ?? 0,
      });
      sequenceRef.current.set(slot, operation.sequence);
      activeRef.current.set(slot, operation);
      return operation;
    },
    [identity],
  );
  const owns = useCallback(
    (operation: OrganizationAdminOperation) =>
      ownsOrganizationAdminOperation({
        currentIdentity: identityRef.current,
        currentOperation:
          activeRef.current.get(
            organizationAdminOperationSlot(operation.resource, operation.lane),
          ) ?? null,
        accepted: operation,
      }),
    [],
  );
  const ownsIdentity = useCallback(
    () => sameOrganizationAdminIdentity(identityRef.current, identity),
    [identity],
  );

  useEffect(() => {
    const active = activeRef.current;
    const pending = pendingRef.current;
    identityRef.current = identity;
    return () => {
      identityRef.current = null;
      active.clear();
      pending.clear();
    };
  }, [identity]);

  /** Reuses unchanged input, retaining any generated fields with the complete request. */
  const attempt = useCallback(
    <
      Request extends Record<string, unknown>,
      Generated extends Record<string, unknown> = Record<never, never>,
    >(
      key: string,
      request: Request,
      generated?: () => Generated,
    ): Pending<Request & Generated> => {
      const pending = pendingRef.current.get(key);
      if (pending) {
        const { operationId: _operationId, ...rest } = pending;
        // Generated values (such as invitation expiry) are not editable intent.
        // Keep their first values when retrying an outcome-unknown request.
        const previousInput = generated
          ? Object.fromEntries(Object.keys(request).map((field) => [field, rest[field]]))
          : rest;
        if (JSON.stringify(previousInput) === JSON.stringify(request)) {
          return pending as Pending<Request & Generated>;
        }
      }
      const next = { ...request, ...generated?.(), operationId: crypto.randomUUID() };
      pendingRef.current.set(key, next);
      return next as Pending<Request & Generated>;
    },
    [],
  );
  const settle = useCallback((key: string, error?: unknown) => {
    if (error === undefined || !isOutcomeUnknown(error)) pendingRef.current.delete(key);
  }, []);

  const loadOverview = useCallback(async () => {
    if (!managedSession || !canAdminister || !identity.organizationId) {
      setOverview({ ownerKey: identityKey, value: null, loading: false, error: null });
      return;
    }
    const operation = claim("overview", "read");
    setOverview((current) => ({
      ownerKey: identityKey,
      value: current.ownerKey === identityKey ? current.value : null,
      loading: true,
      error: null,
    }));
    try {
      const loaded = loadedWorkspacesRef.current;
      const keep = loaded.ownerKey === identityKey ? loaded.count : 0;
      let value = await client.getOrganizationAdministrationOverview(identity.organizationId);
      while (value.nextCursor && value.workspaces.length < keep) {
        if (!owns(operation)) return;
        value = appendWorkspacePage(
          value,
          await client.getOrganizationAdministrationOverview(identity.organizationId, {
            cursor: value.nextCursor,
          }),
        );
      }
      if (!owns(operation)) return;
      loadedWorkspacesRef.current = { ownerKey: identityKey, count: value.workspaces.length };
      setOverview({ ownerKey: identityKey, value, loading: false, error: null });
    } catch (error) {
      if (!owns(operation)) return;
      setOverview({ ownerKey: identityKey, value: null, loading: false, error: asError(error) });
    }
  }, [canAdminister, claim, client, identity.organizationId, identityKey, managedSession, owns]);

  const loadMoreWorkspaces = useCallback(async () => {
    const current = overview.ownerKey === identityKey ? overview.value : null;
    const cursor = current?.nextCursor;
    if (!cursor) return;
    setLoadingMoreWorkspaces(true);
    try {
      const page = await client.getOrganizationAdministrationOverview(identity.organizationId, {
        cursor,
      });
      if (!ownsIdentity()) return;
      // A re-read that replaced the pages meanwhile ends at another cursor.
      setOverview((state) => {
        if (state.ownerKey !== identityKey || state.value?.nextCursor !== cursor) return state;
        const value = appendWorkspacePage(state.value, page);
        loadedWorkspacesRef.current = { ownerKey: identityKey, count: value.workspaces.length };
        return { ...state, value };
      });
    } catch (error) {
      throw failure(error, "The workspaces changed. Refresh and try again.");
    } finally {
      setLoadingMoreWorkspaces(false);
    }
  }, [client, identity.organizationId, identityKey, overview, ownsIdentity]);

  const rememberNames = useCallback(
    (workspaces: readonly { id: string; name: string }[]) => {
      if (workspaces.length === 0) return;
      setKnownNames((current) => ({
        ownerKey: identityKey,
        value: {
          ...(current.ownerKey === identityKey ? current.value : {}),
          ...Object.fromEntries(workspaces.map((workspace) => [workspace.id, workspace.name])),
        },
      }));
    },
    [identityKey],
  );

  const readWorkspacePage = useCallback(
    async (page: OrganizationAdministrationOverviewQuery) => {
      const value = await client.getOrganizationAdministrationOverview(
        identity.organizationId,
        page,
      );
      if (ownsIdentity()) rememberNames(value.workspaces);
      return value;
    },
    [client, identity.organizationId, ownsIdentity, rememberNames],
  );

  const readWorkspace = useCallback(
    async (
      workspaceId: string,
      options: { organizationMembershipId?: string; memberLimit?: number } = {},
    ) => {
      try {
        return await client.getOrganizationWorkspace(identity.organizationId, workspaceId, options);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
    },
    [client, identity.organizationId],
  );

  /** A workspace with its roster read until it holds at least `keep` rows. */
  const readWholeWorkspace = useCallback(
    async (workspaceId: string, keep: number) => {
      let value = await readWorkspace(workspaceId, { memberLimit: ROSTER_PAGE });
      while (value?.membersNextCursor && value.members.length < keep) {
        const page = await client.getOrganizationWorkspace(identity.organizationId, workspaceId, {
          memberCursor: value.membersNextCursor,
          memberLimit: ROSTER_PAGE,
        });
        value = { ...page, members: [...value.members, ...page.members] };
      }
      return value;
    },
    [client, identity.organizationId, readWorkspace],
  );

  const setDetail = useCallback(
    (
      workspaceId: string,
      next: (
        current: Loaded<OrganizationWorkspaceAccess | null> | undefined,
      ) => Loaded<OrganizationWorkspaceAccess | null>,
    ) =>
      setDetails((current) => {
        const value = current.ownerKey === identityKey ? current.value : {};
        return {
          ownerKey: identityKey,
          value: { ...value, [workspaceId]: next(value[workspaceId]) },
        };
      }),
    [identityKey],
  );

  const loadWorkspaceDetail = useCallback(
    async (workspaceId: string) => {
      const known = detailsRef.current;
      const keep =
        known.ownerKey === identityKey ? (known.value[workspaceId]?.value?.members.length ?? 0) : 0;
      setDetail(workspaceId, (current) => ({
        value: current?.value ?? null,
        loading: true,
        error: null,
      }));
      try {
        const value = await readWholeWorkspace(workspaceId, keep);
        if (!ownsIdentity()) return;
        setDetail(workspaceId, () => ({ value, loading: false, error: null }));
        if (value) rememberNames([value]);
      } catch (error) {
        if (!ownsIdentity()) return;
        setDetail(workspaceId, (current) => ({
          value: current?.value ?? null,
          loading: false,
          error: asError(error),
        }));
      }
    },
    [identityKey, ownsIdentity, readWholeWorkspace, rememberNames, setDetail],
  );

  const loadMoreWorkspaceMembers = useCallback(
    async (workspaceId: string) => {
      const known = detailsRef.current;
      const current = known.ownerKey === identityKey ? known.value[workspaceId]?.value : null;
      const cursor = current?.membersNextCursor;
      if (!current || !cursor) return;
      try {
        const page = await client.getOrganizationWorkspace(identity.organizationId, workspaceId, {
          memberCursor: cursor,
          memberLimit: ROSTER_PAGE,
        });
        if (!ownsIdentity()) return;
        setDetail(workspaceId, (state) =>
          state?.value?.membersNextCursor === cursor
            ? {
                ...state,
                value: { ...page, members: [...state.value.members, ...page.members] },
              }
            : (state ?? { value: null, loading: false, error: null }),
        );
      } catch (error) {
        throw failure(error, "This workspace changed. Refresh and try again.");
      }
    },
    [client, identity.organizationId, identityKey, ownsIdentity, setDetail],
  );

  /** Re-reads every opened workspace after a change. */
  const refreshWorkspaceDetails = useCallback(async () => {
    const known = detailsRef.current;
    if (known.ownerKey !== identityKey) return;
    await Promise.all(Object.keys(known.value).map((id) => loadWorkspaceDetail(id)));
  }, [identityKey, loadWorkspaceDetail]);

  /** After any change to workspaces or access: the pages, opened workspaces and readers. */
  const workspacesChanged = useCallback(async () => {
    setAccessRevision((revision) => revision + 1);
    await Promise.all([loadOverview(), refreshWorkspaceDetails()]);
  }, [loadOverview, refreshWorkspaceDetails]);

  const loadMembers = useCallback(async () => {
    if (!peopleEnabled) {
      setMembers({ ownerKey: identityKey, value: [], loading: false, error: null });
      return;
    }
    const operation = claim("members", "read");
    setMembers((current) => ({
      ownerKey: identityKey,
      value: current.ownerKey === identityKey ? current.value : [],
      loading: true,
      error: null,
    }));
    try {
      const response = await client.listOrganizationAdministrationMembers(identity.organizationId);
      if (!owns(operation)) return;
      setMembers({ ownerKey: identityKey, value: response.members, loading: false, error: null });
    } catch (error) {
      if (!owns(operation)) return;
      setMembers({ ownerKey: identityKey, value: [], loading: false, error: asError(error) });
    }
  }, [claim, client, identity.organizationId, identityKey, owns, peopleEnabled]);

  const loadMemberNames = useCallback(async () => {
    if (!namesEnabled) {
      setMemberNames({
        ownerKey: identityKey,
        value: NO_MEMBER_NAMES,
        loading: false,
        error: null,
      });
      return;
    }
    // Members never load the administration list, so the slot is theirs.
    const operation = claim("members", "read");
    setMemberNames((current) => ({
      ownerKey: identityKey,
      value: current.ownerKey === identityKey ? current.value : NO_MEMBER_NAMES,
      loading: true,
      error: null,
    }));
    try {
      const value = await client.listOrganizationMemberNames(identity.organizationId);
      if (!owns(operation)) return;
      setMemberNames({ ownerKey: identityKey, value, loading: false, error: null });
    } catch (error) {
      if (!owns(operation)) return;
      setMemberNames({
        ownerKey: identityKey,
        value: NO_MEMBER_NAMES,
        loading: false,
        error: asError(error),
      });
    }
  }, [claim, client, identity.organizationId, identityKey, namesEnabled, owns]);

  const loadInvitations = useCallback(
    async (cursor?: string, append = false) => {
      if (!peopleEnabled) {
        setInvitations({
          ownerKey: identityKey,
          value: EMPTY_INVITATIONS,
          loading: false,
          error: null,
        });
        return;
      }
      const operation = claim("admin-invitations", "read");
      setInvitations((current) => ({
        ownerKey: identityKey,
        value: current.ownerKey === identityKey ? current.value : EMPTY_INVITATIONS,
        loading: true,
        error: null,
      }));
      try {
        const response = await client.listOrganizationInvitationsForOrganization(
          identity.organizationId,
          { ...(cursor ? { cursor } : {}), limit: 50 },
        );
        if (!owns(operation)) return;
        setInvitations((current) => ({
          ownerKey: identityKey,
          value: {
            invitations:
              append && current.ownerKey === identityKey
                ? [...current.value.invitations, ...response.invitations]
                : response.invitations,
            nextCursor: response.nextCursor,
          },
          loading: false,
          error: null,
        }));
      } catch (error) {
        if (!owns(operation)) return;
        setInvitations((current) => ({
          ownerKey: identityKey,
          value: current.ownerKey === identityKey ? current.value : EMPTY_INVITATIONS,
          loading: false,
          error: asError(error),
        }));
      }
    },
    [claim, client, identity.organizationId, identityKey, owns, peopleEnabled],
  );

  const reload = useCallback(async () => {
    await Promise.all([
      loadOverview(),
      refreshWorkspaceDetails(),
      loadMembers(),
      loadMemberNames(),
      loadInvitations(),
    ]);
  }, [loadInvitations, loadMemberNames, loadMembers, loadOverview, refreshWorkspaceDetails]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /* ------------------------------------------------------------ mutations */

  const renameOrganization = useCallback(
    async (name: string) => {
      const current = overview.ownerKey === identityKey ? overview.value : null;
      if (!current) throw new DirectoryActionError("The organization hasn't loaded yet.");
      const key = "organization-name";
      const request = attempt(key, {
        name,
        expectedUpdatedAt: current.organization.updatedAt,
      });
      const operation = claim("overview", "mutation");
      try {
        const organization = await client.updateOrganizationName(identity.organizationId, request);
        settle(key);
        if (!owns(operation)) return;
        setOverview((state) =>
          state.ownerKey === identityKey && state.value
            ? { ...state, value: { ...state.value, organization } }
            : state,
        );
        await onAuthorityChanged();
      } catch (error) {
        settle(key, error);
        if (isOrganizationConflict(error) && ownsIdentity()) await loadOverview();
        throw failure(
          error,
          "Someone else changed the organization. Check the name and try again.",
        );
      }
    },
    [
      attempt,
      claim,
      client,
      identity.organizationId,
      identityKey,
      loadOverview,
      onAuthorityChanged,
      overview,
      owns,
      ownsIdentity,
      settle,
    ],
  );

  const createWorkspace = useCallback(
    async (name: string) => {
      const key = "create-workspace";
      const request = attempt(key, { name });
      try {
        const id = await onCreateWorkspace(request.name, request.operationId);
        settle(key);
        if (ownsIdentity()) await workspacesChanged();
        return id;
      } catch (error) {
        settle(key, error);
        throw failure(error, "That workspace changed. Refresh and try again.");
      }
    },
    [attempt, onCreateWorkspace, ownsIdentity, settle, workspacesChanged],
  );

  const renameWorkspace = useCallback(
    async (workspace: OrganizationWorkspaceAccess, name: string) => {
      const key = `rename-workspace:${workspace.id}`;
      const request = attempt(key, { name, expectedUpdatedAt: workspace.updatedAt });
      try {
        await client.updateOrganizationWorkspace(identity.organizationId, workspace.id, request);
        settle(key);
        if (ownsIdentity()) await workspacesChanged();
      } catch (error) {
        settle(key, error);
        if (isOrganizationConflict(error) && ownsIdentity()) await workspacesChanged();
        throw failure(error, "Someone else changed this workspace. Check its name and try again.");
      }
    },
    [attempt, client, identity.organizationId, ownsIdentity, settle, workspacesChanged],
  );

  const deleteWorkspace = useCallback(
    async (workspace: OrganizationWorkspaceAccess) => {
      try {
        await onDeleteWorkspace(workspace.id);
      } catch (error) {
        throw failure(error, "This workspace changed. Refresh and try again.");
      }
      if (!ownsIdentity()) return;
      setDetails((current) => {
        if (current.ownerKey !== identityKey || !(workspace.id in current.value)) return current;
        const { [workspace.id]: _deleted, ...rest } = current.value;
        return { ...current, value: rest };
      });
      setKnownNames((current) => ({
        ownerKey: identityKey,
        value: {
          ...(current.ownerKey === identityKey ? current.value : {}),
          [workspace.id]: null,
        },
      }));
      await workspacesChanged();
    },
    [identityKey, onDeleteWorkspace, ownsIdentity, workspacesChanged],
  );

  // Slack agents are listed per organization through any workspace the reader
  // is in; the administered workspace is one.
  const slackAgentNames = useCallback(
    async (workspaceId: string) => {
      const result = await client.listOpenGeniSlackAgents(identity.workspaceId);
      // An agent in several Slack installations is listed once per installation.
      const names = new Map<string, string>();
      for (const agent of result.agents) {
        if (agent.targetWorkspaceId === workspaceId) names.set(agent.id, agent.name);
      }
      return [...names.values()];
    },
    [client, identity.workspaceId],
  );

  const setWorkspaceRole = useCallback(
    async ({
      workspaceId,
      organizationMembershipId,
      role,
      current,
    }: {
      workspaceId: string;
      organizationMembershipId: string;
      role: WorkspaceRoleId;
      current: OrganizationWorkspaceAccessMember | null;
    }) => {
      const key = `workspace-access:${workspaceId}:${organizationMembershipId}`;
      const request = attempt(key, {
        role,
        expectedUpdatedAt: current?.updatedAt ?? null,
      });
      try {
        await client.putOrganizationWorkspaceMember(
          identity.organizationId,
          workspaceId,
          organizationMembershipId,
          request,
        );
        settle(key);
      } catch (error) {
        settle(key, error);
        if (isOrganizationConflict(error) && ownsIdentity()) await reload();
        throw failure(error, "Someone else changed this access. We refreshed it; try again.");
      }
      if (ownsIdentity()) await Promise.all([workspacesChanged(), loadMembers()]);
      if (organizationMembershipId === you(members, identity)?.id) await onAuthorityChanged();
    },
    [
      attempt,
      client,
      identity,
      loadMembers,
      workspacesChanged,
      members,
      onAuthorityChanged,
      ownsIdentity,
      reload,
      settle,
    ],
  );

  const removeWorkspaceAccess = useCallback(
    async ({
      workspaceId,
      member,
    }: {
      workspaceId: string;
      member: OrganizationWorkspaceAccessMember;
    }) => {
      if (!member.organizationMembershipId) {
        throw new DirectoryActionError("Service accounts get access from their API key.");
      }
      const key = `workspace-revoke:${workspaceId}:${member.organizationMembershipId}`;
      const request = attempt(key, { expectedUpdatedAt: member.updatedAt });
      try {
        await client.revokeOrganizationWorkspaceMember(
          identity.organizationId,
          workspaceId,
          member.organizationMembershipId,
          request,
        );
        settle(key);
      } catch (error) {
        settle(key, error);
        if (isOrganizationConflict(error) && ownsIdentity()) await reload();
        throw failure(error, "Someone else changed this access. We refreshed it; try again.");
      }
      if (ownsIdentity()) await Promise.all([workspacesChanged(), loadMembers()]);
      if (member.subjectId === identity.subjectId) await onAuthorityChanged();
    },
    [
      attempt,
      client,
      identity,
      loadMembers,
      workspacesChanged,
      onAuthorityChanged,
      ownsIdentity,
      reload,
      settle,
    ],
  );

  const replaceMember = useCallback(
    (updated: Partial<OrganizationMember> & { id: string }) =>
      setMembers((current) => ({
        ...current,
        value: current.value.map((candidate) =>
          candidate.id === updated.id ? { ...candidate, ...updated } : candidate,
        ),
      })),
    [],
  );

  const changeOrganizationRole = useCallback(
    async (member: OrganizationMember, role: OrganizationMembershipRole) => {
      const operation = claim("members", "mutation");
      try {
        const updated = await client.updateOrganizationMember(identity.organizationId, member.id, {
          kind: "change_role",
          role,
          expectedAuthorizationRevision: member.authorizationRevision,
          operationId: crypto.randomUUID(),
        });
        if (owns(operation)) replaceMember(updated);
        if (updated.subjectId === identity.subjectId) await onAuthorityChanged();
      } catch (error) {
        if (isOrganizationConflict(error) && ownsIdentity()) await loadMembers();
        throw failure(error, "Someone else changed this person. We refreshed their details.");
      }
    },
    [claim, client, identity, loadMembers, onAuthorityChanged, owns, ownsIdentity, replaceMember],
  );

  const transitionMember = useCallback(
    async (member: OrganizationMember, action: MemberAction) => {
      const operation = claim("members", "mutation");
      try {
        const updated = await client.updateOrganizationMember(identity.organizationId, member.id, {
          kind: action,
          expectedAuthorizationRevision: member.authorizationRevision,
          operationId: crypto.randomUUID(),
          reason: `${action} from the organization administration console`,
        });
        if (owns(operation)) replaceMember(updated);
        if (updated.subjectId === identity.subjectId) await onAuthorityChanged();
      } catch (error) {
        if (isOrganizationConflict(error) && ownsIdentity()) await loadMembers();
        throw failure(error, "Someone else changed this person. We refreshed their details.");
      }
      // Suspending and removing also end workspace access.
      if (ownsIdentity()) await Promise.all([workspacesChanged(), loadMembers()]);
    },
    [
      claim,
      client,
      identity,
      loadMembers,
      workspacesChanged,
      onAuthorityChanged,
      owns,
      ownsIdentity,
      replaceMember,
    ],
  );

  const readProductUsers = useCallback(
    async (page: { q?: string; cursor?: string; limit?: number }) => {
      try {
        return await client.listOrganizationProductUsers(identity.organizationId, page);
      } catch (error) {
        throw failure(error, "The product users changed. Refresh and try again.");
      }
    },
    [client, identity.organizationId],
  );

  const transitionProductUser = useCallback(
    async (user: OrganizationProductUser, action: MemberAction) => {
      let updated: { status: string; authorizationRevision: number };
      try {
        updated = await client.updateOrganizationMember(identity.organizationId, user.id, {
          kind: action,
          expectedAuthorizationRevision: user.authorizationRevision,
          operationId: crypto.randomUUID(),
          reason: `${action} product user from the organization administration console`,
        });
      } catch (error) {
        throw failure(error, "Someone else changed this product user. Refresh and try again.");
      }
      // Suspending and removing also end workspace access.
      if (ownsIdentity()) await workspacesChanged();
      const ended = action !== "reactivate";
      const status: OrganizationProductUser["status"] =
        updated.status === "suspended" ? "suspended" : "active";
      return {
        ...user,
        status,
        authorizationRevision: updated.authorizationRevision,
        ...(ended ? { sharedWorkspaceAccess: [], sharedWorkspaceCount: 0 } : {}),
      };
    },
    [client, identity.organizationId, ownsIdentity, workspacesChanged],
  );

  const invite = useCallback(
    async ({
      emails,
      role,
      workspaceIds,
      consoleRole,
    }: {
      emails: string[];
      role: OrganizationMembershipRole;
      workspaceIds: string[];
      consoleRole?: "viewer" | "editor" | undefined;
    }): Promise<InviteResult> => {
      const operation = claim("admin-invitations", "mutation");
      // Invitations and their setup links last 48 hours (the server caps them there).
      const expiresAt = new Date(Date.now() + INVITATION_LIFETIME_MS).toISOString();
      const sent: OrganizationInvitation[] = [];
      const failed: InviteResult["failed"] = [];
      for (const email of emails) {
        const key = `invite:${email}`;
        const request = attempt(
          key,
          {
            email,
            role,
            initialWorkspaceIds: [...workspaceIds].sort(),
            ...(consoleRole && role === "member" ? { consoleRole } : {}),
          },
          () => ({ expiresAt }),
        );
        try {
          const invitation = await client.createOrganizationInvitation(
            identity.organizationId,
            request,
          );
          settle(key);
          sent.push(invitation);
        } catch (error) {
          settle(key, error);
          failed.push({
            email,
            message: failure(error, "The invitation list changed. Check it and try again.").message,
            ...(isSeatLimitError(
              error,
              planState.ownerKey === identityKey && planState.plan
                ? { ...planState.plan, seatsUsed: planState.plan.seatsUsed + sent.length }
                : null,
            )
              ? { seatLimitReached: true, upgrade: seatUpgradeFromError(error) }
              : {}),
          });
        }
      }
      if (sent.length > 0 && owns(operation)) {
        // Changing the invitations re-reads the plan, so its seat count stays the server's.
        setInvitations((current) => ({
          ...current,
          ownerKey: identityKey,
          value: {
            invitations: [
              ...sent,
              ...current.value.invitations.filter(
                (candidate) => !sent.some((each) => each.id === candidate.id),
              ),
            ],
            nextCursor: current.value.nextCursor,
          },
        }));
      }
      if (failed.length > 0 && ownsIdentity()) await loadInvitations();
      return { sent, failed };
    },
    [
      attempt,
      claim,
      client,
      identity.organizationId,
      identityKey,
      loadInvitations,
      owns,
      ownsIdentity,
      planState,
      settle,
    ],
  );

  const replaceInvitation = useCallback(
    (updated: OrganizationInvitation) =>
      setInvitations((current) => ({
        ...current,
        value: {
          ...current.value,
          invitations: current.value.invitations.map((candidate) =>
            candidate.id === updated.id ? updated : candidate,
          ),
        },
      })),
    [],
  );

  const retryInvitation = useCallback(
    async (invitation: OrganizationInvitation) => {
      const operation = claim("admin-invitations", "mutation");
      try {
        const delivery = await retryOrganizationUserSetupDelivery(
          client,
          identity.organizationId,
          invitation.id,
          { operationId: crypto.randomUUID() },
        );
        const updated = { ...invitation, delivery };
        if (owns(operation)) replaceInvitation(updated);
        return updated;
      } catch (error) {
        if (isOrganizationConflict(error) && ownsIdentity()) await loadInvitations();
        throw failure(error, "This invitation changed. We refreshed the list.");
      }
    },
    [
      claim,
      client,
      identity.organizationId,
      loadInvitations,
      owns,
      ownsIdentity,
      replaceInvitation,
    ],
  );

  const revokeInvitation = useCallback(
    async (invitation: OrganizationInvitation) => {
      const operation = claim("admin-invitations", "mutation");
      try {
        const updated = await client.revokeOrganizationInvitation(
          identity.organizationId,
          invitation.id,
          { expectedRevision: invitation.revision, operationId: crypto.randomUUID() },
        );
        if (owns(operation)) replaceInvitation(updated);
      } catch (error) {
        if (isOrganizationConflict(error) && ownsIdentity()) await loadInvitations();
        throw failure(error, "This invitation changed. We refreshed the list.");
      }
    },
    [
      claim,
      client,
      identity.organizationId,
      loadInvitations,
      owns,
      ownsIdentity,
      replaceInvitation,
    ],
  );

  const loadMoreInvitations = useCallback(async () => {
    const cursor = invitations.ownerKey === identityKey ? invitations.value.nextCursor : null;
    if (cursor) await loadInvitations(cursor, true);
  }, [identityKey, invitations, loadInvitations]);

  const workspaceName = useCallback(
    (workspaceId: string): string | null | undefined => {
      const pages = overview.ownerKey === identityKey ? overview.value : null;
      const listed = pages?.workspaces.find((workspace) => workspace.id === workspaceId);
      if (listed) return listed.name;
      const opened = details.ownerKey === identityKey ? details.value[workspaceId]?.value : null;
      if (opened) return opened.name;
      const known = knownNames.ownerKey === identityKey ? knownNames.value : {};
      if (workspaceId in known) return known[workspaceId];
      // Every page read and none has it: it's gone.
      return pages && !pages.nextCursor ? null : undefined;
    },
    [details, identityKey, knownNames, overview],
  );

  const resolveWorkspaceNames = useCallback(
    async (workspaceIds: readonly string[]) => {
      const unknown = [...new Set(workspaceIds)].filter((id) => workspaceName(id) === undefined);
      if (unknown.length === 0) return;
      const found: (readonly [string, string | null] | null)[] = [];
      // A few at a time: one read per workspace.
      for (let start = 0; start < unknown.length; start += 8) {
        found.push(
          ...(await Promise.all(
            unknown.slice(start, start + 8).map(async (id) => {
              try {
                const workspace = await readWorkspace(id, { memberLimit: 0 });
                return [id, workspace?.name ?? null] as const;
              } catch {
                // Unknown stays unknown; the next look tries again.
                return null;
              }
            }),
          )),
        );
        if (!ownsIdentity()) return;
      }
      if (!ownsIdentity()) return;
      const named = found.filter((entry) => entry !== null);
      if (named.length === 0) return;
      setKnownNames((current) => ({
        ownerKey: identityKey,
        value: {
          ...(current.ownerKey === identityKey ? current.value : {}),
          ...Object.fromEntries(named),
        },
      }));
    },
    [identityKey, ownsIdentity, readWorkspace, workspaceName],
  );

  const value = useMemo<OrganizationDirectory>(() => {
    const visible = <Value,>(state: Owned<Value>, empty: Value): Loaded<Value> =>
      state.ownerKey === identityKey
        ? { value: state.value, loading: state.loading, error: state.error }
        : { value: empty, loading: true, error: null };
    const visibleMembers = visible(members, []);
    const visibleOverview = visible(overview, null);
    return {
      plan: planState.ownerKey === identityKey ? planState.plan : null,
      plans: planState.ownerKey === identityKey ? planState.plans : [],
      identity,
      youLabel,
      actorRole,
      canAdminister,
      singleUser,
      managedSession,
      overview: visibleOverview,
      members: visibleMembers,
      memberNames: visible(memberNames, NO_MEMBER_NAMES),
      invitations: visible(invitations, EMPTY_INVITATIONS),
      accessibleWorkspaceIds,
      you: visibleMembers.value.find((member) => member.subjectId === identity.subjectId) ?? null,
      reload,
      loadMoreInvitations,
      workspacesComplete: visibleOverview.value !== null && !visibleOverview.value.nextCursor,
      loadingMoreWorkspaces,
      loadMoreWorkspaces,
      readWorkspacePage,
      readWorkspace,
      workspaceDetail: (workspaceId) =>
        details.ownerKey === identityKey ? (details.value[workspaceId] ?? null) : null,
      loadWorkspaceDetail,
      loadMoreWorkspaceMembers,
      workspaceName,
      resolveWorkspaceNames,
      accessRevision,
      renameOrganization,
      createWorkspace,
      renameWorkspace,
      deleteWorkspace,
      slackAgentNames,
      setWorkspaceRole,
      removeWorkspaceAccess,
      changeOrganizationRole,
      transitionMember,
      readProductUsers,
      transitionProductUser,
      invite,
      retryInvitation,
      revokeInvitation,
    };
  }, [
    accessRevision,
    accessibleWorkspaceIds,
    actorRole,
    details,
    loadMoreWorkspaceMembers,
    loadMoreWorkspaces,
    loadWorkspaceDetail,
    loadingMoreWorkspaces,
    readWorkspace,
    readWorkspacePage,
    resolveWorkspaceNames,
    workspaceName,
    canAdminister,
    changeOrganizationRole,
    createWorkspace,
    deleteWorkspace,
    identity,
    identityKey,
    invitations,
    invite,
    loadMoreInvitations,
    managedSession,
    members,
    memberNames,
    overview,
    planState,
    reload,
    removeWorkspaceAccess,
    renameOrganization,
    renameWorkspace,
    retryInvitation,
    revokeInvitation,
    setWorkspaceRole,
    singleUser,
    slackAgentNames,
    transitionMember,
    readProductUsers,
    transitionProductUser,
    youLabel,
  ]);

  return <DirectoryContext.Provider value={value}>{children}</DirectoryContext.Provider>;
}

function you(
  members: Owned<OrganizationMember[]>,
  identity: OrganizationAdminIdentity,
): OrganizationMember | null {
  return members.value.find((member) => member.subjectId === identity.subjectId) ?? null;
}
