// The workspace shell: the Linear-style left rail (brand, org + workspace
// switcher, workspace nav, the session list) plus a slim canvas top strip for
// session-contextual actions around every workspace-scoped route.
import { t } from "@opengeni/react/app/lib/console-text";
import { OpenGeniProvider, SecretsUiProvider, useOpenGeni } from "@opengeni/react";
import type { WorkspaceControlEvent } from "@opengeni/sdk";
import { Link, Outlet, useMatches, useNavigate } from "@tanstack/react-router";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { CircleCheckIcon, LinkIcon } from "lucide-react";
import { toast } from "sonner";

import { LoadingPanel, ProblemPanel } from "@opengeni/react/app/components/common";
import { RailProvider } from "@opengeni/react/app/components/rail/rail-context";
import { ActionsProvider } from "@opengeni/react/app/lib/actions/actions-provider";
import { WorkbenchProvider } from "@opengeni/react/app/lib/workbench";
import { DesktopThisComputerProvider } from "@opengeni/react/app/components/desktop/this-computer";
import { AppShotCoordinator } from "@opengeni/react/app/components/desktop/app-shots";
import { RailShell } from "@/components/rail/rail-shell";
import { webSecretsUi } from "@opengeni/react/app/lib/secrets-ui";
import { workspaceManagementLocation } from "@opengeni/react/app/lib/workspace-management-location";
import { OrganizationWorkspaceAdministrationBoundary } from "@/components/settings/organization-workspace-administration";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@opengeni/react/ui/dialog";
import { WorkspaceTenantBoundary } from "@opengeni/react/app/components/workspace-tenant-boundary";
import { WorkspaceUnavailableRoute } from "@/routes/workspace-unavailable";
import { useAppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { useWorkspaceIntegrations } from "@opengeni/react/app/lib/use-workspace-integrations";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { orgLabel } from "@opengeni/react/app/lib/org";
import { useStreamHealthTelemetry } from "@opengeni/react/app/lib/stream-health";
import { authorizedWorkspaceFromList } from "@opengeni/react/app/lib/workspace-scope-context";
import { useDesktopSettingsShortcut, useRememberPageBeforeSettings } from "@/lib/settings-return";
import {
  updateWorkspaceOwnedState,
  workspaceOwnedValue,
  type WorkspaceOwnedState,
} from "@/lib/workspace-owned-state";
import {
  beginWorkspaceOperationUnlessBlocked,
  type WorkspaceOperationIdentity,
} from "@opengeni/react/app/lib/workspace-transition";
import type { SlackUserLinkAccessRequest } from "@opengeni/react/app/types";

const LazyWorkspaceManagementShell = lazy(() =>
  import("@/components/settings/workspace-settings-shell").then((module) => ({
    default: module.WorkspaceManagementShell,
  })),
);
function WorkspaceManagementShell(props: ComponentProps<typeof LazyWorkspaceManagementShell>) {
  return (
    <Suspense fallback={<LoadingPanel label="Loading settings" />}>
      <LazyWorkspaceManagementShell {...props} />
    </Suspense>
  );
}

type SlackAccessState = {
  request: SlackUserLinkAccessRequest | null;
  error: string | null;
  busy: boolean;
};

function useWorkspaceManagementLocation(workspaceId: string) {
  // The URL can advance while Outlet still renders the outgoing matches.
  // Choose the shell from those same matches, so a pending navigation does not
  // remount the outgoing page inside the other shell (a session inside the
  // settings shell, or settings inside the sessions shell).
  return useMatches({
    select: (matches) => {
      const match = matches.at(-1);
      return match
        ? workspaceManagementLocation(
            match.pathname,
            workspaceId,
            "section" in match.search ? match.search.section : undefined,
          )
        : null;
    },
  });
}

export function workspaceControlEventInvalidatesWorkspace(
  event: Pick<WorkspaceControlEvent, "scope">,
): boolean {
  // Session-scoped controls invalidate session projections through the React
  // provider's live event. The workspace projection changes only for the
  // workspace-wide scope, so refetching it for every descendant pause/resume
  // turns orchestrator traffic into an unnecessary database read storm.
  return event.scope === "workspace";
}

function emptySlackAccessState(): SlackAccessState {
  return { request: null, error: null, busy: false };
}

export function SlackLinkAccessRequiredDescription({
  workspaceName,
  slackAccountLabel = null,
}: {
  workspaceName: string;
  slackAccountLabel?: string | null | undefined;
}) {
  return slackAccountLabel ? (
    <>
      You need access to <strong>{workspaceName}</strong> to connect the Slack account{" "}
      <strong>{slackAccountLabel}</strong>.
    </>
  ) : (
    <>
      You need access to <strong>{workspaceName}</strong> to connect your Slack account.
    </>
  );
}

/**
 * Names the Slack account a link would attach to the signed-in person. A link
 * can come from someone else, so nothing is linked until they confirm it.
 */
export function SlackLinkConfirmationDescription({
  slackAccountLabel,
}: {
  slackAccountLabel: string | null | undefined;
}) {
  return slackAccountLabel ? (
    <>
      Link <strong className="font-medium text-fg">{slackAccountLabel}</strong> to your Opengeni
      account.
    </>
  ) : (
    "Link this Slack account to your Opengeni account."
  );
}

/**
 * Linking a Slack account as an organization member who has no access to the
 * link's workspace: first a confirmation naming the Slack account, then where
 * to go. Linking gives them nothing else, so there is no workspace to open
 * here: Slack is where they continue.
 */
export function SlackLinkPanel({
  linked,
  title,
  description,
  action,
}: {
  linked: boolean;
  title: string;
  description: ReactNode;
  action?: ReactNode;
}) {
  const Icon = linked ? CircleCheckIcon : LinkIcon;
  return (
    <section className="grid flex-1 place-items-center px-4 text-center">
      <div
        role={linked ? "status" : undefined}
        className="w-full max-w-md rounded-lg border border-border bg-surface p-5"
      >
        <Icon
          aria-hidden
          className={`mx-auto mb-3 size-5 ${linked ? "text-status-idle" : "text-fg-muted"}`}
        />
        <h1 className="text-base font-semibold">{title}</h1>
        <p className="mt-2 text-sm leading-5 text-fg-muted">{description}</p>
        {action ? <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div> : null}
      </div>
    </section>
  );
}

/**
 * For someone who can already use the workspace: a link they opened is linked
 * only after they confirm which Slack account it is, since the link may have
 * come from someone else.
 */
export function SlackLinkConfirmDialog({
  request,
  busy,
  error,
  onLink,
  onCancel,
}: {
  request: SlackUserLinkAccessRequest | null;
  busy: boolean;
  error: string | null;
  onLink: () => Promise<void>;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      open={request?.status === "prepared" && request.canLink === true}
      destructive={false}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
      title="Link your Slack account?"
      description={
        <SlackLinkConfirmationDescription slackAccountLabel={request?.slackAccountLabel} />
      }
      confirmLabel="Link account"
      confirmDisabled={busy}
      onConfirm={async () => {
        await onLink();
        // The dialog closes once the request reads as linked.
        return false;
      }}
    >
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}

export const SLACK_LINK_LINKED_TITLE = "Linked.";
export const SLACK_LINK_LINKED_DESCRIPTION = "Go back to Slack and ask again.";

/**
 * After a Slack account is linked, for someone without access to the link's
 * workspace: it stays on screen, since Slack is where they continue.
 */
export function SlackLinkLinkedPanel() {
  return (
    <SlackLinkPanel
      linked
      title={SLACK_LINK_LINKED_TITLE}
      description={SLACK_LINK_LINKED_DESCRIPTION}
    />
  );
}

/** The same outcome for someone in the workspace, over the workspace they're in. */
export function SlackLinkLinkedDialog({ open, onDone }: { open: boolean; onDone: () => void }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onDone();
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <CircleCheckIcon aria-hidden className="size-5 text-status-idle" />
            {SLACK_LINK_LINKED_TITLE}
          </DialogTitle>
          <DialogDescription>{SLACK_LINK_LINKED_DESCRIPTION}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" className="min-h-11" onClick={onDone}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WorkspaceShellRouteContent({
  workspaceId,
  context,
  navigate,
  onAuthorizedShellMount,
  managementLocation = null,
}: {
  workspaceId: string;
  context: AppContextValue;
  navigate: ReturnType<typeof useNavigate>;
  onAuthorizedShellMount?: () => void;
  managementLocation?: ReturnType<typeof workspaceManagementLocation>;
}) {
  const activeWorkspace = authorizedWorkspaceFromList({
    workspaceId,
    workspaces: context.workspaces,
    accessContext: context.accessContext,
  });
  const activeWorkspaceId = activeWorkspace?.id ?? null;
  const {
    captureWorkspaceInvocation,
    clearSlackLinkContinuation,
    client,
    completeSlackLinkContinuation,
    ownsWorkspaceInvocation,
    preparePendingSlackLink,
    revalidatePrincipalAccess,
  } = context;
  const [ownedSlackAccess, setOwnedSlackAccess] = useState<WorkspaceOwnedState<SlackAccessState>>(
    () => ({ workspaceId, value: emptySlackAccessState() }),
  );
  const slackOperationSequence = useRef(0);
  const activeSlackOperation = useRef<WorkspaceOperationIdentity | null>(null);
  const slackMutationBusy = useRef(false);
  if (activeSlackOperation.current?.transition.workspaceId !== workspaceId) {
    activeSlackOperation.current = null;
  }
  const slackAccess = workspaceOwnedValue(ownedSlackAccess, workspaceId, emptySlackAccessState());
  const slackAccessRequest = slackAccess.request;
  const slackAccessError = slackAccess.error;
  const slackAccessBusy = slackAccess.busy;
  const updateSlackAccess = useCallback(
    (ownedWorkspaceId: string, update: (value: SlackAccessState) => SlackAccessState) => {
      setOwnedSlackAccess((current) =>
        updateWorkspaceOwnedState(current, ownedWorkspaceId, update),
      );
    },
    [],
  );
  const beginSlackOperation = useCallback(
    (options?: { polling?: boolean }): WorkspaceOperationIdentity | null => {
      const accepted = captureWorkspaceInvocation(workspaceId);
      if (!accepted) return null;
      const started = beginWorkspaceOperationUnlessBlocked(
        slackOperationSequence.current,
        accepted,
        options?.polling === true && slackMutationBusy.current,
      );
      if (!started) return null;
      slackOperationSequence.current = started.sequence;
      activeSlackOperation.current = started.operation;
      return started.operation;
    },
    [captureWorkspaceInvocation, workspaceId],
  );
  const ownsSlackOperation = useCallback(
    (operation: WorkspaceOperationIdentity): boolean =>
      activeSlackOperation.current?.id === operation.id &&
      ownsWorkspaceInvocation(workspaceId, operation.transition),
    [ownsWorkspaceInvocation, workspaceId],
  );
  const workspaceStateReady = context.workspaceStateOwnerId === workspaceId;

  const hasSlackLinkContinuation = context.slackLinkContinuationWorkspaceId === workspaceId;
  // Kept by the app, so it survives the access revalidation after linking.
  const slackLinked = context.slackLinkLinkedWorkspaceId === workspaceId;
  const hasNarrowSlackFlow =
    hasSlackLinkContinuation ||
    slackLinked ||
    slackAccessRequest !== null ||
    slackAccessError !== null;

  useEffect(() => {
    activeSlackOperation.current = null;
    slackMutationBusy.current = false;
    setOwnedSlackAccess({ workspaceId, value: emptySlackAccessState() });
  }, [context.accessKeyVersion, workspaceId]);

  const completeSlackAccess = useCallback(
    (operation: WorkspaceOperationIdentity): boolean => {
      if (!ownsSlackOperation(operation)) return false;
      if (completeSlackLinkContinuation) completeSlackLinkContinuation(workspaceId);
      else clearSlackLinkContinuation();
      revalidatePrincipalAccess();
      return true;
    },
    [
      clearSlackLinkContinuation,
      completeSlackLinkContinuation,
      ownsSlackOperation,
      revalidatePrincipalAccess,
      workspaceId,
    ],
  );

  const refreshSlackAccess = useCallback(
    async (request: SlackUserLinkAccessRequest, options?: { polling?: boolean }) => {
      const operation = beginSlackOperation(options);
      if (!operation) return null;
      let next: SlackUserLinkAccessRequest;
      try {
        next = await client.getSlackUserLinkAccess(workspaceId, request.id);
      } catch (error) {
        if (ownsSlackOperation(operation)) {
          updateSlackAccess(workspaceId, (current) => ({
            ...current,
            error: userErrorText(error),
          }));
        }
        return null;
      }
      if (!ownsSlackOperation(operation)) return null;
      updateSlackAccess(workspaceId, (current) => ({
        ...current,
        request: next,
      }));
      if (next.status === "completed") {
        completeSlackAccess(operation);
      }
      return next;
    },
    [
      beginSlackOperation,
      client,
      completeSlackAccess,
      ownsSlackOperation,
      updateSlackAccess,
      workspaceId,
    ],
  );

  useEffect(() => {
    if (!hasSlackLinkContinuation) return;
    let disposed = false;
    const operation = beginSlackOperation();
    if (!operation) return;
    updateSlackAccess(workspaceId, (current) => ({ ...current, error: null }));
    void preparePendingSlackLink(workspaceId)
      .then((request) => {
        if (disposed || !request || !ownsSlackOperation(operation)) return;
        updateSlackAccess(workspaceId, (current) => ({ ...current, request }));
        if (request.status === "completed") {
          completeSlackAccess(operation);
        }
      })
      .catch((error) => {
        if (disposed || !ownsSlackOperation(operation)) return;
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          error: userErrorText(error),
        }));
      });
    return () => {
      disposed = true;
      if (activeSlackOperation.current?.id === operation.id) {
        activeSlackOperation.current = null;
      }
    };
  }, [
    beginSlackOperation,
    completeSlackAccess,
    hasSlackLinkContinuation,
    ownsSlackOperation,
    preparePendingSlackLink,
    updateSlackAccess,
    workspaceId,
  ]);

  useEffect(() => {
    if (slackAccessBusy || slackAccessRequest?.status !== "pending") return;
    const interval = window.setInterval(() => {
      void refreshSlackAccess(slackAccessRequest, { polling: true });
    }, 3_000);
    return () => window.clearInterval(interval);
  }, [refreshSlackAccess, slackAccessBusy, slackAccessRequest]);

  async function requestAccess() {
    if (!slackAccessRequest || slackAccessRequest.status !== "prepared") return;
    const operation = beginSlackOperation();
    if (!operation) return;
    slackMutationBusy.current = true;
    updateSlackAccess(workspaceId, (current) => ({ ...current, busy: true }));
    try {
      const request = await client.requestSlackUserLinkWorkspaceAccess(
        workspaceId,
        slackAccessRequest.id,
        {
          expectedVersion: slackAccessRequest.version,
          idempotencyKey: crypto.randomUUID(),
        },
      );
      if (!ownsSlackOperation(operation)) return;
      updateSlackAccess(workspaceId, (current) => ({ ...current, request }));
      toast.success("Access request sent");
    } catch (error) {
      if (ownsSlackOperation(operation)) {
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          error: userErrorText(error),
        }));
      }
    } finally {
      if (ownsSlackOperation(operation)) {
        activeSlackOperation.current = null;
        slackMutationBusy.current = false;
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          busy: false,
        }));
      }
    }
  }

  async function linkSlackAccount() {
    if (!slackAccessRequest || slackAccessRequest.status !== "prepared") return;
    const operation = beginSlackOperation();
    if (!operation) return;
    slackMutationBusy.current = true;
    updateSlackAccess(workspaceId, (current) => ({ ...current, busy: true }));
    try {
      const request = await client.linkSlackUserAsOrganizationMember(
        workspaceId,
        slackAccessRequest.id,
        {
          expectedVersion: slackAccessRequest.version,
          idempotencyKey: crypto.randomUUID(),
        },
      );
      if (!ownsSlackOperation(operation)) return;
      updateSlackAccess(workspaceId, (current) => ({ ...current, request }));
      if (request.status === "completed") {
        completeSlackAccess(operation);
      }
    } catch (error) {
      if (ownsSlackOperation(operation)) {
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          error: userErrorText(error),
        }));
      }
    } finally {
      if (ownsSlackOperation(operation)) {
        activeSlackOperation.current = null;
        slackMutationBusy.current = false;
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          busy: false,
        }));
      }
    }
  }

  /**
   * Cancel the request. In the narrow flow there is no workspace to stay in,
   * so it goes home; someone already in the workspace (`stay`) stays there.
   */
  async function cancelSlackAccess(options?: { stay?: boolean }) {
    if (
      !slackAccessRequest ||
      (slackAccessRequest.status !== "prepared" && slackAccessRequest.status !== "pending")
    ) {
      return;
    }
    const operation = beginSlackOperation();
    if (!operation) return;
    slackMutationBusy.current = true;
    updateSlackAccess(workspaceId, (current) => ({ ...current, busy: true }));
    try {
      await client.cancelSlackUserLinkAccess(workspaceId, slackAccessRequest.id, {
        expectedVersion: slackAccessRequest.version,
        idempotencyKey: crypto.randomUUID(),
      });
      if (!ownsSlackOperation(operation)) return;
      clearSlackLinkContinuation();
      if (!ownsSlackOperation(operation)) return;
      if (options?.stay) {
        updateSlackAccess(workspaceId, () => emptySlackAccessState());
        return;
      }
      await navigate({ to: "/", replace: true });
    } catch (error) {
      if (ownsSlackOperation(operation)) {
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          error: userErrorText(error),
        }));
      }
    } finally {
      if (ownsSlackOperation(operation)) {
        activeSlackOperation.current = null;
        slackMutationBusy.current = false;
        updateSlackAccess(workspaceId, (current) => ({
          ...current,
          busy: false,
        }));
      }
    }
  }

  useWorkspaceIntegrations(context, workspaceId, activeWorkspaceId !== null && workspaceStateReady);

  if (!activeWorkspace && !hasNarrowSlackFlow && managementLocation?.kind === "settings") {
    const unavailable = (
      <WorkspaceUnavailableRoute
        requestedWorkspaceId={workspaceId}
        workspaces={context.workspaces}
        accessContext={context.accessContext}
        suppressAuthorizedFallback={context.invalidSlackLinkQueryWorkspaceId === workspaceId}
      />
    );
    return (
      <OrganizationWorkspaceAdministrationBoundary
        client={context.client}
        accessContext={context.accessContext}
        accessKeyVersion={context.accessKeyVersion}
        workspaceId={workspaceId}
        unavailable={unavailable}
      >
        {(administration) => (
          <WorkspaceManagementShell
            workspaceId={workspaceId}
            workspaceName={administration.workspace.name}
            organizationName={administration.overview.organization.name}
            organizationId={administration.organizationId}
            organizationSettingsWorkspaceId={
              context.workspaces.find(
                (candidate) => candidate.accountId === administration.organizationId,
              )?.id
            }
            organizationManagementOnly
            location={managementLocation}
          >
            <Outlet />
          </WorkspaceManagementShell>
        )}
      </OrganizationWorkspaceAdministrationBoundary>
    );
  }

  if (!activeWorkspace && !hasNarrowSlackFlow) {
    return (
      <WorkspaceUnavailableRoute
        requestedWorkspaceId={workspaceId}
        workspaces={context.workspaces}
        accessContext={context.accessContext}
        suppressAuthorizedFallback={context.invalidSlackLinkQueryWorkspaceId === workspaceId}
      />
    );
  }

  if (!workspaceStateReady) {
    return (
      <WorkspaceTenantBoundary
        workspaceId={workspaceId}
        stateOwnerWorkspaceId={context.workspaceStateOwnerId}
        prepareTransition={context.prepareWorkspaceTransition}
      >
        {null}
      </WorkspaceTenantBoundary>
    );
  }

  if (!activeWorkspace) {
    if (hasNarrowSlackFlow) {
      const workspaceName = slackAccessRequest?.workspaceDisplayName ?? "this workspace";
      const activePendingState =
        slackAccessRequest?.status === "prepared" || slackAccessRequest?.status === "pending";
      const terminalGuidance =
        slackAccessRequest?.status === "denied"
          ? "A workspace administrator denied this request. Request a fresh link from Slack if you still need access."
          : slackAccessRequest?.status === "cancelled"
            ? "This Slack access request was cancelled. Request a fresh link from Slack to try again."
            : "This Slack link is invalid or expired. Request a fresh link from Slack.";
      return (
        <section
          aria-label="Slack workspace access"
          className="flex min-h-full items-center justify-center bg-canvas p-4"
        >
          {slackLinked || (slackAccessRequest?.status === "completed" && !slackAccessError) ? (
            <SlackLinkLinkedPanel />
          ) : !slackAccessRequest && !slackAccessError ? (
            <LoadingPanel label="Checking Slack access" />
          ) : slackAccessRequest?.status === "prepared" && slackAccessRequest.canLink ? (
            <SlackLinkPanel
              linked={false}
              title="Link your Slack account"
              description={
                <SlackLinkConfirmationDescription
                  slackAccountLabel={slackAccessRequest.slackAccountLabel}
                />
              }
              action={
                <>
                  <Button
                    type="button"
                    disabled={slackAccessBusy}
                    onClick={() => void linkSlackAccount()}
                  >
                    Link
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={slackAccessBusy}
                    onClick={() => void cancelSlackAccess()}
                  >
                    Cancel
                  </Button>
                </>
              }
            />
          ) : activePendingState ? (
            <ProblemPanel
              title={
                slackAccessRequest?.status === "pending"
                  ? "Access requested"
                  : "Workspace access required"
              }
              description={
                <SlackLinkAccessRequiredDescription
                  workspaceName={workspaceName}
                  slackAccountLabel={
                    slackAccessRequest?.status === "prepared"
                      ? slackAccessRequest.slackAccountLabel
                      : null
                  }
                />
              }
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {slackAccessRequest?.status === "prepared" ? (
                    <Button
                      type="button"
                      disabled={slackAccessBusy}
                      onClick={() => void requestAccess()}
                    >
                      Request access
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={slackAccessBusy}
                    onClick={() => void cancelSlackAccess()}
                  >
                    Cancel
                  </Button>
                </div>
              }
            />
          ) : (
            <ProblemPanel
              title="Slack link unavailable"
              description={slackAccessError ?? terminalGuidance}
              action={
                <Button asChild type="button" variant="outline">
                  <Link to="/" onClick={context.clearSlackLinkContinuation}>
                    Open default workspace
                  </Link>
                </Button>
              }
            />
          )}
        </section>
      );
    }
    return null;
  }

  return (
    <>
      <SlackLinkConfirmDialog
        request={slackAccessRequest}
        busy={slackAccessBusy}
        error={slackAccessError}
        onLink={linkSlackAccount}
        onCancel={() => void cancelSlackAccess({ stay: true })}
      />
      <SlackLinkLinkedDialog open={slackLinked} onDone={context.clearSlackLinkContinuation} />
      <AuthorizedWorkspaceShell
        context={context}
        workspaceId={workspaceId}
        onMount={onAuthorizedShellMount}
      >
        <Outlet />
      </AuthorizedWorkspaceShell>
    </>
  );
}

