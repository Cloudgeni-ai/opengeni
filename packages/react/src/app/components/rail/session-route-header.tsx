// The header of a chat on screen: the page's chat (in the canvas, or in the
// macOS window bar) and, side by side, each chat pane's, so every pane's
// header is the same. It reads the chat's model, lineage and account itself.

import type { ChatSession as SessionSummary, SessionEvent } from "@opengeni/sdk";
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

import { findPickerRow } from "../../../model-policy";
import { sessionDisplayTitle, withLineageAutomationFacts } from "../../../session-list-model";
import { useLastStartedTurnPolicy } from "../../../hooks/use-last-started-turn-policy";
import { useSessionLineage } from "../../../hooks/use-session-lineage";
import { userErrorText } from "../../../ui/api-error";
import { requestSessionArchive } from "../../lib/archive-session";
import { toast } from "../../lib/toast";
import {
  requestSessionUsageLimitEditor,
  sessionUsageLimitCapability,
} from "../../lib/session-usage-limit";
import { useNavigate } from "../../lib/navigation";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { useAppContext } from "../../app-context";
import { isIntelligenceEffort } from "../../lib/session-tools";
import { useSessionRepliesMute } from "../../lib/inbox";
import { useNextTurnModel } from "../../lib/next-turn-model";
import { subscriptionAccountProvider } from "../../lib/subscription-provider";
import { appViewerKey } from "../../lib/viewer-key";
import { applySessionArchiveProjection } from "../../lib/session-pagination";
import {
  notifySessionListChanged,
  subscribeToWorkspaceSessionListChanges,
} from "../../lib/session-list-invalidation";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { useUiEventTarget } from "../../lib/ui-events";
import type { Session } from "../../types";
import { SessionComputeIndicator } from "../session/sandbox-switcher";
import { SubscriptionAccountIndicator } from "../session/subscription-account-indicator";
import { useSessionAdminAccess } from "../session/session-admin-access";
import { useRail } from "./rail-context";
import { SessionAccessSlot } from "./session-access-slot";
import { SessionHeader } from "./session-header";

/**
 * A chat pane's header: the same as the page's chat's, reading the chat's
 * lineage from the pane's own events.
 */
export function ChatPaneHeader({
  session,
  events,
  setSession,
}: {
  session: Session;
  events: SessionEvent[];
  setSession: Dispatch<SetStateAction<Session | null>>;
}) {
  const context = useAppContext();
  const lineage = useSessionLineage(session.id, {
    events,
    pollIntervalMs: 30_000,
    viewer: appViewerKey(context),
  });
  return (
    <SessionRouteHeader
      session={withLineageAutomationFacts(session, lineage.lineage)}
      ancestors={lineage.lineage?.ancestors ?? []}
      lineageLoading={lineage.loading}
      lineageError={lineage.error}
      events={events}
      hamburger={null}
      setSession={setSession}
    />
  );
}

/**
 * Session-route header: last-admitted model·effort, not the composer next
 * pick. Its account menu chooses the next turn's account, so that one follows
 * the composer's model.
 */
