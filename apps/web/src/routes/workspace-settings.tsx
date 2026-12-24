// Workspace settings pages, rendered inside the settings shell
// (components/settings/workspace-settings-shell.tsx): General, Access,
// API keys and Developer. Models lives in Organization settings (a
// workspace's Models URL redirects there), as does the org/billing console.
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { t } from "@opengeni/react/app/lib/console-text";
import { inferenceFeatureRestriction } from "@opengeni/react";
import { NativeIdentityLinkAccounts } from "@/routes/identity-link";
import { Link, useNavigate } from "@tanstack/react-router";
import { PencilIcon, Trash2Icon, UserIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import { toast } from "sonner";
import { resolveWorkspaceBusySend } from "@opengeni/contracts";

import { AutoArchiveRow } from "@/components/settings/auto-archive-row";
import { AgentActivityRow } from "@/components/settings/agent-activity";
import { interfaceListsSettingsSection } from "@/components/rail/workspace-nav-data";
import { MeetingDefaultsSection } from "@/components/meetings/meeting-defaults-section";
import { VideoGenerationPreferenceRow } from "@/components/video-generation-settings";
import { ConnectedAppsDefaultRow } from "@/components/workspace-capability-defaults";
import { DefaultMachineRow, MyDefaultMachineRow } from "@/components/settings/default-machine-row";
import { DefaultSandboxEnvironmentRow } from "@/components/settings/default-sandbox-environment-row";
import { WorkspaceSandboxImageRow } from "@/components/workspace-sandbox-image-row";
import {
  WorkspaceSettingsContent,
  type WorkspaceSettingsSection,
} from "@/components/settings/workspace-settings-shell";
import {
  useOrganizationWorkspaceAdministration,
  type OrganizationWorkspaceAdministration,
} from "@/components/settings/organization-workspace-administration";
import { VoiceInputPreferenceRow } from "@opengeni/react/app/components/transcription-settings";
import { Button } from "@opengeni/react/ui/button";
import { DetailPage } from "@opengeni/react/ui/detail-page";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { CopyField } from "@opengeni/react/ui/copy-field";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import {
  DisabledReasonTooltip,
  SettingNavRow,
  SettingRow,
  SettingRowSkeleton,
} from "@opengeni/react/ui/setting-row";
import { workspaceAgentDefaultsSummary } from "@/lib/agent-defaults-summary";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { Notice } from "@opengeni/react/ui/notice";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { useAppContext } from "@opengeni/react/app/app-context";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { inboxStoreFor } from "@opengeni/react/app/lib/inbox";
import { Switch } from "@opengeni/react/ui/switch";
import { accessSearchOf, accessViewOf, type AccessSearch } from "@/lib/access-route";
import { orgLabel } from "@opengeni/react/app/lib/org";
import { useOrganizationName } from "@/lib/use-organization-name";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";
import {
  completeWorkspaceDeletionFollowUp,
  deleteOrganizationWorkspaceWithReconciliation,
} from "@opengeni/react/app/lib/workspace-deletion";
import {
  canChangeOwnWorkspaceAccess,
  canContributeWorkspaceContent,
  canManageWorkspaceMembers,
  canManageWorkspaceSettings,
  hasWorkspacePermission,
} from "@opengeni/react/app/lib/permissions";
import { WorkspaceApiKeysPage } from "./workspace-api-keys";
import type { DeveloperLocation } from "@/lib/developer-route";
import type { CloudIdentityCloud } from "@/lib/cloud-identities-route";
import { openSettingsDestination } from "@/lib/open-settings-destination";
import { canAdministerOrganization } from "@opengeni/react/app/lib/workspaces";
import { OrganizationManagedWorkspaceAccess } from "./workspace-managed-access";

export function WorkspaceSettingsRoute({
  workspaceId,
  section,
  generalView,
  apiKey,
  developer,
  access,
  cloud,
  cloudIdentity,
}: {
  workspaceId: string;
  section: WorkspaceSettingsSection;
  /** Settings > Cloud identities: the cloud whose page is open. */
  cloud?: CloudIdentityCloud | undefined;
  /** Settings > Cloud identities: the identity whose page is open, or "new". */
  cloudIdentity?: string | undefined;
  /** Settings > General: the Agent defaults or Meetings page, when open. */
  generalView?: "agent-defaults" | "meetings" | undefined;
  /** Settings > Developer: the webhook or provider page, or form, that is open. */
  developer?: DeveloperLocation | undefined;
  /** Settings > API keys: `new` or the key whose page is open. */
  apiKey?: string | undefined;
  /** Settings > Access: Add people or one person's custom permissions. */
  access?: AccessSearch | undefined;
}) {
  const context = useAppContext();
  const administration = useOrganizationWorkspaceAdministration();
  const activeWorkspace = context.workspaces.some((workspace) => workspace.id === workspaceId);
  if (!activeWorkspace && administration) {
    return (
      <OrganizationManagedWorkspaceSettings
        section={section}
        administration={administration}
        access={access}
      />
    );
  }
  return (
    <OperationalWorkspaceSettingsRoute
      workspaceId={workspaceId}
      section={section}
      generalView={generalView}
      apiKey={apiKey}
      developer={developer}
      access={access}
      cloud={cloud}
      cloudIdentity={cloudIdentity}
    />
  );
}

/** Keeps Settings > Access sub-pages in the URL, so Back and reload land on them. */
function useAccessNavigation(workspaceId: string, access: AccessSearch | undefined) {
  const navigate = useNavigate();
  return {
    view: accessViewOf(access ?? {}),
    onViewChange: (next: ReturnType<typeof accessViewOf>) =>
      void navigate({
        to: "/workspaces/$workspaceId/settings",
        params: { workspaceId },
        search: { section: "access", ...accessSearchOf(next) },
      }),
  };
}

function OperationalWorkspaceSettingsRoute({
  workspaceId,
  section,
  generalView,
  apiKey,
  developer,
  access,
  cloud,
  cloudIdentity,
}: {
  workspaceId: string;
  section: WorkspaceSettingsSection;
  generalView?: "agent-defaults" | "meetings" | undefined;
  apiKey?: string | undefined;
  developer?: DeveloperLocation | undefined;
  access?: AccessSearch | undefined;
  cloud?: CloudIdentityCloud | undefined;
  cloudIdentity?: string | undefined;
}) {
  const context = useAppContext();
  const navigate = useNavigate();
  const accessNavigation = useAccessNavigation(workspaceId, access);
  const activeWorkspace =
    context.workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
  const accountId = activeWorkspace?.accountId ?? "";
  const organizationRole =
    context.accessContext.accountGrants.find((grant) => grant.accountId === accountId)?.role ??
    null;
  const administersOrganization =
    (context.clientConfig.auth.mode === "managedSession" ||
      context.clientConfig.productAccessMode === "local") &&
    (organizationRole === "owner" || organizationRole === "admin");
  // The real name when known (an admin reads it from the organization overview).
  const organizationName = useOrganizationName(accountId, administersOrganization);
  const organizationLabel = accountId
    ? (organizationName ?? orgLabel(t, accountId, context.accessContext.accountGrants))
    : "Organization";
  const personal = isPersonalWorkspace(activeWorkspace, context.managedSelfContext);
  const canManageSettings = canManageWorkspaceSettings(
    context.accessContext,
    activeWorkspace,
    context.managedSelfContext,
  );
  const canManageMembers = canManageWorkspaceMembers(
    context.accessContext,
    activeWorkspace,
    context.clientConfig.auth.mode === "managedSession",
  );
  const changesOwnAccess = canChangeOwnWorkspaceAccess(
    context.accessContext,
    activeWorkspace,
    context.clientConfig.auth.mode === "managedSession",
  );
  const canAdministerWorkspace = hasWorkspacePermission(
    context.accessContext,
    workspaceId,
    "workspace:admin",
  );
  // Connections change on Organization > Models now; General reads them fresh on open.
  const gatewayRevision = 0;
  // The organization integration routes' rule: an administrator in a managed or
  // single-user session.
  const canManageOrganizationIntegrations =
    administersOrganization &&
    canAdministerOrganization({
      accessContext: context.accessContext,
      clientConfig: context.clientConfig,
      accountId,
    });

  return (
    <WorkspaceSettingsContent>
      {section === "general" && generalView === "agent-defaults" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading agent defaults" />}>
          <LazySessionDefaultsPage
            key={workspaceId}
            workspaceId={workspaceId}
            canManage={canManageSettings}
            onClose={() =>
              void navigate({
                to: "/workspaces/$workspaceId/settings",
                params: { workspaceId },
                search: { section: "general" },
              })
            }
          />
        </Suspense>
      ) : section === "general" && generalView === "meetings" ? (
        <DetailPage
          back={{
            label: "General",
            onClick: () =>
              void navigate({
                to: "/workspaces/$workspaceId/settings",
                params: { workspaceId },
                search: { section: "general" },
              }),
          }}
          className={FLUSH_DETAIL_PAGE_CLASS}
        >
          <MeetingDefaultsSection
            workspaceId={workspaceId}
            personal={personal}
            canManage={canManageSettings}
            onConnectModels={
              administersOrganization
                ? () =>
                    void navigate({
                      to: "/workspaces/$workspaceId/organization",
                      params: { workspaceId },
                      search: { section: "models", workspace: workspaceId },
                    })
                : undefined
            }
          />
        </DetailPage>
      ) : section === "general" ? (
        <WorkspaceGeneralSettings
          workspaceId={workspaceId}
          organizationLabel={organizationLabel}
          personal={personal}
          canManageSettings={canManageSettings}
          canAddAccounts={administersOrganization}
          gatewayRevision={gatewayRevision}
        />
      ) : null}

      {section === "access" ? (
        personal ? (
          <PersonalWorkspaceNotice organizationLabel={organizationLabel} />
        ) : (
          <Suspense fallback={<SettingsRowsFallback label="Loading people" />}>
            <LazyMembersSection
              workspaceId={workspaceId}
              canManage={canManageMembers}
              changesOwnAccess={changesOwnAccess}
              {...accessNavigation}
            />
          </Suspense>
        )
      ) : null}

      {section === "learning" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading agent learning" />}>
          <LazyAgentLearningSettingsPage key={workspaceId} workspaceId={workspaceId} />
        </Suspense>
      ) : null}

      {section === "usage" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading usage" />}>
          <LazyWorkspaceUsagePage
            key={workspaceId}
            workspaceId={workspaceId}
            workspaceName={activeWorkspace?.name ?? "this workspace"}
            organizationId={accountId}
            personalOrganizationLabel={personal ? organizationLabel : undefined}
          />
        </Suspense>
      ) : null}

      {section === "api-keys" ? (
        <WorkspaceApiKeysPage key={workspaceId} workspaceId={workspaceId} keyParam={apiKey} />
      ) : null}

      {section === "available" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading what's available here" />}>
          <LazyAvailableHere
            key={workspaceId}
            client={context.client}
            workspaceId={workspaceId}
            workspaceName={activeWorkspace?.name ?? "this workspace"}
            organizationName={organizationLabel}
            personal={personal}
            canOpenModels={personal || canAdministerWorkspace || administersOrganization}
            onOpen={(destination) => openSettingsDestination(navigate, workspaceId, destination)}
          />
        </Suspense>
      ) : null}

      {section === "preferences" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading preferences" />}>
          <LazyPreferencesPage key={workspaceId} workspaceId={workspaceId} />
        </Suspense>
      ) : null}

      {section === "mine" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading your things" />}>
          <LazyMyThings key={workspaceId} client={context.client} workspaceId={workspaceId} />
        </Suspense>
      ) : null}

      {section === "cloud" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading cloud identities" />}>
          <LazyCloudIdentitiesSettings
            key={workspaceId}
            client={context.client}
            workspaceId={workspaceId}
            cloud={cloud}
            identity={cloudIdentity}
            onOpen={(next, identity) =>
              void navigate({
                to: "/workspaces/$workspaceId/settings",
                params: { workspaceId },
                search: {
                  section: "cloud",
                  ...(next ? { cloud: next } : {}),
                  ...(next && identity ? { identity } : {}),
                },
              })
            }
          />
        </Suspense>
      ) : null}

      {section === "developer" ? (
        <Suspense fallback={<SettingsRowsFallback label="Loading developer settings" />}>
          <LazyWorkspaceDeveloperSettings
            client={context.client}
            workspaceId={workspaceId}
            canManage={canAdministerWorkspace}
            personal={personal}
            location={developer}
            onNavigate={(next) =>
              void navigate({
                to: "/workspaces/$workspaceId/settings",
                params: { workspaceId },
                search: { section: "developer", ...next },
              })
            }
            onOpenOrganizationSettings={
              canManageOrganizationIntegrations
                ? () =>
                    void navigate({
                      to: "/workspaces/$workspaceId/organization",
                      params: { workspaceId },
                      search: { section: "developer" },
                    })
                : undefined
            }
          />
        </Suspense>
      ) : null}
    </WorkspaceSettingsContent>
  );
}

