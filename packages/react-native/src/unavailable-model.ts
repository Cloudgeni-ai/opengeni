import type {
  ClientModel,
  DefaultModelSelection,
  LatencyMode,
  ReasoningEffort,
  WorkspaceModelCatalogModel,
} from "@opengeni/sdk";
import {
  projectPickerRows,
  sessionModelMissingFromCatalog,
  unavailableModelReplacement,
  type PickerModelRow,
  type UnavailableModelReplacement,
} from "@opengeni/react/model-policy";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useEffect, useMemo } from "react";

export type { UnavailableModelReplacement };

/** The part of a session composer (`useNativeSession().composer`) this needs. */
export type UnavailableModelComposer = {
  /** The next message's policy; null while the draft hydrates. */
  policy: { model: string; reasoningEffort: ReasoningEffort; latencyMode: LatencyMode } | null;
  /** The durable draft is still loading. */
  draftLoading?: boolean | undefined;
  setModel: (model: string) => void;
  setReasoningEffort: (effort: ReasoningEffort) => void;
  setLatencyMode: (mode: LatencyMode) => void;
};

/**
 * Moves the composer off a model the chat can no longer use, as the web
 * session page does: when the next message's model is missing from the loaded
 * workspace catalog (retired or removed, so the API would refuse it with
 * `model_unavailable`), the composer switches to the server-resolved default
 * when selectable, else a selectable connected service, else the first
 * selectable model. A label read from `composer.policy` then names the model
 * a new turn will actually use. Accepted turns and history keep their model.
 *
 * Pass `enabled: false` where the person can't change the chat's next message
 * (no permission to send), or where the chat should keep its model until they
 * choose (a failed turn whose Retry re-runs with the composer's model).
 * Returns the replacement while the composer's model is unavailable.
 */
export function useUnavailableModelReplacement(input: {
  composer: UnavailableModelComposer;
  /** The workspace catalog's models; nothing is judged while it is empty. */
  models: readonly ClientModel[];
  /** Picker rows for those models, when the host already has them. */
  rows?: readonly PickerModelRow<ClientModel>[] | undefined;
  /** The catalog's `defaultSelection`: what a new chat would use. */
  defaultSelection?: DefaultModelSelection | null | undefined;
  /** The catalog failed to load: nothing is judged against a stale list. */
  error?: string | null | undefined;
  enabled?: boolean | undefined;
}): UnavailableModelReplacement | null {
  const t = useOpenGeniText();
  const { composer, models, rows, defaultSelection = null, error = null } = input;
  const enabled = input.enabled ?? true;
  const policy = composer.policy;
  const missing =
    policy !== null && sessionModelMissingFromCatalog({ model: policy.model, models, error });
  const latencyMode = policy?.latencyMode ?? "standard";
  const replacement = useMemo(
    () =>
      missing
        ? unavailableModelReplacement({
            // The workspace picker's rows, so a model that isn't ready or
            // available is never chosen. A lighter client model reads as ready
            // and available unless it says otherwise.
            rows: rows ?? projectPickerRows(t, [...models] as WorkspaceModelCatalogModel[]),
            defaultSelection,
            latencyMode,
          })
        : null,
    [missing, rows, t, models, defaultSelection, latencyMode],
  );
  const apply = enabled && !composer.draftLoading ? replacement : null;
  const { setModel, setReasoningEffort, setLatencyMode } = composer;
  useEffect(() => {
    if (!apply) return;
    setModel(apply.model);
    setReasoningEffort(apply.reasoningEffort);
    if (apply.latencyMode) setLatencyMode(apply.latencyMode);
  }, [apply, setModel, setReasoningEffort, setLatencyMode]);
  return replacement;
}
