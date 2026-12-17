import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { SandboxRecoverySelection, SandboxRecoveryTarget } from "@opengeni/sdk";
import { Button } from "../../../ui/button";
import { ConfirmDialog } from "../../../ui/confirm-dialog";
import {
  automaticRecoveryRetryNotice,
  createSandboxRecoveryController,
  sameRecoverySelection,
  sameRecoveryTarget,
  sandboxRecoveryBlocker,
  type SandboxRecoveryClient,
} from "../../lib/sandbox-recovery";

export type SandboxRecoveryActionsProps = {
  client: SandboxRecoveryClient;
  workspaceId: string;
  sessionId: string;
  canControl: boolean;
  structuralFailure: boolean;
  retryActions?: ReactNode | undefined;
  children?: ReactNode | undefined;
};

export function SandboxRecoveryActions(props: SandboxRecoveryActionsProps) {
  const controller = useMemo(
    () => createSandboxRecoveryController(props.client, props.workspaceId, props.sessionId),
    [props.client, props.workspaceId, props.sessionId],
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [selection, setSelection] = useState<SandboxRecoverySelection | null>(null);
  const [freshSelection, setFreshSelection] = useState<{
    target: SandboxRecoveryTarget;
    count: number;
  } | null>(null);
  const freshTrigger = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    void controller.refresh();
    // A 403 is stable for this viewer; polling it would only repeat the denial.
    const interval = setInterval(() => {
      if (!controller.getSnapshot().notApplicable) void controller.refresh();
    }, 5_000);
    return () => clearInterval(interval);
  }, [controller]);

  // This viewer cannot use checkpoint recovery (not the owning managed-human
  // session, or no session control), so the lane is not a failed check. Keep
  // the ordinary failure remedies, exactly as for an unsupported projection;
  // a retained consent request still owns the UI.
  if (state.notApplicable && !state.request) return props.children;

  const projection = state.projection;
  // Ordinary retry is disclosed only after a current read rules out this lane.
  // A failure that did not involve the sandbox keeps its ordinary remedies:
  // checkpoint recovery (or a Connected Machine's lack of it) is not about it.
  const recoveryNotRequired =
    projection?.status === "unsupported" ||
    (projection?.status === "blocked" &&
      projection.reason === "historical_checkpoint_not_required");
  if (
    recoveryNotRequired &&
    !props.structuralFailure &&
    !state.request &&
    !projection?.target &&
    !projection?.operationId
  ) {
    return props.children;
  }
  // An automatic lane is system continuity for this session's lost sandbox:
  // its latest verified checkpoint, or a new empty workspace (no checkpoint).
  const automaticAvailable =
    projection?.status === "eligible" &&
    projection.automaticAvailable === true &&
    (projection.automaticLane === "fresh_workspace"
      ? projection.checkpoint === null
      : (projection.automaticCheckpoint ?? projection.checkpoint)?.sessionId === props.sessionId);
  const eligible =
    automaticAvailable ||
    (projection?.status === "eligible" && projection.checkpoint?.sessionId === props.sessionId);
  const changed = Boolean(
    selection && (!eligible || !sameRecoverySelection(selection, projection?.checkpoint ?? null)),
  );
  const pending = projection?.status === "consent_accepted" || projection?.status === "restoring";
  const restored = projection?.status === "restored";
  // Current route/restore truth supersedes the historical failure. These are
  // ordinary explicit Retry controls, not consent-driven continuation; the
  // Retry endpoint still owns exact failure, control and unknown-effect fences.
  const retryAvailable =
    !state.uncertain &&
    !state.submitting &&
    props.canControl &&
    (restored ||
      automaticAvailable ||
      (pending && projection?.reason === "fresh_workspace_selected") ||
      (projection?.status === "unsupported" && projection.reason === "connected_machine_selected"));
  const canConsent =
    eligible && !automaticAvailable && props.canControl && !state.request && !state.submitting;
  const canChooseWorkspace =
    props.canControl && !state.request && !state.submitting && !state.uncertain;
  const freshChanged =
    !!freshSelection &&
    (!projection?.freshWorkspaceAvailable ||
      !sameRecoveryTarget(projection.target, freshSelection.target));

  return (
    <div className="mt-3 text-og-fg">
      <p className="text-xs text-og-fg-muted" role="status">
        {state.submitting
          ? "Submitting recovery request… Restoration is not yet confirmed."
          : state.uncertain
            ? "Recovery outcome unconfirmed. Check its current status below."
            : projection?.status === "consent_accepted"
              ? projection.reason === "fresh_workspace_selected"
                ? "Empty workspace selected. Preparing it has not completed; you can retry your message."
                : projection.reason === "archive_retry_selected"
                  ? "Archive retry accepted. Restoration has not completed."
                  : "Checkpoint consent accepted. Restoration has not completed."
              : projection?.status === "restoring"
                ? projection.reason === "fresh_workspace_selected"
                  ? "Preparing the empty workspace. Previous files will not be restored."
                  : "Restoring the selected checkpoint. Restoration has not completed."
                : restored
                  ? projection?.reason === "fresh_workspace_selected"
                    ? "The empty workspace is ready. Previous files were not restored."
                    : "Checkpoint restored. No commands were retried or replayed."
                  : projection?.target
                    ? projection.retryAvailable
                      ? "The previous workspace could not be restored. Try restoring its retained archive again."
                      : "The previous workspace could not be restored. An empty workspace can be selected only when every affected chat is idle and authorized."
                    : automaticAvailable && projection
                      ? automaticRecoveryRetryNotice(projection)
                      : eligible
                        ? "An older checkpoint is available for this session. Review what will be restored before continuing."
                        : projection
                          ? "Checkpoint recovery is unavailable for this session."
                          : "Checking checkpoint recovery availability…"}
      </p>
      {projection?.reason ? (
        <p className="mt-1 text-xs text-og-fg-muted">
          {sandboxRecoveryBlocker(projection.reason, projection.availableAt)}
        </p>
      ) : null}
      {!props.canControl ? (
        <p className="mt-1 text-xs text-og-fg-muted">
          You do not have permission to recover this sandbox.
        </p>
      ) : null}
      {projection?.target && canChooseWorkspace ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {projection.retryAvailable ? (
            <Button
              type="button"
              size="sm"
              disabled={state.reading}
              onClick={() => void controller.recoverWorkspace("retry", projection.target!)}
            >
              Retry restoring files
            </Button>
          ) : null}
          {projection.freshWorkspaceAvailable ? (
            <Button
              ref={freshTrigger}
              type="button"
              size="sm"
              variant="ghost"
              disabled={state.reading}
              onClick={() =>
                setFreshSelection({
                  target: Object.freeze({ ...projection.target! }),
                  count: projection.groupSessionCount ?? 1,
                })
              }
            >
              Continue with empty workspace
            </Button>
          ) : null}
        </div>
      ) : null}
      {canConsent ? (
        <Button
          ref={trigger}
          type="button"
          size="sm"
          className="mt-2"
          onClick={() => setSelection(Object.freeze({ ...projection.checkpoint! }))}
        >
          Review checkpoint recovery
        </Button>
      ) : !pending && !restored && !retryAvailable && !state.submitting ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2"
          disabled={state.reading}
          onClick={() => void controller.refresh()}
        >
          {state.reading ? "Checking…" : "Check recovery status"}
        </Button>
      ) : null}
      {state.error ? (
        <p role="alert" className="mt-2 text-xs">
          {state.error}
        </p>
      ) : null}
      {retryAvailable ? props.retryActions : null}
      <ConfirmDialog
        open={freshSelection !== null}
        onOpenChange={(open) => {
          if (!open) setFreshSelection(null);
        }}
        title="Continue without the previous files?"
        description={
          freshSelection && freshSelection.count > 1
            ? `This starts an empty workspace for all ${freshSelection.count} chats sharing it.`
            : "This starts an empty workspace for this chat."
        }
        confirmLabel="Continue with empty workspace"
        pendingLabel="Preparing recovery…"
        cancelAutoFocus
        restoreFocusRef={freshTrigger}
        confirmDisabled={!canChooseWorkspace || freshChanged || state.reading}
        onConfirm={async () => {
          if (!freshSelection || freshChanged) return false;
          const accepted = await controller.recoverWorkspace(
            "continue_fresh",
            freshSelection.target,
          );
          if (controller.getSnapshot().request) setFreshSelection(null);
          return accepted;
        }}
      >
        <p className="text-sm text-og-fg-muted">
          Previous files, installed packages and running processes will not be restored. The old
          archive is retained for an operator to recover. Conversations and changes made outside the
          workspace remain unchanged. No commands will be replayed.
        </p>
        {freshChanged ? (
          <p role="alert" className="text-sm text-og-fg-muted">
            Recovery changed. Close this dialog and review the current state.
          </p>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={selection !== null}
        onOpenChange={(open) => {
          if (!open) setSelection(null);
        }}
        title="Restore this older checkpoint?"
        description="This changes sandbox files in this session, not your conversation."
        confirmLabel="Accept and restore checkpoint"
        pendingLabel="Submitting consent…"
        cancelAutoFocus
        restoreFocusRef={trigger}
        confirmDisabled={!canConsent || changed || state.reading}
        onConfirm={async () => {
          if (!selection || !canConsent || changed) return false;
          const accepted = await controller.consent(selection);
          // An ambiguous response is not success, but its immutable request now
          // owns the UI. Close consent and expose read-only status checks.
          if (controller.getSnapshot().request) setSelection(null);
          return accepted;
        }}
      >
        {selection ? (
          <div className="space-y-2 text-sm">
            <p>
              Checkpoint captured:{" "}
              <time dateTime={selection.capturedAt}>{selection.capturedAt}</time>.
            </p>
            <p>
              Generation gap: {selection.workspaceGeneration - selection.archiveGeneration} (
              {selection.archiveGeneration} → {selection.workspaceGeneration}). This is not a count
              of lost files.
            </p>
            <p>
              Files changed after this checkpoint will be unavailable. Conversation history is
              preserved. External effects are not undone. No commands will be retried or replayed.
            </p>
            {changed ? (
              <p role="alert">
                The checkpoint or recovery availability changed. Close this dialog and review the
                current selection.
              </p>
            ) : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
