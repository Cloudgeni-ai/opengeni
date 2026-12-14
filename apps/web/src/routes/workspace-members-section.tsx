// Settings > Access: who can use this workspace, with one role each. The same
// AccessList rows and verbs as every other place access is edited.
import { t } from "@opengeni/react/app/lib/console-text";
import { grantManagesWorkspaceMembers } from "@opengeni/contracts";
import { Link } from "@tanstack/react-router";
import { UserPlusIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { SettingsHeaderActions } from "@/components/settings/settings-header-actions";
import { AccessList, roleMenuActions, type AccessMember } from "@opengeni/react/ui/access-list";
import { Avatar, AvatarFallback } from "@opengeni/react/ui/avatar";
import { Button } from "@opengeni/react/ui/button";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { TechnicalDetails } from "@opengeni/react/ui/error-message";
import { CheckboxField, Field, FieldStack } from "@opengeni/react/ui/field";
import { Toolbar, ToolbarSearch } from "@opengeni/react/ui/toolbar";
import { FormDialog, FormPage } from "@opengeni/react/ui/form-dialog";
import { ListRow, RowList } from "@opengeni/react/ui/list-row";
import { Notice } from "@opengeni/react/ui/notice";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import {
  RoleSelect,
  roleLabel,
  type RoleOption,
  type RoleValue,
} from "@opengeni/react/ui/role-select";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  apiErrorTechnicalFacts,
  isPermissionDenied,
  userErrorText,
  userErrorTextWithoutReference,
} from "@opengeni/react/ui/api-error";
import { permissionLabel } from "@/lib/api-key-presets";
import { orgLabel } from "@opengeni/react/app/lib/org";
import {
  workspaceAccessLevels,
  workspaceMemberPermissionGroups,
  type WorkspaceAccessLevel,
} from "@opengeni/react/app/lib/permissions";
import type {
  SlackUserLinkAccessRequest,
  WorkspaceMember,
  WorkspaceMemberCandidate,
} from "@opengeni/react/app/types";
import { FLUSH_FORM_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";

/* ----------------------------------------------------------------------------
   Roles and rows, shared with the organization-managed Access page.
   -------------------------------------------------------------------------- */

/** Workspace roles, least to most access. Owner comes from the organization. */
export type WorkspaceRoleId = WorkspaceAccessLevel | "owner";

const ADMIN_ESCALATION =
  "They'll be able to change this workspace's settings, connected tools and who has access.";

export const WORKSPACE_ROLE_OPTIONS: RoleOption<WorkspaceRoleId>[] = [
  ...workspaceAccessLevels.map((level) => ({
    id: level.role,
    label: level.label,
    description: level.description,
    escalation: level.role === "admin" ? ADMIN_ESCALATION : undefined,
  })),
  {
    id: "owner",
    label: "Owner",
    description: "Full control of this workspace, including deleting it.",
    disabledReason: "Owners come from the organization. They can't be picked here.",
  },
];

/** The roles someone can be given here: every role but Owner. */
export const ASSIGNABLE_WORKSPACE_ROLES = WORKSPACE_ROLE_OPTIONS.filter(
  (role) => role.id !== "owner",
);

export function initialsOf(name: string): string {
  const words = name
    .replace(/@.*$/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  const letters =
    words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

/** "a viewer", "a workspace admin": roles read as nouns inside sentences. */
export function asRole(label: string): string {
  const lower = label.toLowerCase();
  return `${/^[aeiou]/.test(lower) ? "an" : "a"} ${lower}`;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((value) => right.has(value));
}

/**
 * The role a grant shows. A named role whose permissions were changed by hand
 * is a custom grant that can go back to that role.
 */
export function workspaceRoleOf(member: Pick<WorkspaceMember, "role" | "permissions">): {
  role: RoleValue<WorkspaceRoleId>;
  resetRole?: WorkspaceRoleId;
} {
  if (member.role === "owner") return { role: "owner" };
  const level = workspaceAccessLevels.find((candidate) => candidate.role === member.role);
  if (level && sameSet(level.permissions, member.permissions)) return { role: level.role };
  return { role: "custom", resetRole: level?.role };
}

/** API keys are listed on the API keys page, not here. */
function isApiKeySubject(subjectId: string): boolean {
  return subjectId.startsWith("api_key:");
}

export function memberDisplayName(member: Pick<WorkspaceMember, "subjectId" | "subjectLabel">) {
  return member.subjectLabel?.trim() || member.subjectId.replace(/^(user|service):/, "");
}

export function toAccessMember(
  member: WorkspaceMember,
  selfSubjectId: string | undefined,
  options: {
    /**
     * The viewer changes their own role like anyone else's: an organization
     * owner or admin (`canChangeOwnWorkspaceAccess`).
     */
    changesOwnAccess?: boolean;
    /** The only member who manages people, whose role must keep doing so. */
    lastManagerSubjectId?: string | null;
  } = {},
): AccessMember<WorkspaceRoleId> {
  const name = memberDisplayName(member);
  const { role, resetRole } = workspaceRoleOf(member);
  const isOwner = role === "owner";
  const isYou = member.subjectId === selfSubjectId;
  return {
    id: member.subjectId,
    name,
    initials: initialsOf(name),
    kind: member.subjectId.startsWith("service:") ? "service" : "person",
    isYou,
    managesOwnAccess: isYou && options.changesOwnAccess ? true : undefined,
    isOwner,
    role,
    resetRole,
    roleLockedReason: isOwner
      ? "Owners always have full access."
      : member.subjectId === options.lastManagerSubjectId
        ? "This workspace needs at least one admin."
        : undefined,
    // Leaving would end your own access to this page; another admin removes you.
    removeLockedReason: isYou ? "You can't remove yourself here." : undefined,
  };
}

/**
 * The one member who manages people, when there is exactly one. The server
 * refuses to take that away (API keys count too), so their role stays put.
 */
export function lastWorkspaceManager(members: readonly WorkspaceMember[]): string | null {
  const managers = members.filter((member) => grantManagesWorkspaceMembers(member.permissions));
  return managers.length === 1 ? managers[0]!.subjectId : null;
}

/* ----------------------------------------------------------------------------
   Pages that open in place of the list.
   -------------------------------------------------------------------------- */

/**
 * The access list inside an open section, flush like a resource RowList:
 * avatars line up with the section title, the rows keep their 12px padding
 * for the hover, and the hairlines stay inside the content edge.
 */
export const FLUSH_ACCESS_LIST = [
  "-mx-3",
  "[&_ul]:divide-transparent [&_ul>li]:relative",
  "[&_ul>li+li]:before:pointer-events-none [&_ul>li+li]:before:absolute [&_ul>li+li]:before:inset-x-3 [&_ul>li+li]:before:top-0 [&_ul>li+li]:before:h-px [&_ul>li+li]:before:bg-border [&_ul>li+li]:before:content-['']",
  "[&_ul+p]:border-t-0 [&_ul+p]:pt-1 [&_ul~div]:border-t-transparent",
].join(" ");

/** Moves focus to the page title (or its first control) when a page opens in place. */
function OpenedPage({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    const target =
      root?.querySelector<HTMLElement>("h1[tabindex]") ??
      root?.querySelector<HTMLElement>("input, a[href], button");
    target?.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={ref} className="min-w-0">
      {children}
    </div>
  );
}

export interface AddCandidate {
  id: string;
  name: string;
  /** One quiet line: email and organization role. */
  description: string;
  searchText: string;
}

/**
 * Candidate lists the server refused, per client identity. A refusal is stable
 * for that access generation, so remounting the Add people page (a route or
 * app remount) shows the same notice without asking again. A new client (any
 * access revalidation) starts clean, and an explicit retry clears the entry.
 */
const refusedCandidateLists = new WeakMap<object, Map<string, Error>>();

export function refusedMemberCandidates(client: object, workspaceId: string): Error | null {
  return refusedCandidateLists.get(client)?.get(workspaceId) ?? null;
}

export function rememberMemberCandidatesOutcome(
  client: object,
  workspaceId: string,
  error: Error | null,
): void {
  let refused = refusedCandidateLists.get(client);
  if (error && isPermissionDenied(error)) {
    if (!refused) refusedCandidateLists.set(client, (refused = new Map()));
    refused.set(workspaceId, error);
  } else {
    refused?.delete(workspaceId);
  }
}

/** Show a search field once the list is long enough to need one. */
const SEARCH_THRESHOLD = 6;

function RoleField({
  value,
  onChange,
  roles,
}: {
  value: WorkspaceAccessLevel;
  onChange: (value: WorkspaceAccessLevel) => void;
  roles: readonly RoleOption<WorkspaceAccessLevel>[];
}) {
  const labelId = useId();
  const role = roles.find((each) => each.id === value);
  return (
    <div className="flex min-w-0 flex-col">
      <span id={labelId} className="mb-2 text-sm font-medium text-fg">
        Role
      </span>
      <RoleSelect
        size="md"
        align="start"
        aria-labelledby={labelId}
        roles={roles}
        value={value}
        onValueChange={(next) => {
          if (next) onChange(next);
        }}
        className="w-full max-w-80"
      />
      <p className="mt-1.5 text-xs leading-4.5 text-fg-muted">{role?.description}</p>
    </div>
  );
}

/** Add people who are already in the organization, with one role. A page, not a dialog. */
export function AddPeoplePage({
  workspaceName,
  organizationName,
  candidates,
  loadError,
  onRetry,
  roles,
  inviteLink,
  onSubmit,
  onClose,
}: {
  workspaceName: string;
  organizationName: string;
  /** Null while loading. */
  candidates: AddCandidate[] | null;
  loadError?: Error | null;
  onRetry?: () => void;
  roles: readonly RoleOption<WorkspaceAccessLevel>[];
  /** "Invite people" in the organization, when the viewer can reach it. */
  inviteLink?: ReactNode;
  /** Adds everyone picked. Throw a user-facing error to keep the page open. */
  onSubmit: (ids: string[], role: WorkspaceAccessLevel) => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [role, setRole] = useState<WorkspaceAccessLevel>("member");
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string>();
  const count = selected.length;
  const query = search.trim().toLowerCase();
  const visible = (candidates ?? []).filter(
    (candidate) => !query || candidate.searchText.includes(query),
  );

  let body: ReactNode;
  if (loadError && isPermissionDenied(loadError)) {
    body = (
      <Notice title={`You can't add people from ${organizationName} here.`}>
        Ask a workspace or organization admin to add them.
      </Notice>
    );
  } else if (loadError) {
    body = (
      <Notice
        tone="failed"
        title={`Couldn't load people from ${organizationName}`}
        action={
          onRetry ? (
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          ) : undefined
        }
      >
        <FailureText error={loadError} />
      </Notice>
    );
  } else if (candidates === null) {
    body = (
      <div role="status" aria-label="Loading people" className="flex flex-col gap-4">
        {[0, 1, 2].map((key) => (
          <div key={key} className="flex items-center gap-3">
            <Skeleton className="size-4 rounded-[4px] bg-surface-3" />
            <div className="flex flex-1 flex-col gap-1.5">
              <Skeleton className="h-3.5 w-36 rounded-full bg-surface-3" />
              <Skeleton className="h-3 w-52 rounded-full bg-surface-3" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (candidates.length === 0) {
    body = (
      <p className="text-sm text-fg-muted">
        Everyone in {organizationName} already has access to {workspaceName}.
      </p>
    );
  } else {
    body = (
      <FieldStack>
        <Field label="People" group error={error}>
          <div className="flex min-w-0 flex-col gap-3">
            {candidates.length > SEARCH_THRESHOLD ? (
              <Toolbar>
                <ToolbarSearch
                  aria-label="Search people"
                  placeholder="Search by name or email"
                  value={search}
                  onValueChange={setSearch}
                />
              </Toolbar>
            ) : null}
            {visible.length === 0 ? (
              <p className="text-sm text-fg-muted">No one matches “{search.trim()}”.</p>
            ) : (
              visible.map((candidate) => (
                <CheckboxField
                  key={candidate.id}
                  label={candidate.name}
                  description={candidate.description}
                  checked={selected.includes(candidate.id)}
                  onCheckedChange={(checked) => {
                    setError(undefined);
                    setSelected((current) =>
                      checked
                        ? [...current, candidate.id]
                        : current.filter((each) => each !== candidate.id),
                    );
                  }}
                />
              ))
            )}
          </div>
        </Field>
        <RoleField value={role} onChange={setRole} roles={roles} />
      </FieldStack>
    );
  }

  return (
    <OpenedPage>
      <FormPage
        back={{ label: "Access", onClick: onClose }}
        className={FLUSH_FORM_PAGE_CLASS}
        title={`Add people to ${workspaceName}`}
        description={`Choose people who are already in ${organizationName}.`}
        submitLabel={
          count <= 1 ? (count === 1 ? "Add 1 person" : "Add to workspace") : `Add ${count} people`
        }
        pendingLabel="Adding…"
        submitDisabled={!candidates || candidates.length === 0 || Boolean(loadError)}
        footerStart={
          inviteLink ? (
            <>
              New to {organizationName}? {inviteLink}
            </>
          ) : undefined
        }
        onCancel={onClose}
        onSubmit={async () => {
          if (count === 0) {
            setError("Choose at least one person.");
            return false;
          }
          await onSubmit(selected, role);
          return true;
        }}
        onSubmitted={onClose}
      >
        {body}
      </FormPage>
    </OpenedPage>
  );
}

/** Hand-picked permissions for one person, behind "Custom permissions…". */
function CustomPermissionsPage({
  member,
  workspaceName,
  onSave,
  onClose,
}: {
  member: WorkspaceMember;
  workspaceName: string;
  onSave: (permissions: Set<string>) => Promise<void>;
  onClose: () => void;
}) {
  const [permissions, setPermissions] = useState(() => new Set(member.permissions));
  return (
    <OpenedPage>
      <FormPage
        back={{ label: "Access", onClick: onClose }}
        className={FLUSH_FORM_PAGE_CLASS}
        title={`Custom permissions for ${memberDisplayName(member)}`}
        description={`Choose exactly what they can do in ${workspaceName}. Picking a role later replaces these.`}
        submitLabel="Save permissions"
        pendingLabel="Saving…"
        onCancel={onClose}
        onSubmit={async () => {
          await onSave(permissions);
          return true;
        }}
        onSubmitted={onClose}
      >
        <div className="flex min-w-0 flex-col gap-6">
          {workspaceMemberPermissionGroups().map((group) => (
            <Field key={group.label} label={group.label} group>
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                {group.permissions
                  // Old names the API still accepts: shown only when already granted.
                  .filter(
                    (permission) =>
                      !permission.startsWith("environments:") ||
                      member.permissions.includes(permission),
                  )
                  .map((permission) => (
                    <CheckboxField
                      key={permission}
                      label={permissionLabel(permission)}
                      description={
                        <code translate="no" className="font-mono text-2xs text-fg-subtle">
                          {permission}
                        </code>
                      }
                      // Seeing the workspace is part of every grant.
                      disabled={permission === "workspace:read"}
                      checked={permission === "workspace:read" || permissions.has(permission)}
                      onCheckedChange={(checked) =>
                        setPermissions((current) => {
                          const next = new Set(current);
                          if (checked) next.add(permission);
                          else next.delete(permission);
                          return next;
                        })
                      }
                    />
                  ))}
              </div>
            </Field>
          ))}
        </div>
      </FormPage>
    </OpenedPage>
  );
}

/* ----------------------------------------------------------------------------
   Requests from Slack.
   -------------------------------------------------------------------------- */

function requestName(request: SlackUserLinkAccessRequest): string {
  return request.subjectLabel?.trim() || "Signed-in Opengeni user";
}

function ReviewRequestDialog({
  request,
  workspaceName,
  onApprove,
  onDecline,
  onOpenChange,
}: {
  request: SlackUserLinkAccessRequest | null;
  workspaceName: string;
  onApprove: (request: SlackUserLinkAccessRequest, role: WorkspaceAccessLevel) => Promise<void>;
  onDecline: (request: SlackUserLinkAccessRequest) => Promise<void>;
  onOpenChange: (open: boolean) => void;
}) {
  const [role, setRole] = useState<WorkspaceAccessLevel>("member");
  const [declining, setDeclining] = useState(false);
  const roleLabelId = useId();
  return (
    <FormDialog
      open={request !== null}
      onOpenChange={(next) => {
        if (next) setRole("member");
        onOpenChange(next);
      }}
      size="sm"
      title={request ? `Give ${requestName(request)} access?` : "Access request"}
      description={
        request
          ? `Asked from Slack to use ${workspaceName}. Giving access also links their Slack account.`
          : undefined
      }
      submitLabel="Give access"
      pendingLabel="Adding…"
      footerStart={
        <Button
          type="button"
          variant="ghost"
          disabled={declining}
          onClick={async () => {
            if (!request) return;
            setDeclining(true);
            try {
              await onDecline(request);
              onOpenChange(false);
            } finally {
              setDeclining(false);
            }
          }}
          className="-ml-3 pointer-coarse:h-11"
        >
          Decline
        </Button>
      }
      onSubmit={async () => {
        if (!request) return false;
        await onApprove(request, role);
        return true;
      }}
    >
      {request ? (
        <div className="min-w-0">
          <p id={roleLabelId} className="mb-2 text-sm font-medium text-fg">
            Role
          </p>
          <RoleSelect
            variant="list"
            aria-labelledby={roleLabelId}
            roles={ASSIGNABLE_WORKSPACE_ROLES as RoleOption<WorkspaceAccessLevel>[]}
            value={role}
            subjectName={requestName(request)}
            onValueChange={(next) => {
              if (next) setRole(next);
            }}
          />
        </div>
      ) : null}
    </FormDialog>
  );
}

/* ----------------------------------------------------------------------------
   The page.
   -------------------------------------------------------------------------- */

/** A page that opens in place of the list. */
export type AccessView = { kind: "add" } | { kind: "custom"; subjectId: string } | null;

export function MembersSection(props: {
  workspaceId: string;
  canManage: boolean;
  /** The viewer changes their own role too (`canChangeOwnWorkspaceAccess`). */
  changesOwnAccess?: boolean;
  /**
   * The page open in place of the list, when the URL owns it. Without these
   * the section keeps it in its own state.
   */
  view?: AccessView;
  onViewChange?: (view: AccessView) => void;
}) {
  return <MembersSectionContent key={props.workspaceId} {...props} />;
}

function MembersSectionContent({
  workspaceId,
  canManage,
  changesOwnAccess = false,
  view: controlledView,
  onViewChange,
}: {
  workspaceId: string;
  canManage: boolean;
  changesOwnAccess?: boolean;
  view?: AccessView;
  onViewChange?: (view: AccessView) => void;
}) {
  const context = useAppContext();
  const client = context.client;
  const selfSubjectId = context.accessContext?.subjectId;
  const activeWorkspace = context.workspaces?.find((workspace) => workspace.id === workspaceId);
  const workspaceName = activeWorkspace?.name ?? "this workspace";
  const organizationName = activeWorkspace
    ? orgLabel(t, activeWorkspace.accountId, context.accessContext.accountGrants ?? [])
    : "your organization";
  // A local install has one person: nobody else to add, and no People page.
  const singleUser = context.clientConfig?.productAccessMode === "local";
  const canAddPeople = canManage && !singleUser;

  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [membersError, setMembersError] = useState<Error | null>(null);
  const [slackAccessRequests, setSlackAccessRequests] = useState<SlackUserLinkAccessRequest[]>([]);
  const [slackAccessRequestsError, setSlackAccessRequestsError] = useState<Error | null>(null);
  const [memberCandidates, setMemberCandidates] = useState<WorkspaceMemberCandidate[] | null>(null);
  const [memberCandidatesError, setMemberCandidatesError] = useState<Error | null>(null);
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const [removeTarget, setRemoveTarget] = useState<WorkspaceMember | null>(null);
  const [reviewing, setReviewing] = useState<SlackUserLinkAccessRequest | null>(null);
  const ownAccessRefreshRef = useRef<Promise<void>>(Promise.resolve());
  const [localView, setLocalView] = useState<AccessView>(null);
  const view = controlledView !== undefined ? controlledView : localView;
  const setView = (next: AccessView) => {
    if (onViewChange) onViewChange(next);
    else setLocalView(next);
  };

  const refreshGenerationRef = useRef(0);
  const candidateRefreshGenerationRef = useRef(0);
  const currentRefreshScopeRef = useRef<{
    canManage: boolean;
    client: typeof client;
    workspaceId: string;
  }>({ canManage, client, workspaceId });
  currentRefreshScopeRef.current = { canManage, client, workspaceId };

  const refresh = useCallback(async () => {
    const currentScope = currentRefreshScopeRef.current;
    if (
      !currentScope ||
      currentScope.workspaceId !== workspaceId ||
      currentScope.canManage !== canManage ||
      currentScope.client !== client
    ) {
      return;
    }
    const generation = ++refreshGenerationRef.current;
    const isCurrentRefresh = () => {
      const nextScope = currentRefreshScopeRef.current;
      return (
        refreshGenerationRef.current === generation &&
        nextScope?.workspaceId === workspaceId &&
        nextScope.canManage === canManage &&
        nextScope.client === client
      );
    };
    setMembersError(null);
    setSlackAccessRequestsError(null);
    const [memberResult, slackResult] = await Promise.allSettled([
      client.listWorkspaceMembers(workspaceId),
      canManage ? client.listSlackUserLinkAccessRequests(workspaceId) : Promise.resolve([]),
    ]);
    if (!isCurrentRefresh()) return;
    if (memberResult.status === "fulfilled") {
      // The whole roster: API keys aren't listed here (they have their own
      // page) but still count as members who manage people.
      setMembers(memberResult.value);
    } else {
      setMembersError(
        memberResult.reason instanceof Error
          ? memberResult.reason
          : new Error(String(memberResult.reason)),
      );
    }
    setMembersLoaded(true);
    if (slackResult.status === "fulfilled") {
      setSlackAccessRequests(slackResult.value);
    } else if (isPermissionDenied(slackResult.reason)) {
      // Optional: a refusal just leaves the section out, with nothing stale
      // still offered for review.
      setSlackAccessRequests([]);
      setReviewing(null);
    } else {
      // Anything else says so, with a retry.
      setSlackAccessRequestsError(
        slackResult.reason instanceof Error
          ? slackResult.reason
          : new Error(String(slackResult.reason)),
      );
    }
  }, [canManage, client, workspaceId]);

  useEffect(() => {
    refreshGenerationRef.current += 1;
    setMembers([]);
    setMembersLoaded(false);
    setMembersError(null);
    setSlackAccessRequests([]);
    setSlackAccessRequestsError(null);
    void refresh();
    return () => {
      refreshGenerationRef.current += 1;
    };
  }, [refresh]);

  const loadMemberCandidates = useCallback(
    async (options?: { retry?: boolean }) => {
      const generation = ++candidateRefreshGenerationRef.current;
      const refused = options?.retry ? null : refusedMemberCandidates(client, workspaceId);
      if (refused) {
        setMemberCandidates([]);
        setMemberCandidatesError(refused);
        return;
      }
      setMemberCandidates(null);
      setMemberCandidatesError(null);
      try {
        const candidates = await client.listWorkspaceMemberCandidates(workspaceId);
        rememberMemberCandidatesOutcome(client, workspaceId, null);
        if (candidateRefreshGenerationRef.current !== generation) return;
        setMemberCandidates(candidates);
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error(String(caught));
        rememberMemberCandidatesOutcome(client, workspaceId, error);
        if (candidateRefreshGenerationRef.current !== generation) return;
        setMemberCandidates([]);
        setMemberCandidatesError(error);
      }
    },
    [client, workspaceId],
  );

  useEffect(
    () => () => {
      candidateRefreshGenerationRef.current += 1;
    },
    [],
  );

  const adding = view?.kind === "add" && canAddPeople;
  // A single-user install has nobody to add: an old ?view=add link lands on the list.
  const addUnavailable = view?.kind === "add" && singleUser;
  useEffect(() => {
    if (addUnavailable) setView(null);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- only when the link asks for it
  }, [addUnavailable]);
  useEffect(() => {
    if (adding) void loadMemberCandidates();
  }, [adding, loadMemberCandidates]);

  const memberLabel = memberDisplayName;

  async function addMembers(ids: string[], role: WorkspaceAccessLevel) {
    const level = workspaceAccessLevels.find((candidate) => candidate.role === role);
    if (!level) return;
    const picked = (memberCandidates ?? []).filter((candidate) =>
      ids.includes(candidate.organizationMembershipId),
    );
    const added: string[] = [];
    try {
      for (const candidate of picked) {
        await client.addWorkspaceMember(workspaceId, {
          organizationMembershipId: candidate.organizationMembershipId,
          role: level.role,
          permissions: [...level.permissions],
        });
        added.push(candidate.name?.trim() || candidate.email || "Organization member");
      }
    } catch (caught) {
      if (added.length > 0) void refresh();
      const reason = userErrorText(
        caught,
        "They must still be an active member of the organization.",
      );
      throw new Error(
        added.length > 0
          ? `Added ${added.join(", ")}, but couldn't add the rest. ${reason}`
          : `Couldn't add them. ${reason}`,
        { cause: caught },
      );
    }
    await refresh();
    toast.success(added.length === 1 ? `Added ${added[0]}` : `Added ${added.length} people`, {
      description: `As ${asRole(level.label)} in ${workspaceName}.`,
    });
  }

  // Your own rights changed: the rest of the app reads them from the access
  // context. Refreshes run one after another, so the last one (started after
  // the last change) is the one that lands. A failure warns softly, as after
  // creating a workspace.
  function refreshOwnAccess() {
    ownAccessRefreshRef.current = ownAccessRefreshRef.current
      .then(() => context.refreshPrincipalAccess())
      .then(
        () => undefined,
        () => {
          toast.warning("Permissions may be out of date", {
            description: "Reload if something looks off.",
          });
        },
      );
  }

  async function changeMemberRole(member: WorkspaceMember, role: WorkspaceAccessLevel) {
    const level = workspaceAccessLevels.find((candidate) => candidate.role === role);
    if (!level) return;
    const isYou = member.subjectId === selfSubjectId;
    setSavingIds((ids) => [...ids, member.subjectId]);
    try {
      const updated = await client.updateWorkspaceMember(workspaceId, member.subjectId, {
        role,
        permissions: [...level.permissions],
      });
      setMembers((current) =>
        current.map((candidate) =>
          candidate.subjectId === updated.subjectId ? updated : candidate,
        ),
      );
      if (isYou) refreshOwnAccess();
      toast.success(
        isYou
          ? `You're now ${asRole(level.label)}`
          : `${memberLabel(member)} is now ${asRole(level.label)}`,
      );
    } catch (caught) {
      toast.error(
        isYou ? "Couldn't change your role" : `Couldn't change ${memberLabel(member)}'s role`,
        {
          description: userErrorText(caught),
        },
      );
    } finally {
      setSavingIds((ids) => ids.filter((id) => id !== member.subjectId));
    }
  }

  async function saveCustomPermissions(member: WorkspaceMember, selected: Set<string>) {
    const permissions = new Set(selected);
    permissions.add("workspace:read");
    try {
      const updated = await client.updateWorkspaceMember(workspaceId, member.subjectId, {
        role: "custom",
        permissions: [...permissions],
      });
      setMembers((current) =>
        current.map((candidate) =>
          candidate.subjectId === updated.subjectId ? updated : candidate,
        ),
      );
      const isYou = member.subjectId === selfSubjectId;
      if (isYou) refreshOwnAccess();
      toast.success(
        isYou
          ? "Saved your custom permissions"
          : `Saved custom permissions for ${memberLabel(member)}`,
      );
    } catch (caught) {
      throw new Error(`Couldn't save the permissions. ${userErrorText(caught)}`, {
        cause: caught,
      });
    }
  }

  async function removeMember() {
    if (!removeTarget) return false;
    try {
      await client.removeWorkspaceMember(workspaceId, removeTarget.subjectId);
    } catch (caught) {
      throw new Error(`Couldn't remove ${memberLabel(removeTarget)}. ${userErrorText(caught)}`, {
        cause: caught,
      });
    }
    const removed = removeTarget;
    setMembers((current) => current.filter((member) => member.subjectId !== removed.subjectId));
    toast.success(`Removed ${memberLabel(removed)} from ${workspaceName}`);
    setRemoveTarget(null);
    return true;
  }

  async function approveSlackAccess(
    request: SlackUserLinkAccessRequest,
    role: WorkspaceAccessLevel,
  ) {
    const level = workspaceAccessLevels.find((candidate) => candidate.role === role);
    if (!level) return;
    try {
      await client.approveSlackUserLinkAccessRequest(workspaceId, request.id, {
        expectedVersion: request.version,
        idempotencyKey: crypto.randomUUID(),
        role: level.role,
        permissions: [...level.permissions],
      });
    } catch (caught) {
      throw new Error(`Couldn't give access. ${userErrorText(caught)}`, { cause: caught });
    }
    await refresh();
    toast.success(`${requestName(request)} can now use ${workspaceName}`, {
      description: "Their Slack account is linked.",
    });
  }

  async function denySlackAccess(request: SlackUserLinkAccessRequest) {
    try {
      await client.denySlackUserLinkAccessRequest(workspaceId, request.id, {
        expectedVersion: request.version,
        idempotencyKey: crypto.randomUUID(),
      });
      setSlackAccessRequests((current) => current.filter((entry) => entry.id !== request.id));
      toast.success(`Declined ${requestName(request)}'s request`);
    } catch (caught) {
      toast.error("Couldn't decline the request", {
        description: userErrorText(caught),
      });
      throw caught;
    }
  }

  const organizationPeopleLink = (children: ReactNode) => (
    <Link
      to="/workspaces/$workspaceId/organization"
      params={{ workspaceId }}
      search={{ section: "people" }}
      className="rounded-sm font-medium og-link"
    >
      {children}
    </Link>
  );

  /* Pages in place of the list. */
  if (adding) {
    return (
      <AddPeoplePage
        workspaceName={workspaceName}
        organizationName={organizationName}
        candidates={
          memberCandidates?.map((candidate) => {
            const name = candidate.name?.trim() || candidate.email || "Organization member";
            const orgRole =
              candidate.organizationRole === "owner"
                ? "Organization owner"
                : candidate.organizationRole === "admin"
                  ? "Organization admin"
                  : null;
            return {
              id: candidate.organizationMembershipId,
              name,
              description: [candidate.email !== name ? candidate.email : null, orgRole]
                .filter(Boolean)
                .join(" · "),
              searchText: [candidate.name, candidate.email].filter(Boolean).join(" ").toLowerCase(),
            };
          }) ?? null
        }
        loadError={memberCandidatesError}
        onRetry={() => void loadMemberCandidates({ retry: true })}
        roles={ASSIGNABLE_WORKSPACE_ROLES as RoleOption<WorkspaceAccessLevel>[]}
        inviteLink={organizationPeopleLink("Invite people")}
        onSubmit={addMembers}
        onClose={() => setView(null)}
      />
    );
  }
  const lastManagerSubjectId = lastWorkspaceManager(members);
  const rowOf = (member: WorkspaceMember) =>
    toAccessMember(member, selfSubjectId, {
      changesOwnAccess: canManage && changesOwnAccess,
      lastManagerSubjectId,
    });
  // The editor follows the row's own rule (a bookmarked link included); a
  // locked role shows the list instead.
  const customMember =
    view?.kind === "custom" && canManage
      ? members.find(
          (member) =>
            member.subjectId === view.subjectId && roleMenuActions(rowOf(member)).customize,
        )
      : undefined;
  if (customMember) {
    return (
      <CustomPermissionsPage
        member={customMember}
        workspaceName={workspaceName}
        onSave={(permissions) => saveCustomPermissions(customMember, permissions)}
        onClose={() => setView(null)}
      />
    );
  }

  const accessMembers = members
    // Every person and service with a grant is listed, owners included.
    .filter((member) => !isApiKeySubject(member.subjectId))
    .map(rowOf);
  const bySubject = (entry: AccessMember<WorkspaceRoleId>) =>
    members.find((member) => member.subjectId === entry.id);
  const showRequests = canManage && slackAccessRequests.length > 0;

  return (
    <>
      {canAddPeople ? (
        <SettingsHeaderActions>
          <Button type="button" onClick={() => setView({ kind: "add" })}>
            <UserPlusIcon aria-hidden="true" />
            Add people
          </Button>
        </SettingsHeaderActions>
      ) : null}
      <SectionStack>
        {showRequests ? (
          <Section
            title="Requests"
            description="People who asked from Slack to use this workspace."
          >
            <RowList label="Access requests" variant="resource" flush>
              {slackAccessRequests.map((request) => (
                <ListRow
                  key={request.id}
                  leading={
                    <Avatar aria-hidden="true">
                      <AvatarFallback className="bg-surface-2 text-xs font-semibold text-fg-muted">
                        {initialsOf(requestName(request))}
                      </AvatarFallback>
                    </Avatar>
                  }
                  title={requestName(request)}
                  meta={[
                    "Asked from Slack",
                    <RelativeTime
                      key="expires"
                      date={request.expiresAt}
                      prefix="Expires"
                      inSentence
                    />,
                  ]}
                  control={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="pointer-coarse:h-11"
                      onClick={() => setReviewing(request)}
                    >
                      Review
                    </Button>
                  }
                />
              ))}
            </RowList>
          </Section>
        ) : null}
        {canManage && slackAccessRequestsError ? (
          <Notice
            tone="failed"
            title="Couldn't load access requests from Slack"
            action={
              <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>
                Try again
              </Button>
            }
          >
            <FailureText error={slackAccessRequestsError} />
          </Notice>
        ) : null}
        <Section
          title="People"
          description={
            singleUser ? (
              "This is a single-user install, so only you have access."
            ) : (
              <>
                To invite someone new to {organizationName}, go to{" "}
                {organizationPeopleLink("Organization > Members")}.
              </>
            )
          }
        >
          <AccessList
            label={`People with access to ${workspaceName}`}
            roles={WORKSPACE_ROLE_OPTIONS}
            members={accessMembers}
            loading={!membersLoaded}
            loadingRows={3}
            className={FLUSH_ACCESS_LIST}
            error={
              membersError
                ? {
                    message: `Couldn't load who has access to ${workspaceName}.`,
                    cause: membersError,
                    onRetry: () => void refresh(),
                  }
                : undefined
            }
            readOnlyReason={canManage ? undefined : "Only admins can change who has access."}
            savingIds={savingIds}
            onRoleChange={(entry, role) => {
              const member = bySubject(entry);
              if (!member || !role || role === "owner") return;
              return changeMemberRole(member, role);
            }}
            onResetToRole={(entry) => {
              const member = bySubject(entry);
              if (!member || !entry.resetRole || entry.resetRole === "owner") return;
              return changeMemberRole(member, entry.resetRole);
            }}
            onCustomize={(entry) => setView({ kind: "custom", subjectId: entry.id })}
            onRemove={(entry) => setRemoveTarget(bySubject(entry) ?? null)}
            emptyMessage={
              canAddPeople ? (
                <>
                  Only you have access.{" "}
                  <button
                    type="button"
                    onClick={() => setView({ kind: "add" })}
                    className="rounded-sm font-medium og-link"
                  >
                    Add people from {organizationName}
                  </button>{" "}
                  to share this workspace.
                </>
              ) : (
                "Only you have access."
              )
            }
          />
        </Section>
      </SectionStack>

      <ReviewRequestDialog
        request={reviewing}
        workspaceName={workspaceName}
        onApprove={approveSlackAccess}
        onDecline={denySlackAccess}
        onOpenChange={(open) => (open ? null : setReviewing(null))}
      />

      <DestructiveConfirm
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title={
          removeTarget
            ? `Remove ${memberLabel(removeTarget)} from ${workspaceName}?`
            : "Remove from workspace?"
        }
        consequences={[
          `They lose access to ${workspaceName} right away.`,
          "Private sessions they started here are stopped.",
          "Schedules they own here stop running. Each one says why on the Automations page.",
          `They stay in ${organizationName}. You can add them again later.`,
        ]}
        confirmLabel="Remove from workspace"
        pendingLabel="Removing…"
        onConfirm={removeMember}
      />
    </>
  );
}

/** The role label a member row reads. */
export function workspaceRoleLabel(member: Pick<WorkspaceMember, "role" | "permissions">): string {
  return roleLabel(WORKSPACE_ROLE_OPTIONS, workspaceRoleOf(member).role);
}

/** What to do next, with an API error's status and reference behind Technical details. */
function FailureText({ error }: { error: unknown }) {
  const facts = apiErrorTechnicalFacts(error);
  return (
    <>
      {userErrorTextWithoutReference(error)}
      {facts.length > 0 ? (
        <div className="mt-1">
          <TechnicalDetails facts={facts} />
        </div>
      ) : null}
    </>
  );
}
