import { type RefObject, useCallback } from "react";
import { composerSubmissionErrorMessage } from "../../lib/format";
import type { AnalyticsEventName, AnalyticsProperties } from "../lib/analytics-types";
import { t } from "../lib/console-text";
import { createWithOpeningContext } from "../lib/message-context";
import { isPaymentRequiredError, paymentRefusalCode } from "../lib/model-access";
import {
  buildCreateSessionRequest,
  classifyCreateSessionFailure,
  prepareCreateSessionAttempt,
  retainCreateSessionAttemptAfterFailure,
} from "../lib/session-create";
import {
  buildOpenGeniUiTools,
  enabledWorkspaceCapabilityMcpServers,
  installedApiIntegrationMcpServers,
  mergeMcpServerOptions,
} from "../lib/session-tools";
import { loadWorkspaceCapabilities } from "../lib/shared-catalog-reads";
import { runSingleFlight } from "../lib/single-flight";
import { toast } from "../lib/toast";
import {
  beginWorkspaceOperation,
  ownsWorkspaceOperation,
  runCurrentWorkspaceRequest,
  settleWorkspaceOperation,
} from "../lib/workspace-transition";
import type { Session, TurnSubmission } from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";
import type { StartSessionOptions } from "./types";
import type { WorkspaceTools } from "./workspace-tools";