/* ----------------------------------------------------------------------------
   General: the workspace, agent activity, new session defaults, delete.
   -------------------------------------------------------------------------- */

function WorkspaceGeneralSettings({
  workspaceId,
  organizationLabel,
  personal,
  canManageSettings,
  canAddAccounts,
  gatewayRevision,
}: {
  workspaceId: string;
  organizationLabel: string;
  personal: boolean;
  canManageSettings: boolean;
  /** Organization owners and admins: the only people who add model accounts. */
  canAddAccounts: boolean;
  gatewayRevision: number;
}) {
  const context = useAppContext();
  const allSettings = !useSimplifiedInterface().simplified;
  const { captureWorkspaceInvocation, ownsWorkspaceInvocation } = context;
  const navigate = useNavigate();
  const activeWorkspace =
    context.workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
  const accountId = activeWorkspace?.accountId ?? "";
  const canAdminister = hasWorkspacePermission(
    context.accessContext,
    workspaceId,
    "workspace:admin",
  );
  // Anyone who can start chats in a shared workspace renames it; a Personal
  // workspace is renamed by whoever manages its settings: its owner, acting as
  // themselves. Mirrors PATCH /v1/workspaces/:id.
  const canRename = personal
    ? canManageSettings
    : canContributeWorkspaceContent(
        context.accessContext,
        activeWorkspace,
        context.managedSelfContext,
      );
  const canDeleteWorkspace = canAdminister;
  // Deleting the account's only workspace is refused server-side; disable the
  // affordance when this is the only workspace in the active account.
  const isOnlyWorkspaceInAccount =
    context.workspaces.filter((workspace) => workspace.accountId === accountId).length <= 1;
  const organizationSettingsWorkspaceId = accountId ? workspaceId : undefined;
  const [renaming, setRenaming] = useState(false);

  async function rename(name: string): Promise<boolean> {
    if (name === activeWorkspace?.name) return true;
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const renamed = await context.renameWorkspace(workspaceId, name);
    if (!renamed || !ownsWorkspaceInvocation(workspaceId, acceptedTransition)) return false;
    toast.success(`Renamed to ${renamed.name}`);
    return true;
  }

  async function deleteWorkspace(): Promise<boolean> {
    const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    // Pick where to land BEFORE the cache drops this workspace.
    const remaining = context.workspaces.filter((workspace) => workspace.id !== workspaceId);
    const next =
      remaining.find((workspace) => workspace.accountId === accountId) ?? remaining[0] ?? null;
    const deleted = await context.deleteWorkspace(workspaceId);
    if (!deleted) {
      return false;
    }
    if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) return false;
    context.resetSessionView();
    if (next) {
      await navigate({
        to: "/workspaces/$workspaceId/sessions",
        params: { workspaceId: next.id },
        replace: true,
      });
    } else {
      await navigate({ to: "/", replace: true });
    }
    return true;
  }

  if (!activeWorkspace) return <SettingsRowsFallback label="Loading settings" />;

  return (
    <SectionStack>
      <Section title="Details">
        <SettingRow
          label="Name"
          description={<RowValue>{activeWorkspace.name}</RowValue>}
          control={
            // In a Personal workspace only its owner could ever rename it, so
            // anyone else gets no button that could only say it isn't allowed.
            personal && !canRename ? undefined : (
              <DisabledReasonTooltip
                reason={
                  canRename
                    ? undefined
                    : "Only people who can start chats here, acting as themselves, can rename it."
                }
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-disabled={canRename ? undefined : "true"}
                  aria-label={`Rename workspace ${activeWorkspace.name}`}
                  onClick={() => {
                    if (canRename) setRenaming(true);
                  }}
                  className={canRename ? "pointer-coarse:h-11" : "opacity-50 pointer-coarse:h-11"}
                >
                  <PencilIcon aria-hidden="true" />
                  Rename
                </Button>
              </DisabledReasonTooltip>
            )
          }
        />
        <SettingRow
          label="Type"
          description={
            <RowValue>
              {personal ? "Personal · only you" : "Shared"} ·{" "}
              {organizationSettingsWorkspaceId ? (
                <Link
                  to="/workspaces/$workspaceId/organization"
                  params={{ workspaceId: organizationSettingsWorkspaceId }}
                  className="og-link"
                >
                  {organizationLabel}
                </Link>
              ) : (
                organizationLabel
              )}
            </RowValue>
          }
        />
        {/* The workspace ID lives on Developer, next to the API keys that need it.
            Without a Developer page (Personal workspaces, simplified interface),
            General is its one place. */}
        {personal || !interfaceListsSettingsSection(!allSettings, "developer") ? (
          <SettingRow
            label="Workspace ID"
            description={
              <span className="mt-0.5 flex min-w-0">
                <CopyField value={workspaceId} label="workspace ID" truncate="middle" />
              </span>
            }
          />
        ) : null}
      </Section>
      <RenameWorkspaceDialog
        open={renaming}
        onOpenChange={setRenaming}
        name={activeWorkspace.name}
        onRename={rename}
      />

      <Section title="Agent activity">
        <AgentActivityRow
          key={workspaceId}
          control={activeWorkspace.inferenceControl}
          canManage={canManageSettings}
          onControl={async (action) => {
            await context.setWorkspaceInferenceControl(workspaceId, action);
          }}
          onRefresh={() => context.refreshWorkspace(workspaceId)}
          onTimer={async (request, expectedRevision) => {
            const accepted = context.captureWorkspaceInvocation(workspaceId);
            if (!accepted) return;
            await context.client.setWorkspacePauseTimer(workspaceId, {
              ...request,
              expectedRevision,
              clientEventId: crypto.randomUUID(),
            });
            if (context.ownsWorkspaceInvocation(workspaceId, accepted))
              await context.refreshWorkspace(workspaceId);
          }}
        />
      </Section>

      {/* The simplified interface keeps this page to the workspace itself: its name,
          whether agents are running, and deleting it. How chats, meetings and
          new sessions behave stays at the defaults ("Show all features" in
          the account menu brings these back). */}
      {allSettings ? (
        <>
          <Section title="Chats">
            <BusySendPreferenceRow workspaceId={workspaceId} canManage={canManageSettings} />
            <DecisionCardsPreferenceRow workspaceId={workspaceId} canManage={canManageSettings} />
            <AutoArchiveRow workspaceId={workspaceId} canManage={canManageSettings} />
          </Section>

          <Section title="Meetings">
            <SettingNavRow
              label="Meeting defaults"
              description="Defaults for new meetings, and how long meetings are kept."
              onOpen={() =>
                void navigate({
                  to: "/workspaces/$workspaceId/settings",
                  params: { workspaceId },
                  search: { section: "general", view: "meetings" },
                })
              }
            />
          </Section>

          <Section
            title="New session defaults"
            description="Applied when someone starts a new session in this workspace."
          >
            <SettingNavRow
              label="Agent"
              description="What agents can do and who they are."
              value={workspaceAgentDefaultsSummary(
                activeWorkspace.settings,
                context.clientConfig.agentConfig,
              )}
              onOpen={() =>
                void navigate({
                  to: "/workspaces/$workspaceId/settings",
                  params: { workspaceId },
                  search: { section: "general", view: "agent-defaults" },
                })
              }
            />
            <DefaultMachineRow workspaceId={workspaceId} />
            <MyDefaultMachineRow workspaceId={workspaceId} />
            <DefaultSandboxEnvironmentRow workspaceId={workspaceId} />
            <VoiceInputPreferenceRow workspaceId={workspaceId} canManage={canManageSettings} />
            <VideoGenerationPreferenceRow
              workspaceId={workspaceId}
              canManage={canManageSettings}
              refreshKey={gatewayRevision}
              onConnectGateway={
                canAddAccounts
                  ? () =>
                      void navigate({
                        to: "/workspaces/$workspaceId/organization",
                        params: { workspaceId },
                        search: {
                          section: "models",
                          workspace: workspaceId,
                          view: "connect:vercel",
                        },
                      })
                  : undefined
              }
            />
            <WorkspaceSandboxImageRow
              client={context.client}
              workspaceId={workspaceId}
              canManage={canAdminister}
            />
            <CodeSearchPreferenceRow workspaceId={workspaceId} canManage={canManageSettings} />
            <ConnectedAppsDefaultRow workspaceId={workspaceId} canManage={canManageSettings} />
          </Section>

          <NativeIdentityLinkAccounts workspaceId={workspaceId} />
        </>
      ) : null}

      {/* A personal workspace belongs to its person's membership and is never
          deleted from here, so its settings show no delete section at all. */}
      {personal ? null : (
        <DangerZone
          workspaceName={activeWorkspace.name}
          canDelete={canDeleteWorkspace}
          isOnlyWorkspaceInAccount={isOnlyWorkspaceInAccount}
          onDelete={deleteWorkspace}
        />
      )}
    </SectionStack>
  );
}

