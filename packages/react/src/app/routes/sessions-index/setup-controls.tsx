import { type NewSessionSelectionHistory, OpenGeniApiError, type Rig } from "@opengeni/sdk";
import { useEffect } from "react";
import type { MachineView } from "../../../machines";
import { Button } from "../../../ui/button";
import { Notice } from "../../../ui/notice";
import { useAppContext } from "../../app-context";
import { ModelPicker } from "../../components/pickers";
import { RunsOnNotice, runsOnAttention } from "../../components/session/new-session-settings-menu";
import { resolveSelectableMachineSandboxId } from "../../lib/machine-selectability";
import { Link } from "../../lib/navigation";
import { canConnectAntigravity, canConnectCursor } from "../../lib/permissions";
import { type SessionDraft, rememberedMachineFolder } from "../../lib/session-create";
import { useSimplifiedInterface } from "../../lib/simplified-interface";
import type { useWorkspaceMachines } from "../../lib/use-workspace-machines";
import type { WorkspaceModelCatalogState } from "../../lib/use-workspace-model-catalog";
import type { SandboxBackend } from "../../types";

/** Keep model policy adjacent to voice/send in the bottom action row. */
export function SessionModelControl({
  hasImageAttachments,
  modelCatalog,
  policyError,
  disabled,
  workspaceId,
  onPolicyChosen,
}: {
  hasImageAttachments: boolean;
  modelCatalog: WorkspaceModelCatalogState;
  policyError: string | null;
  disabled: boolean;
  workspaceId: string;
  /** The person picked a model, reasoning level, or speed. */
  onPolicyChosen: () => void;
}) {
  const context = useAppContext();
  const { simplified } = useSimplifiedInterface();
  // The simplified interface has one model policy (see
  // lib/simplified-interface-model), so there is nothing to pick.
  if (simplified) return null;
  return (
    <ModelPicker
      composer
      hasImageAttachments={hasImageAttachments}
      onOpenChange={(open) => {
        if (open) void modelCatalog.refresh();
      }}
      rows={modelCatalog.rows}
      model={context.model}
      keepVisible={
        modelCatalog.defaultSelection ? [modelCatalog.defaultSelection.model] : undefined
      }
      effort={context.reasoningEffort}
      latencyMode={context.latencyMode}
      disabled={disabled}
      loading={modelCatalog.loading}
      error={modelCatalog.error ?? policyError}
      menuSide="top"
      connectModelsHref={`/workspaces/${encodeURIComponent(workspaceId)}/settings?section=models`}
      claudeSubscriptionAvailable={context.clientConfig.claudeSubscriptionEnabled === true}
      antigravitySubscriptionAvailable={
        context.clientConfig.antigravitySubscriptionEnabled === true &&
        canConnectAntigravity(context.accessContext, workspaceId)
      }
      cursorSubscriptionAvailable={
        context.clientConfig.cursorSubscriptionEnabled === true &&
        canConnectCursor(context.accessContext, workspaceId)
      }
      onModelChange={(model) => {
        onPolicyChosen();
        context.setModel(model);
      }}
      onEffortChange={(effort) => {
        onPolicyChosen();
        context.setReasoningEffort(effort);
      }}
      onLatencyModeChange={(latencyMode) => {
        onPolicyChosen();
        context.setLatencyMode(latencyMode);
      }}
    />
  );
}

// ── The promoted top-level compute target (the parent that gates the band) ────

type NewSessionPersonalResourceAccess = {
  names: string[];
  visibility: "private" | "workspace";
};

type FixedResourceCatalogRecovery = {
  error: boolean;
  refreshing: boolean;
  onRetry: () => void;
};

