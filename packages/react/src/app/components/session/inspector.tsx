import { t } from "../../lib/console-text";
import { useWorkspaceRigs } from "../../lib/use-workspace-rigs";
import { useWorkspaceMachines } from "../../lib/use-workspace-machines";
import { StartupTimings, useStartupDetails, setStartupDetails } from "../../../session-ui";
import { buildTimeline } from "../../../timeline";
import { labelReasoningEffort } from "../../../model-policy";
import { ModelName } from "../../../components/model-mark";
import { PreferenceToggleRow } from "../transcription-settings";
import { SessionStatus as SessionStatusBadge } from "../../../components/session-status";
import { sessionDisplayStatus } from "../../../session-status-model";
import type { SessionEventsConnectionState } from "../../../hooks/use-session-events/types";
import { MACHINES_SESSION_POLL_MS } from "../../../machines";
import { useNavigate } from "../../lib/navigation";
import { CopyIcon, FileJsonIcon, Loader2Icon, RotateCcwIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "../../lib/toast";

import { ConnectionPill, CopyableMono, InfoRow, InspectorSection } from "../common";
import { ModelContextInspectorPane } from "./model-context-inspector";
import { sessionSandboxLabel } from "./sandbox-switcher";
import { Button } from "../../../ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../../ui/collapsible";
import { ScrollArea } from "../../../ui/scroll-area";
import { LineTabs, LineTabsContent, LineTabsList, LineTabsTrigger } from "../../../ui/line-tabs";
import { Select } from "../../../ui/select";
import { useAppContext } from "../../app-context";
import { eventDisplayLabel, isTerminalSessionStatus } from "../../lib/events";
import { formatTimestamp } from "../../lib/format";
import { withOccurrenceKeys } from "../../lib/react-key";
import {
  retainSessionRestartAttemptAfterFailure,
  sessionRestartOperationController,
} from "../../lib/session-restart-operation-controller";
import { classifySessionTenancyFailure } from "../../lib/session-tenancy";
import { repositoryDisplayName } from "../../lib/session-tools";
import type { Session, SessionEvent } from "../../types";

/**
 * The inspector's open tab: Overview, or Context whenever "Inspect context"
 * asks (a new count), whether the inspector opens with it or is already open.
 */
export function useInspectorSection(
  contextRequest: number | undefined,
): [string, (section: string) => void] {
  const [section, setSection] = useState(contextRequest ? "context" : "overview");
  useEffect(() => {
    if (contextRequest) setSection("context");
  }, [contextRequest]);
  return [section, setSection];
}

export function SessionInspector(props: {
  session: Session;
  events: SessionEvent[];
  connectionState: SessionEventsConnectionState;
  onReloadSession: () => Promise<void>;
  /** Counts "Inspect context" requests: each one shows the Context tab. */
  contextRequest?: number | undefined;
}) {
  const [section, setSection] = useInspectorSection(props.contextRequest);
  const startupDetails = useStartupDetails();
  const startupPhases = useMemo(
    () => buildTimeline(t, props.events).filter((item) => item.kind === "startup-phase"),
    [props.events],
  );
  const context = useAppContext();
  const navigate = useNavigate();
  const rigs = useWorkspaceRigs({ workspaceId: props.session.workspaceId });
  const [selectedRigId, setSelectedRigId] = useState(props.session.rigId ?? "");
  const [restarting, setRestarting] = useState(false);
  const [runtimeFailure, setRuntimeFailure] = useState<string | null>(null);
  const restartScope = useMemo(
    () => ({
      principalId: `${context.accessContext.subjectId}:${context.accessKeyVersion}`,
      workspaceId: props.session.workspaceId,
      sessionId: props.session.id,
    }),
    [
      context.accessContext.subjectId,
      context.accessKeyVersion,
      props.session.id,
      props.session.workspaceId,
    ],
  );
  const pendingRestartAttempt = sessionRestartOperationController.snapshot(restartScope);
  useEffect(() => {
    setSelectedRigId(props.session.rigId ?? "");
  }, [props.session.id, props.session.rigId]);
  const restartWithSetup = async () => {
    if (!props.session.tenancy) return;
    const attempt = sessionRestartOperationController.prepare(
      restartScope,
      {
        visibility: props.session.tenancy.visibility,
        rigId: selectedRigId || null,
      },
      () => crypto.randomUUID(),
    );
    setRestarting(true);
    setRuntimeFailure(null);
    let receiptConfirmed = false;
    try {
      const result = await context.client.forkSession(props.session.workspaceId, props.session.id, {
        idempotencyKey: attempt.idempotencyKey,
        visibility: attempt.visibility,
        workspaceSharedAcknowledged: false,
        rigId: attempt.rigId,
      });
      receiptConfirmed = true;
      const destination = await context.client.getSession(result.workspaceId, result.sessionId, {
        fresh: true,
      });
      if (destination.workspaceId !== result.workspaceId || destination.id !== result.sessionId) {
        throw new Error("The restart receipt did not resolve to the expected session.");
      }
      sessionRestartOperationController.settle(restartScope, attempt);
      toast.success("Restarted with new setup", {
        description: "The original session and sandbox were left unchanged.",
      });
      void navigate({
        to: "/workspaces/$workspaceId/sessions/$sessionId",
        params: { workspaceId: result.workspaceId, sessionId: result.sessionId },
      });
    } catch (error) {
      const classified = classifySessionTenancyFailure(error);
      if (!retainSessionRestartAttemptAfterFailure(error, receiptConfirmed)) {
        sessionRestartOperationController.settle(restartScope, attempt);
      }
      const message = classified.message;
      setRuntimeFailure(message);
      toast.error("Session could not be restarted", { description: message });
    } finally {
      setRestarting(false);
    }
  };
  const terminalSession = isTerminalSessionStatus(props.session.status);
  // The session's ACTIVE compute, not its home backend: when a connected machine
  // is active (live-swapped or targeted at create) show the machine name, so the
  // inspector agrees with the "Run on" header instead of reading "modal" while a
  // selfhosted box runs the turn. Degrades to the home backend when no machine is
  // active (or selfhosted is disabled → the fleet 404s to empty).
  const fleet = useWorkspaceMachines({
    sessionId: props.session.id,
    pollIntervalMs: MACHINES_SESSION_POLL_MS,
  });
  const activeMachine =
    fleet.machines.find((machine) => machine.active && machine.kind === "selfhosted") ?? null;
  // Compute context, honestly: don't fall back to the home backend while the
  // fleet is still resolving - that reads "Cloud sandbox" even when a machine
  // runs the turn. Show a loading/unavailable note until we actually know. The
  // home box uses the neutral label, never its hosting vendor.
  const computeUnknown = fleet.machines.length === 0 && (fleet.loading || Boolean(fleet.error));
  const computeLabel = activeMachine ? "Machine" : "Sandbox";
  const computeValue = activeMachine
    ? activeMachine.name
    : computeUnknown
      ? fleet.loading
        ? "Checking…"
        : "Unavailable"
      : sessionSandboxLabel(t, props.session.sandboxBackend);
  const displayEvents = props.events;
  const sortedEvents = [...displayEvents].sort((a, b) => b.sequence - a.sequence);
  const lifecycleEvents = [...displayEvents]
    .filter((event) => !event.type.endsWith(".delta"))
    .sort((a, b) => b.sequence - a.sequence);
  const repositories = props.session.resources.filter((resource) => resource.kind === "repository");

  return (
    <div className="flex h-full min-h-[28rem] w-full min-w-0 flex-col overflow-hidden">
      <div className="flex min-w-0 items-center justify-between gap-3 border-b border-og-border px-3 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <FileJsonIcon className="size-4 shrink-0 text-og-accent" />
          <div className="min-w-0">
            <div className="text-sm font-medium">
              {terminalSession ? "Archived debug" : "Debug"}
            </div>
            <div className="truncate text-xs text-og-fg-subtle">{props.events.length} events</div>
          </div>
        </div>
        <ConnectionPill state={props.connectionState} />
      </div>

      <LineTabs
        value={section}
        onValueChange={setSection}
        className="min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        <LineTabsList aria-label="Inspector" barClassName="px-3" className="gap-4">
          <LineTabsTrigger value="overview" className="h-9 text-xs">
            Overview
          </LineTabsTrigger>
          <LineTabsTrigger value="context" className="h-9 text-xs">
            Context
          </LineTabsTrigger>
          <LineTabsTrigger value="events" className="h-9 text-xs">
            Events
          </LineTabsTrigger>
          <LineTabsTrigger value="timeline" className="h-9 text-xs">
            Timeline
          </LineTabsTrigger>
          <LineTabsTrigger value="startup" className="h-9 text-xs">
            Startup
          </LineTabsTrigger>
          <LineTabsTrigger value="raw" className="h-9 text-xs">
            Raw
          </LineTabsTrigger>
        </LineTabsList>

        <LineTabsContent value="startup" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <ScrollArea className="h-full min-w-0">
            <div className="space-y-5 p-3">
              <PreferenceToggleRow
                label="Show startup details in chat"
                description="Remembered in this browser. Timings are always recorded."
                checked={startupDetails}
                onToggle={() => setStartupDetails(!startupDetails)}
                wrapDescription
              />
              <StartupTimings phases={startupPhases} />
            </div>
          </ScrollArea>
        </LineTabsContent>
        <LineTabsContent value="overview" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <ScrollArea className="h-full min-w-0">
            <div className="min-w-0 space-y-4 p-3">
              <InspectorSection title="Session">
                <InfoRow label="ID" value={<CopyableMono value={props.session.id} />} />
                <InfoRow
                  label="Status"
                  value={<SessionStatusBadge status={sessionDisplayStatus(props.session)} />}
                />
                <InfoRow
                  label="Workflow"
                  value={
                    props.session.temporalWorkflowId ? (
                      <CopyableMono value={props.session.temporalWorkflowId} />
                    ) : (
                      "none"
                    )
                  }
                />
                <InfoRow
                  label="Active turn"
                  value={
                    props.session.activeTurnId ? (
                      <CopyableMono value={props.session.activeTurnId} />
                    ) : (
                      "none"
                    )
                  }
                />
                <InfoRow label="Last seq" value={String(props.session.lastSequence)} />
                <InfoRow label="Created" value={formatTimestamp(props.session.createdAt)} />
                <InfoRow label="Updated" value={formatTimestamp(props.session.updatedAt)} />
              </InspectorSection>

              <InspectorSection title="Runtime">
                <InfoRow
                  label="Model"
                  value={<ModelName model={props.session.model} markClassName="text-og-fg-muted" />}
                />
                <InfoRow
                  label="Effort"
                  value={labelReasoningEffort(t, props.session.reasoningEffort)}
                />
                <InfoRow label={computeLabel} value={computeValue} />
                <InfoRow label="Sandbox Environment" value={props.session.rigId ?? "none"} />
                {props.session.tenancy ? (
                  <div className="space-y-2 rounded-og-md border border-og-border bg-og-bg/35 p-2">
                    <div className="text-xs font-medium">Restart with sandbox environment</div>
                    <Select
                      value={selectedRigId}
                      disabled={restarting || Boolean(pendingRestartAttempt)}
                      onChange={(event) => setSelectedRigId(event.target.value)}
                      className="h-8 w-full text-xs"
                    >
                      <option value="">No sandbox environment</option>
                      {rigs.rigs.map((rig) => (
                        <option key={rig.id} value={rig.id}>
                          {rig.name}
                          {rig.activeVersion ? ` (v${rig.activeVersion.version})` : ""}
                        </option>
                      ))}
                    </Select>
                    <p className="text-og-2xs text-og-fg-subtle">
                      Sandbox Environment setup is immutable for a live sandbox. Restart creates an
                      independent history fork with a fresh sandbox and leaves this session
                      unchanged.
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={restarting}
                      onClick={() => void restartWithSetup()}
                    >
                      {restarting ? (
                        <Loader2Icon className="animate-og-tw-spin" />
                      ) : (
                        <RotateCcwIcon />
                      )}
                      {pendingRestartAttempt ? "Retry restart" : "Restart with setup"}
                    </Button>
                  </div>
                ) : null}
                {runtimeFailure ? (
                  <p className="text-og-2xs text-og-status-waiting">{runtimeFailure}</p>
                ) : null}
                <InfoRow label="Stream" value={props.connectionState} />
              </InspectorSection>

              <InspectorSection title="Repositories">
                {repositories.length === 0 ? (
                  <p className="text-xs text-og-fg-subtle">
                    No repositories selected for this session.
                  </p>
                ) : (
                  <div className="min-w-0 space-y-2">
                    {withOccurrenceKeys(repositories, (resource) => JSON.stringify(resource)).map(
                      ({ key, item: resource }) => (
                        <div
                          key={key}
                          className="min-w-0 rounded-og-md border border-og-border bg-og-bg/35 p-2"
                        >
                          <div className="min-w-0 truncate text-xs font-medium">
                            {repositoryDisplayName(resource)}
                          </div>
                          <div className="mt-1 min-w-0 truncate font-og-mono text-og-2xs text-og-fg-subtle">
                            {resource.uri}
                          </div>
                          <div className="mt-2 flex min-w-0 flex-wrap gap-1.5 text-og-2xs text-og-fg-subtle">
                            <span className="max-w-full truncate rounded-og-md border border-og-border px-1.5 py-0.5">
                              ref {resource.ref}
                            </span>
                            {resource.mountPath ? (
                              <span className="max-w-full truncate rounded-og-md border border-og-border px-1.5 py-0.5">
                                {resource.mountPath}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                )}
              </InspectorSection>
            </div>
          </ScrollArea>
        </LineTabsContent>

        <LineTabsContent value="context" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <ModelContextInspectorPane
            workspaceId={props.session.workspaceId}
            sessionId={props.session.id}
            events={displayEvents}
            isRunning={props.session.status === "running"}
          />
        </LineTabsContent>

        <LineTabsContent value="events" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <ScrollArea className="h-full min-w-0">
            <div className="min-w-0 space-y-2 p-3">
              {sortedEvents.map((event) => (
                <EventDebugRow key={event.id} event={event} />
              ))}
            </div>
          </ScrollArea>
        </LineTabsContent>

        <LineTabsContent value="timeline" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <ScrollArea className="h-full min-w-0">
            <div className="min-w-0 space-y-2 p-3">
              {lifecycleEvents.map((event) => (
                <div
                  key={event.id}
                  className="rounded-og-md border border-og-border bg-og-bg/35 p-2"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-medium">{eventDisplayLabel(event)}</span>
                    <span className="shrink-0 font-og-mono text-og-2xs text-og-fg-subtle">
                      #{event.sequence}
                    </span>
                  </div>
                  <div className="mt-1 text-og-2xs text-og-fg-subtle">
                    {formatTimestamp(event.occurredAt)}
                  </div>
                </div>
              ))}
            </div>
          </ScrollArea>
        </LineTabsContent>

        <LineTabsContent value="raw" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <RawJsonPane value={{ session: props.session, events: displayEvents }} />
        </LineTabsContent>
      </LineTabs>
    </div>
  );
}

function EventDebugRow({ event }: { event: SessionEvent }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 overflow-hidden rounded-og-md border border-og-border bg-og-bg/35"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full min-w-0 items-center justify-between gap-2 p-2 text-left"
        >
          <div className="min-w-0">
            <div className="truncate text-xs font-medium">{eventDisplayLabel(event)}</div>
            <div className="mt-1 truncate font-og-mono text-og-2xs text-og-fg-subtle">
              {event.turnId ?? event.id}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="font-og-mono text-og-2xs text-og-fg-muted">#{event.sequence}</div>
            <div className="mt-1 text-og-2xs text-og-fg-subtle">
              {formatTimestamp(event.occurredAt)}
            </div>
          </div>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="max-h-72 max-w-full overflow-auto border-t border-og-border p-2 text-og-2xs leading-5 text-og-fg-muted">
          {JSON.stringify(event.payload, null, 2)}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

function RawJsonPane({ value }: { value: unknown }) {
  const json = JSON.stringify(value, null, 2);
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex items-center justify-end border-b border-og-border p-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => {
            void navigator.clipboard.writeText(json);
            toast.success("Copied raw JSON");
          }}
        >
          <CopyIcon className="size-3" />
          Copy
        </Button>
      </div>
      <ScrollArea className="min-h-0 min-w-0 flex-1">
        <pre className="max-w-full overflow-auto p-3 text-og-2xs leading-5 text-og-fg-muted">
          {json}
        </pre>
      </ScrollArea>
    </div>
  );
}