/** A row's current value, in the description slot: 14px, full strength. */
function RowValue({ children }: { children: React.ReactNode }) {
  return <span className="mt-0.5 block text-sm leading-5 break-words text-fg">{children}</span>;
}

function SettingsRowsFallback({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label}>
      <SettingRowSkeleton />
      <SettingRowSkeleton />
      <SettingRowSkeleton />
    </div>
  );
}

const NAME_MAX = 120;

function RenameWorkspaceDialog({
  open,
  onOpenChange,
  name,
  onRename,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  /** Resolves false when the rename didn't happen (the context already told the user why). */
  onRename: (name: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string>();
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setValue(name);
          setError(undefined);
        }
        onOpenChange(next);
      }}
      size="sm"
      title="Rename workspace"
      description="Everyone with access sees the new name."
      submitLabel="Save name"
      pendingLabel="Saving…"
      onSubmit={async () => {
        const trimmed = value.trim();
        if (!trimmed) {
          setError("Name the workspace.");
          return false;
        }
        if (trimmed.length > NAME_MAX) {
          setError(`Use ${NAME_MAX} characters or fewer.`);
          return false;
        }
        return await onRename(trimmed);
      }}
    >
      <FieldStack>
        <Field
          label="Name"
          error={error}
          hint="Shown in the workspace switcher, invitations and Slack."
        >
          <TextInput
            value={value}
            maxLength={NAME_MAX}
            onChange={(event) => {
              setValue(event.target.value);
              setError(undefined);
            }}
            placeholder="Workspace name"
            suppressAutofill
          />
        </Field>
      </FieldStack>
    </FormDialog>
  );
}