export function ComputeTargetControl(props: {
  workspaceId: string;
  defaultSandboxBackend?: SandboxBackend | undefined;
  draft: SessionDraft;
  onChange: (draft: SessionDraft) => void;
  onComputeChange: (draft: SessionDraft) => void;
  disabled: boolean;
  personalResourceAccess: NewSessionPersonalResourceAccess;
  fleet: ReturnType<typeof useWorkspaceMachines>;
  machines: MachineView[];
  rigs: Rig[];
  workspaceDefaultRigId: string | null;
  catalogRecovery: FixedResourceCatalogRecovery;
  selectedChannelId: string | null;
  selectionHistory: NewSessionSelectionHistory;
}) {
  const { draft, onChange } = props;
  const { fleet, machines } = props;
  const selfhostedPrimary = props.defaultSandboxBackend === "selfhosted";
  // Managed-primary deployments keep Connected Machine opt-in and hide the
  // chooser when the fleet is empty. Selfhosted-primary deployments always show
  // the required machine path, including its honest unavailable state.
  const machineAvailabilityKey = machines
    .map((machine) => `${machine.sandboxId}:${machine.state}`)
    .join("\u0000");

  const selectedMachineSandboxId =
    draft.compute.kind === "machine" ? draft.compute.sandboxId : null;

  // A named machine stays selected when it disconnects or is removed. The
  // unavailable notice and submission gate require an explicit replacement.
  useEffect(() => {
    if (
      selfhostedPrimary &&
      draft.compute.kind === "machine" &&
      selectedMachineSandboxId === null &&
      !fleet.loading
    ) {
      const firstSelectableId = resolveSelectableMachineSandboxId(machines, null);
      if (firstSelectableId)
        onChange({
          ...draft,
          compute: {
            kind: "machine",
            sandboxId: firstSelectableId,
            folder: rememberedMachineFolder(
              props.selectionHistory,
              props.selectedChannelId,
              firstSelectableId,
            ),
          },
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selfhostedPrimary, fleet.loading, machineAvailabilityKey, selectedMachineSandboxId]);

  // A 404 means Connected Machines are off here, not a failure.
  const fleetLoadFailed =
    fleet.error != null && !(fleet.error instanceof OpenGeniApiError && fleet.error.status === 404);
  const attention = runsOnAttention({
    draft,
    machines,
    fleetLoadFailed,
    fleetLoading: fleet.loading,
  });

  // Where it runs is chosen with the Runs on chip above the message. Only what needs attention
  // shows under the composer: why Send waits on where it runs (with a retry
  // for a failed machine load), a catalog that couldn't be verified, and the
  // personal resources this chat will use.
  return (
    <>
      {attention ? (
        <div className="mt-3">
          <RunsOnNotice
            attention={attention}
            machines={machines}
            disabled={props.disabled}
            onRetryMachines={() => void fleet.refresh()}
            connectAction={
              <Button asChild variant="outline" size="sm">
                <Link
                  to="/workspaces/$workspaceId/machines"
                  params={{ workspaceId: props.workspaceId }}
                >
                  Connect a machine
                </Link>
              </Button>
            }
          />
        </div>
      ) : null}
      {props.catalogRecovery.error ? (
        <div role="alert" className="mt-3">
          <Notice
            tone="failed"
            title="Couldn’t verify the selected Sandbox Environment"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={props.disabled || props.catalogRecovery.refreshing}
                onClick={props.catalogRecovery.onRetry}
              >
                Try again
              </Button>
            }
          >
            Try again to reload your available resources before starting this session.
          </Notice>
        </div>
      ) : null}
      <div className="mt-3">
        <PersonalResourceAccessInline access={props.personalResourceAccess} />
      </div>
    </>
  );
}

function PersonalResourceAccessInline(props: {
  access: NewSessionPersonalResourceAccess;
  embedded?: boolean | undefined;
}) {
  if (props.access.names.length === 0) return null;
  const content = (
    <p className="text-og-2xs text-og-fg-subtle">
      {props.access.names.join(", ")} will be available for your work in this session.
      {props.access.visibility === "workspace"
        ? " Results are visible to people who can access this chat."
        : null}
    </p>
  );
  return props.embedded ? (
    <div className="border-t border-og-border/70 px-3 py-2.5">{content}</div>
  ) : (
    <div className="px-0.5">{content}</div>
  );
}