export function SessionRouteHeader({
  session,
  ancestors,
  lineageLoading,
  lineageError,
  events,
  hamburger,
  setSession,
}: {
  session: Session;
  ancestors: SessionSummary[];
  lineageLoading: boolean;
  lineageError: Error | null;
  events: SessionEvent[];
  hamburger: ReactNode;
  /** Where the chat's own changes go: the page's chat by default. */
  setSession?: Dispatch<SetStateAction<Session | null>> | undefined;
}) {
  const uiEvents = useUiEventTarget("document");
  const rail = useRail();
  const context = useAppContext();
  const updateSession = setSession ?? context.setSession;
  const lastStarted = useLastStartedTurnPolicy(session.id, {
    events,
    pollIntervalMs: 15_000,
    includeServingModel: true,
  });
  const lastStartedModel = lastStarted.policy?.model;
  const lastStartedReasoningEffort = isIntelligenceEffort(lastStarted.policy?.reasoningEffort)
    ? lastStarted.policy.reasoningEffort
    : undefined;
  const lastStartedLatencyMode = lastStarted.policy?.latencyMode;
  // Wait for last-started fetch before trusting session.model — creation default
  // can be a different rail than the newest admitted turn.
  const policyReady = !lastStarted.loading;
  const displayModelId = policyReady ? lastStartedModel || session.model : session.model;
  const navigate = useNavigate();
  const catalog = useWorkspaceModelCatalog(session.workspaceId);
  const selectedRow = findPickerRow(catalog.rows, displayModelId);
  const policyLoading = lastStarted.loading || catalog.loading;
  const accountModelId = useNextTurnModel(session.id, displayModelId);
  const accountProvider = accountModelId
    ? subscriptionAccountProvider(
        accountModelId,
        findPickerRow(catalog.rows, accountModelId)?.catalog,
      )
    : null;
  const lastProvider = subscriptionAccountProvider(displayModelId, selectedRow?.catalog);
  const repliesMute = useSessionRepliesMute(session);
  const sessionAdminAccess = useSessionAdminAccess(session);
  const adminAccess = useSessionUiFeature("adminAccess") ? sessionAdminAccess : null;
  const dock = useSessionUiFeature("dock");
  const archiveInFlight = useRef(false);
  const onArchiveRef = useRef<((target: Session, archived: boolean) => Promise<void>) | null>(null);
  const onArchive = useCallback(
    async (target: Session, archived: boolean) => {
      if (archiveInFlight.current) return;
      const accepted = context.captureWorkspaceInvocation(target.workspaceId);
      if (!accepted) return;
      archiveInFlight.current = true;
      try {
        const updated = await requestSessionArchive(
          context,
          target,
          archived,
          sessionDisplayTitle(target),
          (next) => void onArchiveRef.current?.(target, next),
        );
        if (!updated) return;
        if (!context.ownsWorkspaceInvocation(target.workspaceId, accepted)) return;
        updateSession((current) =>
          current?.id === updated.id && current.workspaceId === updated.workspaceId
            ? applySessionArchiveProjection(current, updated)
            : current,
        );
        notifySessionListChanged({
          workspaceId: target.workspaceId,
          sessionId: target.id,
          archived: updated.archived,
        });
      } catch (error) {
        if (!context.ownsWorkspaceInvocation(target.workspaceId, accepted)) return;
        toast.error(archived ? "Couldn't archive the chat." : "Couldn't undo the archive.", {
          description: userErrorText(error),
        });
      } finally {
        archiveInFlight.current = false;
      }
    },
    [context, updateSession],
  );
  onArchiveRef.current = onArchive;
  // "Never archive automatically" can change from the sidebar, ⌘K or the
  // Agent tab: every pane showing the chat follows.
  useEffect(
    () =>
      subscribeToWorkspaceSessionListChanges(session.workspaceId, ({ sessionId, retention }) => {
        if (!retention || sessionId !== session.id) return;
        updateSession((current) =>
          current?.id === sessionId ? { ...current, retention } : current,
        );
      }),
    [session.workspaceId, session.id, updateSession],
  );

  return (
    <SessionHeader
      session={session}
      ancestors={ancestors}
      onOpenAutomations={
        session.hasSchedules
          ? () =>
              void navigate({
                to: "/workspaces/$workspaceId/automations",
                params: { workspaceId: session.workspaceId },
                search: { targetSessionId: session.id },
              })
          : null
      }
      lineageLoading={lineageLoading}
      lineageError={lineageError}
      connectionState={context.connectionState}
      status={session.status}
      keyAuthRequired={context.keyAuthRequired}
      onForgetAccessKey={context.forgetAccessKey}
      inspectorOpen={context.inspectorOpen}
      inspectorHint={context.inspectorHint === true}
      onToggleInspector={
        dock
          ? () => {
              if (!context.inspectorOpen && rail.isMobile) rail.setDrawerOpen(false);
              context.setInspectorOpen((open) => !open);
            }
          : undefined
      }
      onRename={context.updateSessionTitle}
      onPin={(target, pinned) =>
        context.updateSessionPin(target.workspaceId, target.id, pinned, target.pinVersion ?? 0)
      }
      onUpdateProfile={context.updateSessionProfile}
      onMakeAgent={() =>
        void navigate({
          to: "/workspaces/$workspaceId/agents/new",
          params: { workspaceId: session.workspaceId },
          search: { sourceSessionId: session.id },
        })
      }
      onArchive={onArchive}
      repliesMute={repliesMute}
      adminAccess={adminAccess}
      onOpenUsageLimit={
        // The editor lives in the session panel's Settings tab.
        sessionUsageLimitCapability(context.clientConfig) === "absent" || !dock
          ? null
          : () => requestSessionUsageLimitEditor(uiEvents)
      }
      leading={hamburger}
      lastStartedModel={lastStartedModel}
      lastStartedReasoningEffort={lastStartedReasoningEffort}
      lastStartedLatencyMode={lastStartedLatencyMode}
      billingClass={selectedRow?.billingClass}
      modelLabel={selectedRow?.label}
      modelLogoUrl={selectedRow?.catalog.logoUrl}
      policyLoading={policyLoading}
      accountForNextModel={accountProvider !== null && accountProvider !== lastProvider}
      accessSlot={<SessionAccessSlot session={session} events={events} />}
      sandboxSlot={
        <SessionComputeIndicator sessionId={session.id} sandboxBackend={session.sandboxBackend} />
      }
      accountSlot={
        policyReady && accountProvider ? (
          <SubscriptionAccountIndicator
            workspaceId={session.workspaceId}
            sessionId={session.id}
            organizationId={
              context.workspaces.find((candidate) => candidate.id === session.workspaceId)
                ?.accountId ?? null
            }
            provider={accountProvider}
            servingTurnId={lastStarted.policy?.turnId}
            events={events}
          />
        ) : null
      }
    />
  );
}