/**
 * What Send does while the agent is working, for everyone in this workspace's
 * console. Steer suits people who should not need to know the difference:
 * the agent reads the message as soon as it can, usually within seconds,
 * instead of after the whole turn. The other choice stays beside Send while
 * the agent works (and on
 * Cmd/Ctrl+Enter), so it is one tap away on phones too.
 */
function BusySendPreferenceRow({
  workspaceId,
  canManage,
}: {
  workspaceId: string;
  canManage: boolean;
}) {
  const context = useAppContext();
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const value = resolveWorkspaceBusySend(workspace?.settings);
  const [saving, setSaving] = useState(false);

  async function choose(next: "queue" | "steer") {
    if (next === value) return;
    const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    setSaving(true);
    try {
      const updated = await context.updateWorkspaceSettings(workspaceId, { busySend: next });
      if (updated && context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        toast.success(
          next === "steer" ? "Send steers a working agent" : "Send queues behind a working agent",
        );
      }
    } catch {
      if (context.ownsWorkspaceInvocation(workspaceId, acceptedTransition))
        toast.error("Couldn't update what Send does");
    } finally {
      setSaving(false);
    }
  }

  const reason = canManage ? undefined : "Only workspace admins can change this.";
  return (
    <SettingRow
      label="Send while the agent works"
      description={
        value === "steer"
          ? "Steer: the agent reads your message as soon as it can, usually within seconds. A reply it is writing stops, and it answers with your message in mind. Running tools aren't cut off. Queue is next to Send while it works."
          : "Queue: your message runs after the agent finishes its current work. Steer is next to Send while it works."
      }
      controlWidth="auto"
      control={
        <SegmentedControl
          size="sm"
          value={value}
          onValueChange={(next) => void choose(next as "queue" | "steer")}
          options={[
            { value: "queue", label: "Queue" },
            { value: "steer", label: "Steer" },
          ].map((option) => ({
            ...option,
            disabled: saving || !canManage,
            ...(reason ? { disabledReason: reason } : {}),
          }))}
        />
      }
    />
  );
}