function AuthorizedWorkspaceShell({
  context,
  workspaceId,
  children,
  onMount,
}: {
  context: AppContextValue;
  workspaceId: string;
  children: ReactNode;
  onMount?: () => void;
}) {
  const managementLocation = useWorkspaceManagementLocation(workspaceId);
  const activeWorkspace =
    context.workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
  const organizationName = activeWorkspace
    ? orgLabel(t, activeWorkspace.accountId, context.accessContext.accountGrants)
    : "Organization";
  useEffect(() => {
    onMount?.();
  }, [onMount]);
  return (
    <OpenGeniProvider
      client={context.client}
      workspaceId={workspaceId}
      // The console's API adapter owns update notices and guarded page reloads.
      onWorkspaceControlEvent={(event) => {
        if (workspaceControlEventInvalidatesWorkspace(event)) {
          void context.refreshWorkspace(workspaceId);
        }
      }}
    >
      <WorkspaceStreamHealth />
      {/* Secret reference chips and the ask card's Generate use the contracts
          tokenizer and generator. */}
      <SecretsUiProvider value={webSecretsUi}>
        <DesktopThisComputerProvider workspaceId={workspaceId}>
          <AppShotCoordinator workspaceId={workspaceId} />
          {/* The desktop app's dictation shortcut records above the workspace
          pages (in the root), so switching workspace never stops it. */}
          {/* Settings mode swaps the rail: workspace and organization settings
          share one settings shell that draws the settings rail, and "Back to
          sessions" returns to the main rail. */}
          {/* The rail state and the action system (⌘K, shortcuts, the desktop
          menu bar) span both shells, so keys work in settings too. */}
          {/* The meeting recorder lives above the workspace shell, in the
          root route, so leaving a workspace doesn't end a recording. */}
          <RailProvider workspaceId={workspaceId}>
            {/* Chats side by side: shortcuts and menus act on the pane the
            person works in, so the workbench wraps the action system. */}
            <WorkbenchProvider
              subjectId={context.accessContext.subjectId}
              workspaceId={workspaceId}
            >
              <ActionsProvider>
                {managementLocation ? (
                  <WorkspaceManagementShell
                    workspaceId={workspaceId}
                    workspaceName={activeWorkspace?.name}
                    organizationName={organizationName}
                    location={managementLocation}
                  >
                    {children}
                  </WorkspaceManagementShell>
                ) : (
                  <RailShell>{children}</RailShell>
                )}
              </ActionsProvider>
            </WorkbenchProvider>
          </RailProvider>
        </DesktopThisComputerProvider>
      </SecretsUiProvider>
    </OpenGeniProvider>
  );
}

/** Content-free workspace live-stream health; see lib/stream-health.ts. */
function WorkspaceStreamHealth(): null {
  const { workspaceControlConnectionState } = useOpenGeni();
  useStreamHealthTelemetry("workspace", workspaceControlConnectionState);
  return null;
}

export function WorkspaceShellRoute({ workspaceId }: { workspaceId: string }) {
  const context = useAppContext();
  useRememberPageBeforeSettings(context.accessContext.subjectId);
  useDesktopSettingsShortcut();
  const navigate = useNavigate();
  const managementLocation = useWorkspaceManagementLocation(workspaceId);
  return (
    <WorkspaceShellRouteContent
      workspaceId={workspaceId}
      context={context}
      navigate={navigate}
      managementLocation={managementLocation}
    />
  );
}