/** Loading the workspace's tools and starting a chat with them. */
export function useSessionStart({
  fields,
  auth,
  workspaceTools,
  hostMessageContext,
  hostMessageContextTools,
  captureProductEvent,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  workspaceTools: WorkspaceTools;
  hostMessageContext: RefObject<(() => string | undefined) | undefined>;
  hostMessageContextTools: RefObject<(() => string[] | undefined) | undefined>;
  captureProductEvent: (
    name: AnalyticsEventName,
    properties?: AnalyticsProperties | undefined,
  ) => void;
}) {
  const {
    setSessionCreationHandoff,
    workspaces,
    setCreditRequired,
    model,
    reasoningEffort,
    latencyMode,
    setConnectionState,
    personalGitHubAuthority,
    setWorkspaceMcpServers,
    setWorkspaceCapabilityCatalog,
    setWorkspaceMemberIntegrationSetup,
    workspaceMcpCatalogReady,
    setWorkspaceMcpCatalogReady,
    setWorkspaceMcpCatalogLoadedSuccessfully,
    selectedCapabilityToolIds,
    workspaceTransitionIdentity,
    workspaceOperationSequence,
    activeCreateOperation,
    mcpRefreshId,
    mcpCatalogRequests,
    pendingCreateAttempt,
    setBusy,
    accessKeyVersion,
  } = fields;
  const { client, setSession } = auth;
  const { workspaceDefaultToolIds, currentResources, repositoryValidationError } = workspaceTools;

  const refreshWorkspaceMcpServers = useCallback(
    async (
      workspaceId: string,
      signal?: AbortSignal,
      options?: { reuseRecent?: boolean | undefined },
    ) => {
      const refreshId = mcpRefreshId.current + 1;
      mcpRefreshId.current = refreshId;
      setWorkspaceMcpCatalogLoadedSuccessfully(false);
      const reuseRecent = options?.reuseRecent === true;
      const requestKey = `${accessKeyVersion}:${workspaceId}:${reuseRecent ? "recent" : "fresh"}`;
      try {
        const result = await runCurrentWorkspaceRequest({
          signal,
          requestId: refreshId,
          currentRequestId: () => mcpRefreshId.current,
          request: async () =>
            await Promise.all([
              runSingleFlight(
                mcpCatalogRequests.current,
                requestKey,
                // Kept in the client's shared reads, so the composer's
                // connector list takes this read instead of sending its own.
                async () => await loadWorkspaceCapabilities(client, workspaceId, { reuseRecent }),
              ),
              client.listApiIntegrations(workspaceId),
            ]),
        });
        if (!result) {
          return;
        }
        const [catalog, apiIntegrations] = result;
        setWorkspaceMcpServers(
          mergeMcpServerOptions(
            enabledWorkspaceCapabilityMcpServers(catalog.items),
            installedApiIntegrationMcpServers(apiIntegrations.integrations),
          ),
        );
        setWorkspaceCapabilityCatalog(catalog.items);
        setWorkspaceMemberIntegrationSetup(catalog.memberIntegrationSetup);
        setWorkspaceMcpCatalogLoadedSuccessfully(true);
        setWorkspaceMcpCatalogReady(true);
      } catch (error) {
        if (signal?.aborted || mcpRefreshId.current !== refreshId) throw error;
        // Fail-open: an unavailable catalog must not leave the create composer
        // stuck on draft hydrate / canSend=false.
        setWorkspaceMcpCatalogLoadedSuccessfully(false);
        setWorkspaceMcpCatalogReady(true);
        throw error;
      }
    },
    [
      accessKeyVersion,
      client,
      mcpRefreshId,
      setWorkspaceMcpCatalogLoadedSuccessfully,
      mcpCatalogRequests,
      setWorkspaceMcpServers,
      setWorkspaceCapabilityCatalog,
      setWorkspaceMemberIntegrationSetup,
      setWorkspaceMcpCatalogReady,
    ],
  );

  async function startSession(
    workspaceId: string,
    submission: TurnSubmission,
    options?: StartSessionOptions,
  ): Promise<Session | null> {
    const startedOperation = beginWorkspaceOperation(
      workspaceOperationSequence.current,
      workspaceTransitionIdentity.current,
    );
    workspaceOperationSequence.current = startedOperation.sequence;
    const operation = startedOperation.operation;
    activeCreateOperation.current = operation;
    let attempted: ReturnType<typeof prepareCreateSessionAttempt> | null = null;
    setBusy(true);
    try {
      if (repositoryValidationError) {
        toast.error("Fix repository details", { description: repositoryValidationError });
        return null;
      }
      const sessionTools = options?.sessionTools;
      if (!workspaceMcpCatalogReady && !sessionTools) {
        toast.error("Tools are still loading", {
          description: "Wait for the workspace tool catalog to finish loading, then try again.",
        });
        return null;
      }
      const selectedTools = sessionTools
        ? [...sessionTools]
        : buildOpenGeniUiTools(submission.tools, selectedCapabilityToolIds);
      const includesPersonalGitHub = currentResources.some(
        (resource) =>
          resource.kind === "repository" && resource.connectionType === "github_personal",
      );
      if (includesPersonalGitHub && !personalGitHubAuthority) {
        toast.error("Your GitHub identity is still being prepared", {
          description: "Select the repository again, then send when it is ready.",
        });
        return null;
      }
      const effectiveSubmission: TurnSubmission = includesPersonalGitHub
        ? {
            ...submission,
            connectionAccounts: [
              ...(submission.connectionAccounts ?? []).filter(
                (authority) => authority.serverId !== "github:personal",
              ),
              personalGitHubAuthority!,
            ],
          }
        : submission;
      const freshIdempotencyKey = crypto.randomUUID();
      const attempt = prepareCreateSessionAttempt({
        pending: pendingCreateAttempt.current,
        client,
        workspaceId,
        freshIdempotencyKey,
        request: buildCreateSessionRequest({
          currentResources,
          submission: effectiveSubmission,
          instructions: options?.instructions,
          installedSkillIds: options?.installedSkillIds,
          agent: options?.agent,
          profile: options?.profile,
          metadata: options?.metadata,
          omitWorkspaceResources: options?.omitWorkspaceResources,
          selectedTools,
          newSessionDraftToolPolicy: options?.newSessionDraftToolPolicy,
          defaultModel: model,
          defaultReasoningEffort: reasoningEffort,
          defaultLatencyMode: latencyMode,
          clientEventId: crypto.randomUUID(),
          idempotencyKey: freshIdempotencyKey,
          workspaceDefaultMcpServerIds: workspaceDefaultToolIds,
          workspaceMcpCatalogReady,
          targetSandboxId: options?.targetSandboxId,
          workingDir: options?.workingDir,
          channelId: options?.channelId,
          expectedNewSessionDraftRevision: options?.expectedNewSessionDraftRevision,
          agentLearning: options?.agentLearning,
          startMode: options?.startMode,
          visibility: options?.visibility,
          usageLimitMicros: options?.usageLimitMicros,
        }),
      });
      attempted = attempt;
      pendingCreateAttempt.current = attempt.pending;
      // A voice start has no first message to carry the context; its first
      // spoken turn does.
      const hostContext =
        attempt.request.startMode === "realtime" ? undefined : hostMessageContext.current?.();
      const created = await createWithOpeningContext(
        (request) => client.createSession(workspaceId, request),
        attempt.request,
        hostContext,
        hostContext ? hostMessageContextTools.current?.() : undefined,
      );
      // Do not clear a newer concurrent attempt that replaced this one.
      if (pendingCreateAttempt.current?.idempotencyKey === attempt.pending.idempotencyKey) {
        pendingCreateAttempt.current = null;
      }
      // The create may commit after the operator has switched workspaces. The
      // server result remains valid, but it must not repopulate or navigate the
      // new workspace's UI with the previous tenant's session.
      if (
        !ownsWorkspaceOperation(
          activeCreateOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return null;
      }
      setSession(created);
      if (attempt.request.clientEventId && attempt.request.startMode !== "realtime") {
        setSessionCreationHandoff({
          session: created,
          clientEventId: attempt.request.clientEventId,
        });
      } else {
        setSessionCreationHandoff(null);
      }
      setConnectionState("idle");
      captureProductEvent("session_started", {
        $insert_id: `session_started:${created.id}`,
        account_id: created.accountId,
        workspace_id: created.workspaceId,
        session_id: created.id,
        ...(attempt.request.model ? { model: attempt.request.model } : {}),
        start_mode: options?.startMode ?? "standard",
      });
      return created;
    } catch (error) {
      const { error: problem, outcomeUnknown } = classifyCreateSessionFailure(error);
      if (attempted) {
        pendingCreateAttempt.current = retainCreateSessionAttemptAfterFailure({
          current: pendingCreateAttempt.current,
          attempted: attempted.pending,
          outcomeUnknown,
        });
      }
      if (
        ownsWorkspaceOperation(
          activeCreateOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        const handled = attempted
          ? options?.onFailure?.({
              error: problem,
              request: attempted.request,
              outcomeUnknown,
            })
          : false;
        // A caller that handles the refusal shows it inline instead of the dialog.
        if (isPaymentRequiredError(problem) && handled !== true) {
          const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
          setCreditRequired({
            workspaceId,
            accountId: workspace?.accountId ?? null,
            code: paymentRefusalCode(problem),
          });
        } else if (handled !== true) {
          toast.error("Failed to start session", {
            description: composerSubmissionErrorMessage(t, problem),
          });
        }
      }
      return null;
    } finally {
      const settlement = settleWorkspaceOperation(activeCreateOperation.current, operation);
      activeCreateOperation.current = settlement.active;
      if (settlement.settledCurrent) {
        setBusy(false);
      }
    }
  }

  return { refreshWorkspaceMcpServers, startSession };
}