/**
 * Decision cards (docs/decision-cards.md): agents put what they need a person
 * for on cards in that person's Inbox. Off hides its cards and keeps them.
 */
export function DecisionCardsPreferenceRow({
  workspaceId,
  canManage,
}: {
  workspaceId: string;
  canManage: boolean;
}) {
  const context = useAppContext();
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const [saving, setSaving] = useState(false);
  const { cards } = inboxStoreFor(context);

  async function change(on: boolean) {
    const accepted = context.captureWorkspaceInvocation(workspaceId);
    if (!accepted) return;
    setSaving(true);
    try {
      const updated = await context.updateWorkspaceSettings(workspaceId, {
        decisionCardsEnabled: on,
      });
      // The Inbox becomes the stack, or the list again, at once.
      if (updated) void cards?.read(true);
    } catch (error) {
      if (context.ownsWorkspaceInvocation(workspaceId, accepted))
        toast.error(userErrorText(error, "Couldn't save that. Try again."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingRow
      label="Decision cards"
      description="Agents put what they need from you on cards in your Inbox, the most important first. Each says what happens if you wait. Answer with a tap, a swipe or a few words."
      control={
        <Switch
          checked={workspace?.settings?.decisionCardsEnabled === true}
          pending={saving}
          disabled={!canManage}
          {...(canManage ? {} : { disabledReason: "Only workspace admins can change this." })}
          onCheckedChange={(checked) => void change(checked)}
        />
      }
    />
  );
}

/**
 * Jev-backed code_search agent tool. Shown only when the deployment offers it.
 * "Default" follows the deployment (which may give the tool to half of all
 * sessions during an experiment). Each session keeps the choice it was created
 * with, so its cached prompt stays stable; Off also pauses the tool in running
 * sessions until it is switched back.
 */
export function CodeSearchPreferenceRow({
  workspaceId,
  canManage,
}: {
  workspaceId: string;
  canManage: boolean;
}) {
  const context = useAppContext();
  const capability = context.clientConfig.codeSearch;
  // EU-only without an EU decision model: the server reports code search
  // unavailable and `region_restricted`; shown, switched off. No route at all
  // (no reason): not shown.
  const regionRestricted = inferenceFeatureRestriction(t, context.clientConfig, "code_search");
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const explicit = workspace?.settings?.codeSearchEnabled;
  const value = regionRestricted
    ? "off"
    : explicit === true
      ? "on"
      : explicit === false
        ? "off"
        : "default";
  const [saving, setSaving] = useState(false);
  if (capability?.available !== true && regionRestricted === null) return null;
  const defaultPhrase =
    capability?.workspaceDefault === "on"
      ? "Default turns it on"
      : capability?.workspaceDefault === "split"
        ? "Default gives it to half of new sessions"
        : "Default leaves it off";

  async function choose(next: "default" | "on" | "off") {
    if (next === value) return;
    const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    setSaving(true);
    try {
      const updated = await context.updateWorkspaceSettings(workspaceId, {
        codeSearchEnabled: next === "default" ? null : next === "on",
      });
      if (updated && context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        toast.success("Fast code search saved");
      }
    } catch {
      if (context.ownsWorkspaceInvocation(workspaceId, acceptedTransition))
        toast.error("Couldn't update fast code search");
    } finally {
      setSaving(false);
    }
  }

  // The description already says "Not supported in EU".
  const reason =
    regionRestricted || canManage ? undefined : "Only workspace admins can change this.";
  return (
    <SettingRow
      label="Fast code search"
      description={
        regionRestricted
          ? `Agents find code in one step. ${regionRestricted}.`
          : `Agents find code in one step. ${defaultPhrase}; Off also pauses it in running sessions.`
      }
      controlWidth="auto"
      control={
        <SegmentedControl
          size="sm"
          value={value}
          onValueChange={(next) => void choose(next as "default" | "on" | "off")}
          options={[
            { value: "default", label: "Default" },
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ].map((option) => ({
            ...option,
            disabled: saving || !canManage || regionRestricted !== null,
            ...(reason ? { disabledReason: reason } : {}),
          }))}
        />
      }
    />
  );
}

/* ----------------------------------------------------------------------------
   Delete workspace: the last section of General.
   -------------------------------------------------------------------------- */

/** Delete workspace: a quiet last section that confirms with the typed name. */
export function DangerZone(props: {
  workspaceName: string;
  canDelete: boolean;
  isOnlyWorkspaceInAccount: boolean;
  onDelete: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const deleteInFlight = useRef(false);

  const disabledReason = !props.canDelete
    ? "Only workspace admins can delete this workspace."
    : props.isOnlyWorkspaceInAccount
      ? "You can't delete an organization's only workspace. Create another one first."
      : null;

  async function confirmDelete(): Promise<boolean> {
    if (deleteInFlight.current) return false;
    deleteInFlight.current = true;
    // onDelete surfaces expected mutation errors. Close explicitly on success
    // because a best-effort post-delete navigation can leave this route mounted.
    try {
      const ok = await props.onDelete();
      if (ok) {
        toast.success(`Deleted ${props.workspaceName}`);
        setOpen(false);
      }
      return ok;
    } catch (error) {
      throw new Error(`Couldn't delete the workspace. ${userErrorText(error, "Try again.")}`, {
        cause: error,
      });
    } finally {
      deleteInFlight.current = false;
    }
  }

  return (
    <Section
      title="Delete workspace"
      description={
        disabledReason ??
        `Deletes ${props.workspaceName} for everyone, with its sessions, automations, secrets, knowledge, files and API keys.`
      }
      action={
        // When something blocks the delete, the description says what and who
        // can fix it; a ghosted button next to it would only read as broken.
        disabledReason ? undefined : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setOpen(true)}
            className="text-danger hover:bg-danger/10 hover:text-danger pointer-coarse:h-11"
          >
            <Trash2Icon aria-hidden="true" />
            Delete
          </Button>
        )
      }
    >
      {disabledReason ? null : (
        <DestructiveConfirm
          open={open}
          onOpenChange={(next) => {
            if (!deleteInFlight.current) setOpen(next);
          }}
          variant="type-to-confirm"
          title={`Delete ${props.workspaceName}?`}
          consequences={[
            `Deletes every session, automation, secret, knowledge entry, file and API key in ${props.workspaceName}.`,
            "Everyone loses access to it. Their other workspaces aren't affected.",
            "Running sessions, video generations, background commands and live sandboxes must finish first.",
            "This can't be undone.",
          ]}
          confirmText={props.workspaceName}
          confirmPlaceholder="Workspace name"
          confirmLabel="Delete workspace"
          pendingLabel="Deleting…"
          onConfirm={confirmDelete}
        />
      )}
    </Section>
  );
}

/* ----------------------------------------------------------------------------
   Organization management: an organization admin who manages this workspace
   without access to its content. Name and delete on General, and Access.
   -------------------------------------------------------------------------- */

function OrganizationManagedWorkspaceSettings({
  section,
  administration,
  access,
}: {
  section: WorkspaceSettingsSection;
  administration: OrganizationWorkspaceAdministration;
  access?: AccessSearch | undefined;
}) {
  const context = useAppContext();
  const accessNavigation = useAccessNavigation(administration.workspace.id, access);
  const navigate = useNavigate();
  const { organizationId, overview, workspace, refresh } = administration;
  const [renaming, setRenaming] = useState(false);

  async function rename(nextName: string): Promise<boolean> {
    if (nextName === workspace.name) return true;
    try {
      await context.client.updateOrganizationWorkspace(organizationId, workspace.id, {
        name: nextName,
        expectedUpdatedAt: workspace.updatedAt,
        operationId: crypto.randomUUID(),
      });
      toast.success(`Renamed to ${nextName}`);
      refresh();
      return true;
    } catch (error) {
      throw new Error(`Couldn't rename the workspace. ${userErrorText(error, "Try again.")}`, {
        cause: error,
      });
    }
  }

  async function deleteWorkspace(): Promise<boolean> {
    try {
      const currentOverview = await deleteOrganizationWorkspaceWithReconciliation({
        client: context.client,
        organizationId,
        workspaceId: workspace.id,
      });
      const next =
        currentOverview?.workspaces.find((candidate) => candidate.id !== workspace.id) ?? null;
      const followUp = await completeWorkspaceDeletionFollowUp({
        refreshAccess: async () => await context.revalidatePrincipalAccess(),
        navigate: async () => {
          if (next) {
            await navigate({
              to: "/workspaces/$workspaceId/organization",
              params: { workspaceId: next.id },
              search: { section: "overview" },
              replace: true,
            });
          } else {
            await navigate({ to: "/", replace: true });
          }
        },
      });
      if (followUp.status === "failed") {
        toast.warning("Workspace deleted, but the page may be out of date", {
          description: "Reload to refresh your workspace access.",
        });
      }
      return true;
    } catch (error) {
      toast.error("Couldn't delete the workspace", {
        description: userErrorText(error),
      });
      return false;
    }
  }

  const scopeNotice = (
    <Notice tone="muted" title="You manage this workspace for the organization">
      You can rename it, change who has access and delete it. This doesn't give you access to its
      sessions, files, credentials or integrations.
    </Notice>
  );

  if (section !== "general" && section !== "access") {
    return (
      <WorkspaceSettingsContent>
        <Notice tone="muted" title="Workspace access required">
          Organization administrators can manage the name, access and deletion here without
          receiving access to workspace content.
        </Notice>
      </WorkspaceSettingsContent>
    );
  }

  return (
    <WorkspaceSettingsContent>
      {accessNavigation.view ? null : <div className="mb-6">{scopeNotice}</div>}
      {section === "general" ? (
        <SectionStack>
          <Section title="Details">
            <SettingRow
              label="Name"
              description={<RowValue>{workspace.name}</RowValue>}
              control={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setRenaming(true)}
                  className="pointer-coarse:h-11"
                >
                  <PencilIcon aria-hidden="true" />
                  Rename
                </Button>
              }
            />
            <SettingRow
              label="Type"
              description={<RowValue>Shared · {overview.organization.name}</RowValue>}
            />
            <SettingRow
              label="Workspace ID"
              description={
                <span className="mt-0.5 flex min-w-0">
                  <CopyField value={workspace.id} label="workspace ID" truncate="middle" />
                </span>
              }
            />
          </Section>
          <RenameWorkspaceDialog
            open={renaming}
            onOpenChange={setRenaming}
            name={workspace.name}
            onRename={rename}
          />
          <DangerZone
            workspaceName={workspace.name}
            canDelete
            isOnlyWorkspaceInAccount={false}
            onDelete={deleteWorkspace}
          />
        </SectionStack>
      ) : (
        <OrganizationManagedWorkspaceAccess administration={administration} {...accessNavigation} />
      )}
    </WorkspaceSettingsContent>
  );
}

function PersonalWorkspaceNotice({ organizationLabel }: { organizationLabel: string }) {
  return (
    <Notice tone="muted" icon={<UserIcon />} title="Only you can use your Personal workspace">
      This workspace is your owner-only space inside {organizationLabel}. Organization
      administrators and other members do not gain access to its sessions or content.
    </Notice>
  );
}

const LazySessionDefaultsPage = lazy(async () => {
  const module = await import("@/components/settings/session-defaults-page");
  return { default: module.SessionDefaultsPage };
});

// Usage reads load only on their page, never with the rest of settings.
const LazyPreferencesPage = lazy(async () => {
  const module = await import("@/components/settings/preferences-page");
  return { default: module.PreferencesPage };
});

const LazyAgentLearningSettingsPage = lazy(async () => {
  const module = await import("@/components/settings/agent-learning-page");
  return { default: module.AgentLearningSettingsPage };
});

const LazyWorkspaceUsagePage = lazy(async () => {
  const module = await import("@/components/usage/workspace-usage-page");
  return { default: module.WorkspaceUsagePage };
});

const LazyAvailableHere = lazy(async () => {
  const module = await import("@/components/settings/available-here");
  return { default: module.AvailableHere };
});

const LazyMyThings = lazy(async () => {
  const module = await import("@opengeni/react/app/components/my-things");
  return { default: module.MyThings };
});

const LazyWorkspaceDeveloperSettings = lazy(async () => {
  const module = await import("@/components/workspace-developer-settings");
  return { default: module.WorkspaceDeveloperSettings };
});

const LazyCloudIdentitiesSettings = lazy(async () => {
  const module = await import("@/components/settings/cloud-identities-page");
  return { default: module.CloudIdentitiesSettings };
});

const LazyMembersSection = lazy(async () => {
  const module = await import("./workspace-members-section");
  return { default: module.MembersSection };
});
