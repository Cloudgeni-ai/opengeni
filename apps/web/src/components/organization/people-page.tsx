import {
  CalendarIcon,
  LockIcon,
  MailIcon,
  PauseIcon,
  PlayIcon,
  UserMinusIcon,
  UserRoundIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { ModelsFormPage } from "@opengeni/react/app/components/models/models-ui";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { Avatar, AvatarFallback } from "@opengeni/react/ui/avatar";
import { Button } from "@opengeni/react/ui/button";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import {
  DetailAside,
  DetailAsideItem,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "@opengeni/react/ui/detail-page";
import { DetailSection, DetailSkeleton } from "@opengeni/react/ui/detail-sheet";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { EmailChipsInput, type EmailChip } from "@opengeni/react/ui/email-chips-input";
import { EmptyState, EmptyStateLink } from "@opengeni/react/ui/empty-state";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { CheckboxField, Field, FieldStack } from "@opengeni/react/ui/field";
import { InlineHelp } from "@opengeni/react/ui/inline-help";
import { ListRow, ListRowSkeleton, RowList, type RowListColumn } from "@opengeni/react/ui/list-row";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { Notice } from "@opengeni/react/ui/notice";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { RoleSelect } from "@opengeni/react/ui/role-select";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Toolbar, ToolbarGroup, ToolbarSearch, ToolbarSummary } from "@opengeni/react/ui/toolbar";
import {
  canInviteOrganizationRole,
  canRevokeOrganizationInvitation,
  organizationMemberCapabilities,
} from "@opengeni/react/app/lib/organization-admin";
import {
  apiErrorDetails,
  userErrorText,
  userErrorTextWithoutReference,
} from "@opengeni/react/ui/api-error";
import { cn } from "@opengeni/react/app/lib/utils";
import { listSearchKey, useListSearch } from "@opengeni/react/app/lib/list-search";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import {
  isSeatLimitError,
  planSeatsFull,
  seatUpgradeFor,
  seatUpgradeFromError,
  type SeatUpgrade,
} from "@opengeni/react/app/lib/subscription-plans";
import { PlanSeats, SeatLimitNotice } from "./plan-seats";
import { useWorkspacePages } from "./workspace-pages";
import type {
  OrganizationInvitation,
  OrganizationMember,
  OrganizationMemberName,
  OrganizationMembershipRole,
} from "@opengeni/react/app/types";

import {
  useOrganizationDirectory,
  type OrganizationDirectory,
  type WorkspaceRoleId,
} from "./organization-directory";
import { useListReturnNavigation, type OrganizationNavigation } from "./organization-nav";
import {
  canResendInvitation,
  expiresLabel,
  firstName,
  initialsOf,
  invitationDeliveryOutcome,
  invitationState,
  invitationStatusLabel,
  joinNames,
  memberEmail,
  memberEmailDetail,
  memberName,
  memberStatusLabel,
  ORGANIZATION_ROLE_LABELS,
  organizationRoleOptions,
  withArticle,
  workspaceRoleLabel,
  workspaceRoleOptions,
  WORKSPACE_SEARCH_THRESHOLD,
} from "./organization-people-model";

/* ----------------------------------------------------------------------------
   Organization settings > People: one list for everyone in the organization,
   invitations included. A person's page changes their organization role and
   their access to each shared workspace; Invite people is its own page.
   -------------------------------------------------------------------------- */

/* ----------------------------------------------------------------------------
   Console roles (docs/opengeni-console.md, "Roles"). In Console the list has
   a Console column (owners and admins read Full), a member's page sets it,
   and Invite picks one (an invitation's page shows it). In the app a member with a
   Console role shows a small "Console: Viewer" label next to their role.
   -------------------------------------------------------------------------- */

export type ConsoleRoleValue = "none" | "viewer" | "editor";

export type ConsoleRoleEntry = {
  subjectId: string | null;
  invitationId: string | null;
  role: ConsoleRoleValue;
};

export type ConsoleRolesView = {
  /** "console": the Console column, pickers and invite choice; "app": the label only. */
  mode: "console" | "app";
  /** The roles set in the organization; null while unknown. */
  roles: readonly ConsoleRoleEntry[] | null;
  /** Saves one role (Console only). */
  setRole?: ((target: { subjectId: string }, role: ConsoleRoleValue) => Promise<void>) | undefined;
  /** Reloads `roles`, for example after an invitation carried one. */
  refresh?: (() => Promise<unknown>) | undefined;
};

const ConsoleRolesContext = createContext<ConsoleRolesView | null>(null);

const CONSOLE_ROLE_LABELS: Record<ConsoleRoleValue | "full", string> = {
  full: "Full",
  editor: "Editor",
  viewer: "Viewer",
  none: "None",
};

const CONSOLE_ROLE_OPTIONS = [
  {
    id: "viewer" as const,
    label: "Viewer",
    description: "Sees sessions, costs and agents.",
  },
  {
    id: "editor" as const,
    label: "Editor",
    description:
      "Also creates, tests and publishes agents, including running them on the organization's machines and tool servers.",
  },
];

/** Owners and admins are Full; a member has the role set for them, else None. */
export function memberConsoleRole(
  roles: readonly ConsoleRoleEntry[] | null,
  member: Pick<OrganizationMember, "role" | "subjectId">,
): ConsoleRoleValue | "full" {
  if (member.role !== "member") return "full";
  return roles?.find((entry) => entry.subjectId === member.subjectId)?.role ?? "none";
}

export function invitationConsoleRole(
  roles: readonly ConsoleRoleEntry[] | null,
  invitation: Pick<OrganizationInvitation, "role" | "id">,
): ConsoleRoleValue | "full" {
  if (invitation.role !== "member") return "full";
  return roles?.find((entry) => entry.invitationId === invitation.id)?.role ?? "none";
}

function ConsoleRolePicker({
  name,
  value,
  target,
}: {
  name: string;
  value: ConsoleRoleValue;
  target: { subjectId: string };
}) {
  const view = useContext(ConsoleRolesContext);
  const headingId = useId();
  if (!view?.setRole) return null;
  const setRole = view.setRole;
  return (
    <DetailSection
      title={<span id={headingId}>Console role</span>}
      description="Saves as soon as you pick one."
    >
      <RoleSelect<"viewer" | "editor">
        variant="list"
        aria-labelledby={headingId}
        roles={CONSOLE_ROLE_OPTIONS}
        value={value === "none" ? null : value}
        noAccessLabel="None"
        noAccessDescription="No Console access."
        subjectName={name}
        onValueChange={async (role) => {
          const next: ConsoleRoleValue = role ?? "none";
          if (next === value) return;
          try {
            await setRole(target, next);
            toast.success(`${name}'s Console role is ${CONSOLE_ROLE_LABELS[next]}`);
          } catch (error) {
            toast.error(`Couldn't change ${name}'s Console role`, {
              description: userErrorText(error),
            });
            throw error;
          }
        }}
      />
    </DetailSection>
  );
}

type Confirm =
  | { kind: "suspend"; member: OrganizationMember }
  | { kind: "remove"; member: OrganizationMember }
  | { kind: "revoke"; invitation: OrganizationInvitation };

export function OrganizationPeoplePage({
  workspaceId,
  person,
  invitation,
  view,
  canManageBilling,
  hideEndUsers = false,
  consoleRoles,
}: {
  workspaceId: string;
  person?: string;
  invitation?: string;
  view?: "invite";
  /** Whether the signed-in person can change the plan; defaults to owners. */
  canManageBilling?: boolean;
  /**
   * Leave out a product's end users (`external_user:` subjects): they can
   * hold an organization membership but aren't people on the team.
   */
  hideEndUsers?: boolean;
  /** Members' Console roles: Console's column and pickers, or the app's label. */
  consoleRoles?: ConsoleRolesView | undefined;
}) {
  const directory = useOrganizationDirectory();
  // Every way back to the list (a page's "← People", after removing someone)
  // finds the search it was opened from.
  const nav = useListReturnNavigation(
    workspaceId,
    "people",
    peopleListKey(directory.identity.organizationId),
  );
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const billing = canManageBilling ?? directory.actorRole === "owner";
  const actions = usePeopleActions(directory, setConfirm, billing);

  // Members who aren't owners or admins see who is here by name, nothing more.
  if (!directory.canAdminister) return <MemberNamesList />;

  let page;
  if (view === "invite") {
    page = <InvitePage nav={nav} canManageBilling={billing} />;
  } else if (person) page = <PersonPage key={person} id={person} nav={nav} actions={actions} />;
  else if (invitation) {
    page = <InvitationPage key={invitation} id={invitation} nav={nav} actions={actions} />;
  } else page = <PeopleList nav={nav} actions={actions} hideEndUsers={hideEndUsers} />;

  return (
    <ConsoleRolesContext.Provider value={consoleRoles ?? null}>
      {page}
      <PeopleConfirm
        confirm={confirm}
        onClose={() => setConfirm(null)}
        onRemoved={() => {
          if (person || invitation) nav.openSection("people");
        }}
      />
    </ConsoleRolesContext.Provider>
  );
}

/* ----------------------------------------------------------------- actions */

interface PeopleActions {
  requestSuspend: (member: OrganizationMember) => void;
  requestRemove: (member: OrganizationMember) => void;
  requestRevoke: (invitation: OrganizationInvitation) => void;
  restore: (member: OrganizationMember) => Promise<void>;
  resend: (invitation: OrganizationInvitation) => Promise<void>;
}

function usePeopleActions(
  directory: OrganizationDirectory,
  setConfirm: (confirm: Confirm) => void,
  canManageBilling: boolean,
): PeopleActions {
  const showPurchasePrompts = useShowPurchasePrompts();
  return useMemo(
    () => ({
      requestSuspend: (member) => setConfirm({ kind: "suspend", member }),
      requestRemove: (member) => setConfirm({ kind: "remove", member }),
      requestRevoke: (invitation) => setConfirm({ kind: "revoke", invitation }),
      restore: async (member) => {
        try {
          await directory.transitionMember(member, "reactivate");
          toast.success(`Restored ${memberName(member)}`, {
            description: "Give them workspace access again from their page.",
          });
        } catch (error) {
          toast.error(`Couldn't restore ${memberName(member)}`, {
            description: seatRefusalText(error, directory, canManageBilling, showPurchasePrompts),
          });
        }
      },
      resend: async (invitation) => {
        try {
          const updated = await directory.retryInvitation(invitation);
          if (updated.delivery?.state === "sent") {
            toast.success(`Sent a new invitation to ${invitation.targetEmail}`);
          } else {
            toast.error("The invitation email still needs attention", {
              description: invitationDeliveryOutcome(updated),
            });
          }
        } catch (error) {
          toast.error("Couldn't resend the invitation", { description: userErrorText(error) });
        }
      },
    }),
    [directory, setConfirm, canManageBilling, showPurchasePrompts],
  );
}

/** A seat refusal tells people who can't change the plan to ask an owner. */
function seatRefusalText(
  error: unknown,
  directory: OrganizationDirectory,
  canManageBilling: boolean,
  showPurchasePrompts: boolean,
): string {
  // Directory actions wrap the API error; the refusal is its cause.
  const refusal = error instanceof Error && error.cause !== undefined ? error.cause : error;
  if (!isSeatLimitError(refusal, directory.plan)) return userErrorText(error);
  if (!showPurchasePrompts) return "No seats are available to restore this person.";
  if (canManageBilling) return userErrorText(error);
  const upgrade = seatUpgradeFor(directory.plan, directory.plans) ?? seatUpgradeFromError(refusal);
  return upgrade?.key === "enterprise"
    ? `Ask an organization owner about ${upgrade.label}.`
    : upgrade
      ? `Ask an organization owner to upgrade to ${upgrade.label}.`
      : "Ask an organization owner to upgrade the plan.";
}

function activeOwnerCount(members: readonly OrganizationMember[]): number {
  return members.filter((member) => member.role === "owner" && member.status === "active").length;
}

function isSoleOwner(member: OrganizationMember, members: readonly OrganizationMember[]): boolean {
  return member.role === "owner" && member.status === "active" && activeOwnerCount(members) <= 1;
}

function MemberMenuItems({
  member,
  directory,
  actions,
  onOpen,
  onPage = false,
}: {
  member: OrganizationMember;
  directory: OrganizationDirectory;
  actions: PeopleActions;
  /** In the list: "Change role and access" opens the person's page. */
  onOpen?: () => void;
  /** On the person's page, Restore is the header's primary button. */
  onPage?: boolean;
}) {
  const capability = organizationMemberCapabilities(
    directory.actorRole,
    member,
    activeOwnerCount(directory.members.value),
  );
  return (
    <>
      {onOpen && member.status === "active" ? (
        <>
          <DropdownMenuItem onSelect={onOpen}>
            <UserRoundIcon />
            Change role and access
          </DropdownMenuItem>
          {capability.canSuspend || capability.canOffboard ? <DropdownMenuSeparator /> : null}
        </>
      ) : null}
      {capability.canReactivate && !onPage ? (
        <DropdownMenuItem onSelect={() => void actions.restore(member)}>
          <PlayIcon />
          Restore access
        </DropdownMenuItem>
      ) : null}
      {capability.canSuspend ? (
        <DropdownMenuItem onSelect={() => actions.requestSuspend(member)}>
          <PauseIcon />
          Suspend…
        </DropdownMenuItem>
      ) : null}
      {capability.canReactivate && !onPage && capability.canOffboard ? (
        <DropdownMenuSeparator />
      ) : null}
      {capability.canOffboard ? (
        <DropdownMenuItem variant="destructive" onSelect={() => actions.requestRemove(member)}>
          <UserMinusIcon />
          Remove from organization…
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

function hasMemberActions(member: OrganizationMember, directory: OrganizationDirectory): boolean {
  const capability = organizationMemberCapabilities(
    directory.actorRole,
    member,
    activeOwnerCount(directory.members.value),
  );
  return capability.canSuspend || capability.canReactivate || capability.canOffboard;
}

function InvitationMenuItems({
  invitation,
  directory,
  actions,
}: {
  invitation: OrganizationInvitation;
  directory: OrganizationDirectory;
  actions: PeopleActions;
}) {
  const canResend = canResendInvitation(invitation);
  const canRevoke = canRevokeOrganizationInvitation(directory.actorRole, invitation.role);
  return (
    <>
      {canResend ? (
        <DropdownMenuItem onSelect={() => void actions.resend(invitation)}>
          <MailIcon />
          {invitation.delivery ? "Resend invitation" : "Send invitation"}
        </DropdownMenuItem>
      ) : null}
      {canResend && canRevoke ? <DropdownMenuSeparator /> : null}
      {canRevoke ? (
        <DropdownMenuItem variant="destructive" onSelect={() => actions.requestRevoke(invitation)}>
          <XIcon />
          Revoke invitation…
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

function hasInvitationActions(
  invitation: OrganizationInvitation,
  directory: OrganizationDirectory,
): boolean {
  return (
    canResendInvitation(invitation) ||
    canRevokeOrganizationInvitation(directory.actorRole, invitation.role)
  );
}

/* ------------------------------------------------------------ small parts */

function PersonAvatar({
  name,
  pending = false,
  size = "default",
}: {
  name: string;
  pending?: boolean;
  size?: "default" | "lg";
}) {
  return (
    <Avatar size={size} aria-hidden="true">
      <AvatarFallback
        className={cn(
          "font-semibold",
          size === "lg" ? "text-sm" : "text-xs",
          pending
            ? "border border-dashed border-border-strong bg-transparent text-fg-subtle"
            : "bg-surface-2 text-fg-muted",
        )}
      >
        {initialsOf(name)}
      </AvatarFallback>
    </Avatar>
  );
}

/** "Design preview · Workspace admin" and a "+2" button that lists the rest. */
function WorkspaceChips({
  name,
  grants,
  total = grants.length,
}: {
  name: string;
  /** The grants to name; may be the first of them only. */
  grants: readonly { workspaceId: string; workspaceName: string; role: string }[];
  /** Every grant, when `grants` is a preview. */
  total?: number;
}) {
  const directory = useOrganizationDirectory();
  const roles = workspaceRoleOptions(directory.overview.value);
  const rank: Record<string, number> = { admin: 0, member: 1, custom: 2, viewer: 3 };
  const sorted = [...grants].sort((a, b) => (rank[a.role] ?? 4) - (rank[b.role] ?? 4));
  const [first] = sorted;
  const label = (role: string) => workspaceRoleLabel(roles, role as WorkspaceRoleId | "custom");
  if (!first) return <span className="text-fg-subtle">No workspaces</span>;
  const count = Math.max(total, sorted.length);
  const unnamed = count - sorted.length;
  return (
    <span className="relative z-10 flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate">
        <span className="text-fg">{first.workspaceName}</span>
        <span className="text-fg-subtle"> · {label(first.role)}</span>
      </span>
      {count > 1 ? (
        <PopoverPrimitive.Root>
          <PopoverPrimitive.Trigger asChild>
            <button
              type="button"
              aria-label={`Show all ${count} workspaces for ${name}`}
              // 22px on the row's 18px line without making it taller; touch
              // gets a larger invisible target instead of a taller chip.
              className="relative -my-0.5 inline-flex h-5.5 shrink-0 items-center rounded-full border border-border bg-surface px-1.5 text-2xs font-medium text-fg-muted tabular-nums transition-colors duration-[120ms] after:absolute after:-inset-x-1 after:-inset-y-2.5 after:content-[''] hover:border-border-strong hover:text-fg data-[state=open]:border-border-strong data-[state=open]:text-fg"
            >
              +{count - 1}
            </button>
          </PopoverPrimitive.Trigger>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content
              align="start"
              sideOffset={6}
              collisionPadding={12}
              className="z-50 w-72 rounded-[16px] border border-border bg-surface p-1.5 text-fg shadow-og-md outline-none"
            >
              <p className="px-2.5 pt-1.5 pb-1 text-xs leading-4.5 font-medium text-fg-subtle">
                {firstName(name)}'s workspaces
              </p>
              <ul className="flex flex-col">
                {sorted.map((grant) => (
                  <li
                    key={grant.workspaceId}
                    className="flex min-w-0 items-center gap-2.5 rounded-[10px] px-2.5 py-2"
                  >
                    <LogoTile size="sm" name={grant.workspaceName} />
                    <span className="min-w-0 flex-1 truncate text-sm text-fg">
                      {grant.workspaceName}
                    </span>
                    <span className="shrink-0 text-xs text-fg-muted">{label(grant.role)}</span>
                  </li>
                ))}
              </ul>
              {unnamed > 0 ? (
                <p className="px-2.5 pt-1 pb-1.5 text-xs leading-4.5 text-fg-subtle">
                  And {unnamed} more. Open their page to see every workspace.
                </p>
              ) : null}
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
      ) : null}
    </span>
  );
}

function RoleCell({
  role,
  soleOwner,
  consoleRole,
}: {
  role: OrganizationMembershipRole;
  soleOwner?: boolean;
  /** The app's small label for a member with a Console role. */
  consoleRole?: ConsoleRoleValue | "full" | undefined;
}) {
  if (!soleOwner && (consoleRole === "viewer" || consoleRole === "editor")) {
    return (
      <span className="flex min-w-0 flex-col">
        <span className="text-fg">{ORGANIZATION_ROLE_LABELS[role]}</span>
        <span className="min-w-0 truncate text-xs text-fg-subtle">
          Console: {CONSOLE_ROLE_LABELS[consoleRole]}
        </span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-x-1.5">
      <span className="shrink-0 text-fg">{ORGANIZATION_ROLE_LABELS[role]}</span>
      {soleOwner ? (
        <span className="min-w-0 truncate text-xs text-fg-subtle">Only owner</span>
      ) : null}
    </span>
  );
}

function invitationWorkspaces(
  invitation: OrganizationInvitation,
  directory: OrganizationDirectory,
) {
  return invitation.initialWorkspaceIds.map((workspaceId) => {
    const known = directory.workspaceName(workspaceId);
    return {
      workspaceId,
      workspaceName: known === null ? "A deleted workspace" : (known ?? "A workspace"),
      role: "member",
    };
  });
}

/**
 * Looks up the names of invited workspaces the loaded pages don't hold (an
 * organization with more workspaces than one page).
 */
function useInvitationWorkspaceNames(
  directory: OrganizationDirectory,
  invitations: readonly OrganizationInvitation[],
) {
  const ids = invitations.flatMap((invitation) => invitation.initialWorkspaceIds);
  const idsKey = [...new Set(ids)].sort().join(",");
  const ready = directory.overview.value !== null && !directory.workspacesComplete;
  const { resolveWorkspaceNames } = directory;
  useEffect(() => {
    if (ready && idsKey) void resolveWorkspaceNames(idsKey.split(","));
  }, [idsKey, ready, resolveWorkspaceNames]);
}

/* -------------------------------------------------------------------- list */

type PeopleFilter = "all" | "invited" | "suspended";

/** The people list's search and filter, kept in the address. */
const PEOPLE_LIST_PARAMS = ["q", "show"] as const;

function peopleListKey(organizationId: string): string {
  return listSearchKey("people", organizationId);
}

const COLUMNS: RowListColumn[] = [
  { id: "role", label: "Role", width: 136, hideLabel: true },
  { id: "workspaces", label: "Workspaces", width: 256, hideLabel: true },
];

const CONSOLE_COLUMNS: RowListColumn[] = [
  { id: "role", label: "Role", width: 112, hideLabel: true },
  { id: "console", label: "Console", width: 96 },
  { id: "workspaces", label: "Workspaces", width: 224, hideLabel: true },
];

function PeopleList({
  nav,
  actions,
  hideEndUsers,
}: {
  nav: OrganizationNavigation;
  actions: PeopleActions;
  hideEndUsers: boolean;
}) {
  const directory = useOrganizationDirectory();
  const consoleRoles = useContext(ConsoleRolesContext);
  const inConsole = consoleRoles?.mode === "console";
  const columns = inConsole ? CONSOLE_COLUMNS : COLUMNS;
  const appConsoleRole = (member: OrganizationMember) =>
    consoleRoles?.mode === "app" ? memberConsoleRole(consoleRoles.roles, member) : undefined;
  const list = useListSearch(peopleListKey(directory.identity.organizationId), PEOPLE_LIST_PARAMS);
  const query = list.values.q;
  const setQuery = (q: string) => list.set({ q });
  const filter: PeopleFilter =
    list.values.show === "invited" || list.values.show === "suspended" ? list.values.show : "all";
  const setFilter = (show: PeopleFilter) => list.set({ show: show === "all" ? "" : show });
  const members = directory.members.value.filter(
    (member) =>
      member.status !== "revoked" &&
      !(hideEndUsers && member.subjectId.startsWith("external_user:")),
  );
  const invitations = directory.invitations.value.invitations.filter(
    (invitation) => invitation.status === "pending",
  );
  useInvitationWorkspaceNames(directory, invitations);
  const loading =
    directory.members.loading && directory.members.value.length === 0 && !directory.members.error;

  const needle = query.trim().toLocaleLowerCase();
  const matches = (...values: Array<string | null | undefined>) =>
    !needle || values.some((value) => value?.toLocaleLowerCase().includes(needle));
  const counts = {
    all: members.length + invitations.length,
    invited: invitations.length,
    suspended: members.filter((member) => member.status === "suspended").length,
  };
  const shownMembers = members
    .filter(
      (member) => filter === "all" || (filter === "suspended" && member.status === "suspended"),
    )
    .filter((member) =>
      matches(
        memberName(member),
        memberEmail(member),
        ...member.sharedWorkspaceAccess.map((access) => access.workspaceName),
      ),
    )
    .sort((a, b) => {
      if (a.subjectId === directory.identity.subjectId) return -1;
      if (b.subjectId === directory.identity.subjectId) return 1;
      return memberName(a).localeCompare(memberName(b));
    });
  const shownInvitations = invitations
    .filter(() => filter !== "suspended")
    .filter((invitation) => matches(invitation.targetName, invitation.targetEmail));
  const filtered = Boolean(needle) || filter !== "all";

  if (directory.members.error && members.length === 0) {
    return (
      <ErrorMessage
        variant="inline"
        title="Couldn't load the people in this organization."
        action={<RowButton onClick={() => void directory.reload()}>Try again</RowButton>}
        {...apiErrorDetails(directory.members.error)}
      >
        {userErrorTextWithoutReference(directory.members.error)}
      </ErrorMessage>
    );
  }

  const total = shownMembers.length + shownInvitations.length;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PlanSeats plan={directory.plan} />
      <Toolbar>
        <ToolbarSearch
          value={query}
          onValueChange={setQuery}
          placeholder="Search people or workspaces"
          aria-label="Search people"
          disabled={loading}
        />
        <ToolbarGroup>
          <SegmentedControl<PeopleFilter>
            aria-label="Show"
            options={[
              { value: "all", label: "All", count: counts.all },
              { value: "invited", label: "Invited", count: counts.invited },
              { value: "suspended", label: "Suspended", count: counts.suspended },
            ]}
            value={filter}
            onValueChange={setFilter}
            disabled={loading}
          />
        </ToolbarGroup>
      </Toolbar>
      {filtered && !loading ? (
        <ToolbarSummary>
          {total} of {counts.all} {counts.all === 1 ? "person" : "people"}
        </ToolbarSummary>
      ) : null}
      {loading ? (
        <RowList columns={columns} label="People" busy flush>
          <ListRowSkeleton count={4} />
        </RowList>
      ) : total === 0 ? (
        <EmptyState
          variant="inline"
          title={
            needle
              ? `No one matches "${query.trim()}".`
              : filter === "invited"
                ? "No open invitations."
                : filter === "suspended"
                  ? "Nobody is suspended."
                  : "No one here yet."
          }
          action={
            filtered ? (
              <EmptyStateLink
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                {needle ? "Clear search" : "Show everyone"}
              </EmptyStateLink>
            ) : undefined
          }
        />
      ) : (
        <RowList
          columns={columns}
          label={`People in ${directory.overview.value?.organization.name ?? "the organization"}`}
          nameLabel="Person"
          flush
        >
          {filter !== "invited"
            ? shownMembers.map((member) => {
                const name = memberName(member);
                const you = member.subjectId === directory.identity.subjectId;
                const status = memberStatusLabel(member);
                return (
                  <ListRow
                    key={member.id}
                    leading={<PersonAvatar name={name} />}
                    title={name}
                    titleAddon={you ? <MetaChip variant="outline">You</MetaChip> : undefined}
                    description={memberEmailDetail(member, name)}
                    status={
                      status ? (
                        <StatusBadge
                          variant="dot"
                          status={member.status === "suspended" ? "suspended" : "queued"}
                        >
                          {status}
                        </StatusBadge>
                      ) : undefined
                    }
                    cells={{
                      role: (
                        <RoleCell
                          role={member.role}
                          soleOwner={isSoleOwner(member, directory.members.value)}
                          consoleRole={appConsoleRole(member)}
                        />
                      ),
                      ...(inConsole
                        ? {
                            console:
                              CONSOLE_ROLE_LABELS[
                                memberConsoleRole(consoleRoles?.roles ?? null, member)
                              ],
                          }
                        : {}),
                      workspaces: (
                        <WorkspaceChips
                          name={name}
                          grants={member.sharedWorkspaceAccess}
                          total={member.sharedWorkspaceCount}
                        />
                      ),
                    }}
                    onOpen={() => nav.openPerson(member.id)}
                    menu={
                      !you && hasMemberActions(member, directory) ? (
                        <MemberMenuItems
                          member={member}
                          directory={directory}
                          actions={actions}
                          onOpen={() => nav.openPerson(member.id)}
                        />
                      ) : undefined
                    }
                    indicator={you || !hasMemberActions(member, directory) ? "open" : undefined}
                  />
                );
              })
            : null}
          {shownInvitations.map((invitation) => {
            const name = invitation.targetName || invitation.targetEmail;
            const failed = invitationState(invitation) === "failed";
            return (
              <ListRow
                key={invitation.id}
                leading={<PersonAvatar name={name} pending />}
                title={name}
                description={invitation.targetName ? invitation.targetEmail : undefined}
                status={
                  <StatusBadge variant="dot" status={failed ? "invite_failed" : "invited"}>
                    {invitationStatusLabel(invitation)}
                  </StatusBadge>
                }
                cells={{
                  role: <RoleCell role={invitation.role} />,
                  ...(inConsole
                    ? {
                        console:
                          CONSOLE_ROLE_LABELS[
                            invitationConsoleRole(consoleRoles?.roles ?? null, invitation)
                          ],
                      }
                    : {}),
                  workspaces: (
                    <WorkspaceChips
                      name={name}
                      grants={invitationWorkspaces(invitation, directory)}
                    />
                  ),
                }}
                onOpen={() => nav.openInvitation(invitation.id)}
                menu={
                  hasInvitationActions(invitation, directory) ? (
                    <InvitationMenuItems
                      invitation={invitation}
                      directory={directory}
                      actions={actions}
                    />
                  ) : undefined
                }
                indicator={hasInvitationActions(invitation, directory) ? undefined : "open"}
              />
            );
          })}
        </RowList>
      )}
      {directory.invitations.value.nextCursor ? (
        <div>
          <RowButton
            disabled={directory.invitations.loading}
            onClick={() => void directory.loadMoreInvitations()}
          >
            Show more invitations
          </RowButton>
        </div>
      ) : null}
      {!loading && counts.all === 1 && !filtered ? (
        <EmptyState
          variant="inline"
          title="Only you so far."
          description="Invite people to share workspaces with them."
          action={<EmptyStateLink onClick={nav.openInvite}>Invite people</EmptyStateLink>}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------- names, for members */

/**
 * Everyone in the organization by name, for a member who isn't an owner or
 * admin: exactly what the server returns, with no email, role, status or
 * workspace access.
 */
function MemberNamesList() {
  const directory = useOrganizationDirectory();
  const [query, setQuery] = useState("");
  const { value, loading: reading, error } = directory.memberNames;
  const loading = reading && value.members.length === 0 && !error;
  const nameOf = (member: OrganizationMemberName) =>
    member.name ?? (member.you && directory.youLabel ? directory.youLabel : "Unnamed person");

  if (error) {
    return (
      <ErrorMessage
        variant="inline"
        title="Couldn't load the people in this organization."
        action={<RowButton onClick={() => void directory.reload()}>Try again</RowButton>}
        {...apiErrorDetails(error)}
      >
        {userErrorTextWithoutReference(error)}
      </ErrorMessage>
    );
  }
  if (!loading && !value.available) {
    return (
      <EmptyState
        variant="inline"
        title="Only owners and admins can see who's in this organization."
      />
    );
  }

  const needle = query.trim().toLocaleLowerCase();
  const shown = value.members
    .filter((member) => !needle || nameOf(member).toLocaleLowerCase().includes(needle))
    .sort((a, b) => (a.you === b.you ? 0 : a.you ? -1 : 1));
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Toolbar>
        <ToolbarSearch
          value={query}
          onValueChange={setQuery}
          placeholder="Search people"
          aria-label="Search people"
          disabled={loading}
        />
      </Toolbar>
      {needle && !loading ? (
        <ToolbarSummary>
          {shown.length} of {value.members.length}{" "}
          {value.members.length === 1 ? "person" : "people"}
        </ToolbarSummary>
      ) : null}
      {loading ? (
        <RowList label="People" busy flush>
          <ListRowSkeleton count={4} />
        </RowList>
      ) : shown.length === 0 ? (
        <EmptyState
          variant="inline"
          title={needle ? `No one matches "${query.trim()}".` : "No one here yet."}
          action={
            needle ? (
              <EmptyStateLink onClick={() => setQuery("")}>Clear search</EmptyStateLink>
            ) : undefined
          }
        />
      ) : (
        <RowList label="People" nameLabel="Person" flush>
          {shown.map((member) => {
            const name = nameOf(member);
            return (
              <ListRow
                key={member.id}
                leading={<PersonAvatar name={name} />}
                title={name}
                titleAddon={member.you ? <MetaChip variant="outline">You</MetaChip> : undefined}
              />
            );
          })}
        </RowList>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ person page */

function WorkspaceAccessRows({
  member,
  lockedReason,
}: {
  member: OrganizationMember;
  lockedReason?: string;
}) {
  const directory = useOrganizationDirectory();
  const [saving, setSaving] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // Every shared workspace in pages, each roster narrowed to this person, so
  // their access shows in any workspace however large the organization.
  const pages = useWorkspacePages(directory, query, { organizationMembershipId: member.id });
  const roles = workspaceRoleOptions(directory.overview.value);
  const name = memberName(member);
  if (pages.error && pages.workspaces.length === 0) {
    return (
      <ErrorMessage
        variant="inline"
        title="Couldn't load the workspaces."
        {...apiErrorDetails(pages.error)}
      >
        {userErrorTextWithoutReference(pages.error)}
      </ErrorMessage>
    );
  }
  if (pages.loading && pages.workspaces.length === 0 && !query.trim()) {
    return <ListRowSkeleton count={2} />;
  }
  const total = pages.workspaceCount ?? pages.workspaces.length;
  if (total === 0) {
    return <p className="text-sm text-fg-muted">There are no shared workspaces yet.</p>;
  }
  const searchable = total > WORKSPACE_SEARCH_THRESHOLD || !pages.complete || query.trim() !== "";
  const shown = pages.workspaces;
  const more =
    !pages.loading && !pages.complete ? (
      <div className="pt-1">
        <RowButton
          disabled={pages.loadingMore}
          onClick={() =>
            void pages
              .loadMore()
              .catch((error: unknown) =>
                toast.error("Couldn't show more workspaces", { description: userErrorText(error) }),
              )
          }
        >
          {pages.loadingMore ? "Loading…" : "Show more workspaces"}
        </RowButton>
      </div>
    ) : null;
  const rows = (
    <ul
      aria-label={`Workspace access for ${name}`}
      className="-mx-3 flex min-w-0 flex-col [&>li+li]:border-t [&>li+li]:border-border"
    >
      {shown.map((workspace) => {
        const grant =
          workspace.members.find((each) => each.organizationMembershipId === member.id) ?? null;
        return (
          <li
            key={workspace.id}
            className="grid min-h-14 min-w-0 grid-cols-[2rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-3 py-2.5 @[440px]/detail:grid-cols-[2rem_minmax(0,1fr)_auto]"
          >
            <LogoTile size="md" name={workspace.name} />
            <p className="min-w-0 truncate text-sm leading-5 font-medium text-fg">
              {workspace.name}
            </p>
            <div className="col-start-2 min-w-0 @[440px]/detail:col-start-3">
              <RoleSelect<WorkspaceRoleId>
                roles={roles}
                value={grant?.role ?? null}
                noAccessLabel="No access"
                subjectName={name}
                aria-label={`${name} in ${workspace.name}`}
                disabledReason={lockedReason}
                pending={saving === workspace.id}
                className="w-[11.5rem]"
                onValueChange={async (role) => {
                  setSaving(workspace.id);
                  try {
                    if (role === null) {
                      if (!grant) return;
                      await directory.removeWorkspaceAccess({
                        workspaceId: workspace.id,
                        member: grant,
                      });
                      toast.success(`${name} no longer has access to ${workspace.name}`);
                    } else {
                      await directory.setWorkspaceRole({
                        workspaceId: workspace.id,
                        organizationMembershipId: member.id,
                        role,
                        current: grant,
                      });
                      const label = withArticle(workspaceRoleLabel(roles, role));
                      toast.success(
                        grant
                          ? `${name} is now ${label} in ${workspace.name}`
                          : `Added ${name} to ${workspace.name} as ${label}`,
                      );
                    }
                  } catch (error) {
                    toast.error(`Couldn't change ${name}'s access to ${workspace.name}`, {
                      description: userErrorText(error),
                    });
                  } finally {
                    setSaving(null);
                  }
                }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
  if (!searchable) return rows;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Toolbar>
        <ToolbarSearch
          value={query}
          onValueChange={setQuery}
          placeholder="Search workspaces"
          aria-label={`Search workspaces for ${name}`}
        />
      </Toolbar>
      {query.trim() && !pages.loading ? (
        <ToolbarSummary>
          {pages.complete ? shown.length : `${shown.length}+`} of {total} workspaces
        </ToolbarSummary>
      ) : !query.trim() && !pages.complete ? (
        <ToolbarSummary>
          {shown.length} of {total} workspaces
        </ToolbarSummary>
      ) : null}
      {pages.loading && shown.length === 0 ? (
        <ListRowSkeleton count={2} />
      ) : shown.length === 0 ? (
        <p className="text-sm text-fg-muted">No workspaces match.</p>
      ) : (
        rows
      )}
      {more}
    </div>
  );
}

function PersonPage({
  id,
  nav,
  actions,
}: {
  id: string;
  nav: OrganizationNavigation;
  actions: PeopleActions;
}) {
  const directory = useOrganizationDirectory();
  const roleHeadingId = useId();
  const back = { label: "People", onClick: () => nav.openSection("people") };
  const member = directory.members.value.find((candidate) => candidate.id === id) ?? null;

  if (!member) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        {directory.members.loading ? (
          <DetailSkeleton />
        ) : directory.members.error ? (
          <ErrorMessage
            variant="inline"
            title="Couldn't load this person."
            action={<RowButton onClick={() => void directory.reload()}>Try again</RowButton>}
            {...apiErrorDetails(directory.members.error)}
          >
            {userErrorTextWithoutReference(directory.members.error)}
          </ErrorMessage>
        ) : (
          <EmptyState
            variant="page"
            icon={<UsersIcon />}
            title="This person isn't in the organization"
            description="They may have been removed. Pick someone from the list."
            action={<RowButton onClick={back.onClick}>Show people</RowButton>}
          />
        )}
      </DetailPage>
    );
  }

  const name = memberName(member);
  const you = member.subjectId === directory.identity.subjectId;
  const capability = organizationMemberCapabilities(
    directory.actorRole,
    member,
    activeOwnerCount(directory.members.value),
  );
  const soleOwner = isSoleOwner(member, directory.members.value);
  const suspended = member.status === "suspended";
  const removed = member.status === "revoked";
  const roleLocked = soleOwner
    ? `${you ? "You're" : `${firstName(name)} is`} the only owner. Make someone else an owner first.`
    : suspended
      ? "Restore their access before changing their role."
      : member.status === "provisioning"
        ? "They're still joining. Try again in a moment."
        : removed
          ? "They were removed from the organization."
          : !capability.canChangeRole
            ? "Only owners can change an owner's or admin's role."
            : undefined;
  const roles = organizationRoleOptions(capability.allowedRoles);
  const accessLocked = suspended
    ? "Restore their access first."
    : removed
      ? "They were removed from the organization."
      : undefined;
  const status = memberStatusLabel(member);

  const aside = (
    <DetailAside label={`About ${name}`}>
      <DetailAsideItem label="Joined" icon={<CalendarIcon />}>
        <RelativeTime date={member.createdAt} format="date" />
      </DetailAsideItem>
      <DetailAsideItem label="Personal workspace" icon={<LockIcon />}>
        Private to {you ? "you" : firstName(name)}. Nobody else can open it, including owners and
        admins.
      </DetailAsideItem>
    </DetailAside>
  );

  return (
    <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
      <DetailPageHeader
        leading={<PersonAvatar name={name} size="lg" />}
        title={name}
        chips={
          <>
            {you ? <MetaChip variant="outline">You</MetaChip> : null}
            {status ? (
              <StatusBadge status={suspended ? "suspended" : removed ? "revoked" : "queued"}>
                {status}
              </StatusBadge>
            ) : null}
          </>
        }
        meta={[memberEmailDetail(member, name) ?? null, ORGANIZATION_ROLE_LABELS[member.role]]}
        actions={
          <>
            {capability.canReactivate ? (
              <Button
                type="button"
                onClick={() => void actions.restore(member)}
                className="pointer-coarse:h-11"
              >
                Restore access
              </Button>
            ) : null}
            {!you && (capability.canSuspend || capability.canOffboard) ? (
              <MoreMenu label={`More actions for ${name}`}>
                <MemberMenuItems member={member} directory={directory} actions={actions} onPage />
              </MoreMenu>
            ) : null}
          </>
        }
      />
      <DetailPageBody aside={aside}>
        {suspended ? (
          <DetailSection>
            <InlineHelp icon>
              {firstName(name)} can't sign in, and their workspace access was removed when they were
              suspended. Restoring gives back their Personal workspace only.
            </InlineHelp>
          </DetailSection>
        ) : null}
        <DetailSection
          title={<span id={roleHeadingId}>Organization role</span>}
          description="Saves as soon as you pick one."
        >
          <RoleSelect<OrganizationMembershipRole>
            variant="list"
            aria-labelledby={roleHeadingId}
            roles={roles}
            value={member.role}
            subjectName={name}
            disabledReason={roleLocked}
            onValueChange={async (role) => {
              if (!role || role === member.role) return;
              try {
                await directory.changeOrganizationRole(member, role);
                toast.success(`${name} is now ${withArticle(ORGANIZATION_ROLE_LABELS[role])}`);
              } catch (error) {
                toast.error(`Couldn't change ${name}'s role`, {
                  description: userErrorText(error),
                });
                throw error;
              }
            }}
          />
        </DetailSection>
        {member.role === "member" && member.status === "active" ? (
          <ConsoleRolePickerFor member={member} name={name} />
        ) : null}
        <DetailSection
          title="Workspace access"
          description="One role per shared workspace. Saves right away."
        >
          <WorkspaceAccessRows member={member} lockedReason={accessLocked} />
        </DetailSection>
      </DetailPageBody>
    </DetailPage>
  );
}

function ConsoleRolePickerFor({ member, name }: { member: OrganizationMember; name: string }) {
  const view = useContext(ConsoleRolesContext);
  if (view?.mode !== "console" || !view.roles) return null;
  const value = memberConsoleRole(view.roles, member);
  return (
    <ConsoleRolePicker
      name={name}
      value={value === "full" ? "none" : value}
      target={{ subjectId: member.subjectId }}
    />
  );
}

/** An invitation's Console role, chosen when inviting. */
function ConsoleRoleForInvitation({ invitation }: { invitation: OrganizationInvitation }) {
  const view = useContext(ConsoleRolesContext);
  if (view?.mode !== "console" || !view.roles) return null;
  const value = invitationConsoleRole(view.roles, invitation);
  return (
    <DetailSection title="Console role">
      <p className="text-sm text-fg">{CONSOLE_ROLE_LABELS[value]}</p>
    </DetailSection>
  );
}

/* -------------------------------------------------------- invitation page */

function InvitationPage({
  id,
  nav,
  actions,
}: {
  id: string;
  nav: OrganizationNavigation;
  actions: PeopleActions;
}) {
  const directory = useOrganizationDirectory();
  const back = { label: "People", onClick: () => nav.openSection("people") };
  const invitation =
    directory.invitations.value.invitations.find((candidate) => candidate.id === id) ?? null;
  useInvitationWorkspaceNames(directory, invitation ? [invitation] : []);
  if (!invitation || invitation.status !== "pending") {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        {directory.invitations.loading ? (
          <DetailSkeleton />
        ) : (
          <EmptyState
            variant="page"
            icon={<MailIcon />}
            title={
              invitation?.status === "accepted"
                ? "This invitation was accepted"
                : "This invitation is no longer open"
            }
            description={
              invitation?.status === "accepted"
                ? "They're in the organization now. Find them in the list."
                : "It was revoked or it expired. Invite them again to send a new one."
            }
            action={<RowButton onClick={back.onClick}>Show people</RowButton>}
          />
        )}
      </DetailPage>
    );
  }
  const name = invitation.targetName || invitation.targetEmail;
  const state = invitationState(invitation);
  const workspaces = invitationWorkspaces(invitation, directory);
  const canResend = canResendInvitation(invitation);
  const canRevoke = canRevokeOrganizationInvitation(directory.actorRole, invitation.role);
  return (
    <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
      <DetailPageHeader
        leading={<PersonAvatar name={name} pending size="lg" />}
        title={name}
        chips={
          <StatusBadge status={state === "failed" ? "invite_failed" : "invited"}>
            {state === "failed" ? "Email failed" : "Invited"}
          </StatusBadge>
        }
        meta={[
          invitation.targetName ? invitation.targetEmail : null,
          ORGANIZATION_ROLE_LABELS[invitation.role],
          expiresLabel(invitation.expiresAt).replace(/^e/, "E"),
        ]}
        actions={
          <>
            {canResend ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => void actions.resend(invitation)}
                className="pointer-coarse:h-11"
              >
                <MailIcon aria-hidden="true" />
                {invitation.delivery ? "Resend invitation" : "Send invitation"}
              </Button>
            ) : null}
            {canRevoke ? (
              <MoreMenu label={`More actions for the invitation to ${invitation.targetEmail}`}>
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => actions.requestRevoke(invitation)}
                >
                  <XIcon />
                  Revoke invitation…
                </DropdownMenuItem>
              </MoreMenu>
            ) : null}
          </>
        }
      />
      <DetailPageBody>
        {state === "failed" || state === "unknown" || state === "not-sent" ? (
          <DetailSection>
            <Notice
              tone={state === "failed" ? "failed" : "waiting"}
              title={
                state === "failed"
                  ? "The invitation email didn't go out"
                  : state === "unknown"
                    ? "We can't tell whether the email went out"
                    : "The invitation email hasn't gone out yet"
              }
            >
              {state === "unknown" && !canResend
                ? "Wait for it to settle before sending again, so they don't get two emails."
                : `Check that ${invitation.targetEmail} is right, then send it again.`}
            </Notice>
          </DetailSection>
        ) : null}
        <DetailSection
          title="Organization role"
          description="What they can do once they join. To change it, revoke this invitation and invite them again."
        >
          <p className="text-sm text-fg">{ORGANIZATION_ROLE_LABELS[invitation.role]}</p>
        </DetailSection>
        {invitation.role === "member" ? <ConsoleRoleForInvitation invitation={invitation} /> : null}
        <DetailSection
          title="Workspace access"
          description="Where they can work once they join. Invitations give access as Member."
        >
          {workspaces.length === 0 ? (
            <p className="text-sm text-fg-muted">
              Only their private Personal workspace. Add workspaces from their page once they join.
            </p>
          ) : (
            <ul className="-mx-3 flex min-w-0 flex-col">
              {workspaces.map((workspace) => (
                <li
                  key={workspace.workspaceId}
                  className="flex min-h-12 min-w-0 items-center gap-3 px-3 py-2"
                >
                  <LogoTile size="md" name={workspace.workspaceName} />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
                    {workspace.workspaceName}
                  </span>
                  <span className="shrink-0 text-sm text-fg-muted">Member</span>
                </li>
              ))}
            </ul>
          )}
        </DetailSection>
      </DetailPageBody>
    </DetailPage>
  );
}

/* ------------------------------------------------------------ invite page */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function InvitePage({
  nav,
  canManageBilling,
}: {
  nav: OrganizationNavigation;
  canManageBilling: boolean;
}) {
  const directory = useOrganizationDirectory();
  const showPurchasePrompts = useShowPurchasePrompts();
  const [emails, setEmails] = useState<string[]>([]);
  const [role, setRole] = useState<OrganizationMembershipRole>("member");
  const [workspaceIds, setWorkspaceIds] = useState<string[]>([]);
  const consoleRoles = useContext(ConsoleRolesContext);
  const pickConsoleRole = consoleRoles?.mode === "console" && Boolean(consoleRoles.setRole);
  const [consoleRole, setConsoleRole] = useState<ConsoleRoleValue>("viewer");
  const [showErrors, setShowErrors] = useState(false);
  const [seatLimitError, setSeatLimitError] = useState<{
    message: string;
    upgrade: SeatUpgrade | null;
  } | null>(null);
  const organizationName = directory.overview.value?.organization.name ?? "the organization";
  const complete = directory.workspacesComplete;
  const [workspaceQuery, setWorkspaceQuery] = useState("");
  // Pages not all read: pick from a server search, keeping what's checked.
  const pickable = useWorkspacePages(directory, workspaceQuery, { memberLimit: 0 }, !complete);
  const loaded = directory.overview.value?.workspaces ?? [];
  const workspaceTotal = Math.max(directory.overview.value?.workspaceCount ?? 0, loaded.length);
  const listedWorkspaces = complete ? loaded : pickable.workspaces;
  const listedIds = new Set(listedWorkspaces.map((workspace) => workspace.id));
  const workspaces = [
    ...workspaceIds
      .filter((id) => !listedIds.has(id))
      .map((id) => ({ id, name: directory.workspaceName(id) ?? "A workspace" })),
    ...listedWorkspaces,
  ];

  const members = new Map(
    directory.members.value
      .filter((member) => member.email && member.status !== "revoked")
      .map((member) => [member.email!.toLowerCase(), member]),
  );
  const invited = new Set(
    directory.invitations.value.invitations
      .filter((invitation) => invitation.status === "pending")
      .map((invitation) => invitation.targetEmail.toLowerCase()),
  );
  const chips: EmailChip[] = emails.map((value) => {
    if (!EMAIL.test(value)) return { value, problem: "Not an email address" };
    if (members.has(value)) return { value, problem: `Already in ${organizationName}` };
    if (invited.has(value)) return { value, problem: "Already invited" };
    return { value };
  });
  const problems = chips.filter((chip) => chip.problem);
  const count = Math.max(1, chips.length - problems.length);
  // The catalog picks the plan with room for everyone in the form (the
  // server names a plan for one more person); the server's plan is the
  // fallback without a catalog. A full plan says so up front.
  const seatUpgrade =
    seatUpgradeFor(directory.plan, directory.plans, count) ?? seatLimitError?.upgrade ?? null;
  const seatsFull = seatLimitError !== null || planSeatsFull(directory.plan);
  const emailError =
    emails.length === 0
      ? showErrors
        ? "Add at least one email address."
        : undefined
      : problems.length === 1
        ? `${problems[0]!.value}: ${problems[0]!.problem}.`
        : problems.length > 1
          ? `Fix these addresses: ${problems.map((chip) => chip.value).join(", ")}.`
          : undefined;
  const roles = organizationRoleOptions();

  return (
    <ModelsFormPage
      title="Invite people"
      description={`They'll get an email with a link to join ${organizationName}.`}
      backLabel="People"
      onClose={() => nav.openSection("people")}
      submitLabel={count > 1 ? `Send ${count} invitations` : "Send invitation"}
      submitAnalyticsAction="invite_member"
      pendingLabel="Sending…"
      footerStart="Invitations expire in 48 hours."
      onSubmit={async () => {
        setSeatLimitError(null);
        setShowErrors(true);
        if (emails.length === 0 || problems.length > 0) return false;
        if (!canInviteOrganizationRole(directory.actorRole, role)) {
          throw new Error("Only owners can invite owners and admins.");
        }
        const result = await directory.invite({
          emails,
          role,
          workspaceIds,
          ...(pickConsoleRole && role === "member" && consoleRole !== "none"
            ? { consoleRole }
            : {}),
        });
        if (result.sent.length > 0) {
          toast.success(
            result.sent.length === 1
              ? `Invited ${result.sent[0]!.targetEmail}`
              : `Invited ${result.sent.length} people`,
            result.sent.length === 1
              ? { description: invitationDeliveryOutcome(result.sent[0]!) }
              : undefined,
          );
          if (pickConsoleRole) await consoleRoles?.refresh?.();
        }
        if (result.failed.length > 0) {
          setEmails(result.failed.map((each) => each.email));
          const seatFailure = result.failed.find((each) => each.seatLimitReached);
          if (seatFailure) {
            setSeatLimitError({
              message: seatFailure.message,
              upgrade: seatFailure.upgrade ?? null,
            });
          }
          // Other failures still say why, next to the seat notice.
          const other = result.failed.filter((each) => !each.seatLimitReached);
          if (other.length === 0) return false;
          throw new Error(
            other.length === 1
              ? `Couldn't invite ${other[0]!.email}. ${other[0]!.message}`
              : `Couldn't invite ${joinNames(other.map((each) => each.email))}. ${other[0]!.message}`,
          );
        }
        nav.openSection("people");
        return true;
      }}
    >
      <FieldStack>
        <PlanSeats plan={directory.plan} />
        {seatsFull && directory.plan ? (
          <SeatLimitNotice
            canManage={canManageBilling}
            upgrade={seatUpgrade}
            onUpgrade={() => nav.openSection("billing")}
          />
        ) : seatLimitError ? (
          <Notice tone="waiting" title="Couldn't send the invitation" live="assertive">
            {showPurchasePrompts
              ? seatLimitError.message
              : "No seats are available for new invitations."}
          </Notice>
        ) : null}
        <Field
          label="Email addresses"
          hint="Separate with commas, or press Enter after each one."
          error={emailError}
        >
          <EmailChipsInput chips={chips} onChange={setEmails} placeholder="name@example.com" />
        </Field>
        <Field label="Organization role" group>
          <ChoiceCards
            value={role}
            onValueChange={(value) => setRole(value as OrganizationMembershipRole)}
            aria-label="Organization role"
          >
            {roles.map((option) => (
              <ChoiceCard
                key={option.id}
                value={option.id}
                title={option.label}
                description={option.description}
                disabled={!canInviteOrganizationRole(directory.actorRole, option.id)}
                disabledReason={
                  canInviteOrganizationRole(directory.actorRole, option.id)
                    ? undefined
                    : "Only owners can invite owners and admins."
                }
              />
            ))}
          </ChoiceCards>
        </Field>
        {pickConsoleRole && role === "member" ? (
          <Field label="Console role" group>
            <ChoiceCards
              value={consoleRole}
              onValueChange={(value) => setConsoleRole(value as ConsoleRoleValue)}
              aria-label="Console role"
            >
              {CONSOLE_ROLE_OPTIONS.map((option) => (
                <ChoiceCard
                  key={option.id}
                  value={option.id}
                  title={option.label}
                  description={option.description}
                />
              ))}
              <ChoiceCard value="none" title="None" description="No Console access." />
            </ChoiceCards>
          </Field>
        ) : null}
        {workspaceTotal > 0 ? (
          <Field
            label="Give access as Member to:"
            group
            hint="Everyone also gets a private Personal workspace."
          >
            <div className="flex min-w-0 flex-col gap-3">
              {!complete ? (
                <Toolbar>
                  <ToolbarSearch
                    value={workspaceQuery}
                    onValueChange={setWorkspaceQuery}
                    placeholder="Search workspaces"
                    aria-label="Search workspaces to give access to"
                  />
                </Toolbar>
              ) : null}
              {!complete && pickable.loading && workspaces.length === 0 ? (
                <ListRowSkeleton count={2} />
              ) : null}
              {!complete && !pickable.loading && workspaces.length === 0 ? (
                <p className="text-sm text-fg-muted">No workspaces match.</p>
              ) : null}
              {workspaces.map((workspace) => (
                <CheckboxField
                  key={workspace.id}
                  label={workspace.name}
                  checked={workspaceIds.includes(workspace.id)}
                  onCheckedChange={(checked) =>
                    setWorkspaceIds((current) =>
                      checked
                        ? [...new Set([...current, workspace.id])]
                        : current.filter((each) => each !== workspace.id),
                    )
                  }
                />
              ))}
              {!complete && !pickable.loading && !pickable.complete ? (
                <div>
                  <RowButton
                    disabled={pickable.loadingMore}
                    onClick={() => void pickable.loadMore().catch(() => undefined)}
                  >
                    {pickable.loadingMore ? "Loading…" : "Show more workspaces"}
                  </RowButton>
                </div>
              ) : null}
            </div>
          </Field>
        ) : null}
      </FieldStack>
    </ModelsFormPage>
  );
}

/* ----------------------------------------------------------- confirmations */

function PeopleConfirm({
  confirm,
  onClose,
  onRemoved,
}: {
  confirm: Confirm | null;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const directory = useOrganizationDirectory();
  const organizationName = directory.overview.value?.organization.name ?? "the organization";
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  if (confirm?.kind === "suspend") {
    const member = confirm.member;
    const name = memberName(member);
    const first = firstName(name);
    const previewed = member.sharedWorkspaceAccess.map((access) => access.workspaceName);
    const unnamed = Math.max(member.sharedWorkspaceCount ?? 0, previewed.length) - previewed.length;
    const names = unnamed > 0 ? [...previewed, `${unnamed} more`] : previewed;
    return (
      <DestructiveConfirm
        open
        onOpenChange={onOpenChange}
        title={`Suspend ${name}?`}
        consequences={[
          `${first} can't sign in to ${organizationName} until you restore their access.`,
          names.length > 0
            ? `Their access to ${joinNames(names)} is removed. Restoring doesn't bring it back.`
            : "They have no shared workspaces right now.",
          "Their unfinished work is stopped. Their Personal workspace is kept.",
          "Schedules they own stop running and pause themselves. Each one says why on its Automations page.",
        ]}
        confirmLabel="Suspend"
        pendingLabel="Suspending…"
        onConfirm={async () => {
          await directory.transitionMember(member, "suspend");
          toast.success(`Suspended ${name}`, {
            description: "Their workspace access was removed.",
          });
        }}
      />
    );
  }
  if (confirm?.kind === "remove") {
    const member = confirm.member;
    const name = memberName(member);
    const first = firstName(name);
    const count = Math.max(member.sharedWorkspaceCount ?? 0, member.sharedWorkspaceAccess.length);
    return (
      <DestructiveConfirm
        open
        onOpenChange={onOpenChange}
        variant="type-to-confirm"
        confirmText={name}
        confirmPlaceholder="Type the name"
        title={`Remove ${name} from ${organizationName}?`}
        consequences={[
          count > 0
            ? `${first} loses access to ${organizationName} and ${count} shared ${count === 1 ? "workspace" : "workspaces"} right away.`
            : `${first} loses access to ${organizationName} right away.`,
          "Their unfinished work is stopped. Their personal data is kept for as long as your retention policy says.",
          "Schedules they own stop running for good. Each one says why on its Automations page, where people there can set it up again as theirs.",
          `${first} can never be invited to ${organizationName} again.`,
        ]}
        confirmLabel="Remove from organization"
        pendingLabel="Removing…"
        onConfirm={async () => {
          await directory.transitionMember(member, "offboard");
          toast.success(`Removed ${name} from ${organizationName}`);
          onRemoved();
        }}
      />
    );
  }
  if (confirm?.kind === "revoke") {
    const invitation = confirm.invitation;
    return (
      <DestructiveConfirm
        open
        onOpenChange={onOpenChange}
        title={`Revoke the invitation to ${invitation.targetEmail}?`}
        consequences={[
          "The link in their email stops working right away.",
          "You can invite them again later.",
        ]}
        confirmLabel="Revoke invitation"
        pendingLabel="Revoking…"
        onConfirm={async () => {
          await directory.revokeInvitation(invitation);
          toast.success(`Revoked the invitation to ${invitation.targetEmail}`);
          onRemoved();
        }}
      />
    );
  }
  return null;
}
