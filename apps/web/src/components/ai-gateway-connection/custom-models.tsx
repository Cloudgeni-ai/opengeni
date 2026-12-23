import { CLAUDE_MODEL_CHOICES, claudeModelLabel } from "@/components/models/claude-setup";
import { apiErrorAdvice, apiErrorDetails } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { TextInput } from "@opengeni/react/ui/field";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Loader2Icon, MinusCircleIcon, PlusIcon } from "lucide-react";
import { useId } from "react";
import type { ReadOnlyProviderCatalog } from "./provider-status";
import type { ProviderConnection } from "./providers";

function ProviderCatalogModels({
  state,
  catalog,
}: {
  state: ProviderConnection;
  catalog: ReadOnlyProviderCatalog;
}) {
  return (
    <DetailSection
      title={state.config.customModelsHeading}
      description="Models made available by the organization. Ask an owner or admin to change them."
    >
      {catalog.loading ? (
        <p className="text-sm text-fg-muted">Loading models…</p>
      ) : catalog.error ? (
        <p role="alert" className="text-sm text-danger">
          Couldn’t load models.
        </p>
      ) : catalog.models.length ? (
        <SettingRowGroup>
          {catalog.models.map((model) => (
            <SettingRow
              key={model.id}
              label={model.label}
              description="Uses the connected Claude subscription"
            />
          ))}
        </SettingRowGroup>
      ) : (
        <p className="text-sm text-fg-muted">No models available here.</p>
      )}
    </DetailSection>
  );
}

export function ProviderCustomModels({
  state,
  readOnlyCatalog,
}: {
  state: ProviderConnection;
  readOnlyCatalog?: ReadOnlyProviderCatalog | undefined;
}) {
  const { config } = state;
  const modelSlugHelpId = useId();
  if (readOnlyCatalog) return <ProviderCatalogModels state={state} catalog={readOnlyCatalog} />;
  const isClaude = config.provider === "anthropic" || config.provider === "claude_subscription";
  const noun = config.customModelNoun ?? "model";
  // Some providers check each model against the connected key, so it comes first.
  const addAfterConnect =
    config.customModelsAfterConnect && !state.connected ? config.customModelsAfterConnect : null;
  const readiness = state.error
    ? config.unavailableModelDescription
    : state.connected
      ? config.readyModelDescription
      : config.waitingModelDescription;
  return (
    <DetailSection title={config.customModelsHeading} description={config.customModelsDescription}>
      <div className="flex min-w-0 flex-col gap-4">
        {isClaude && state.canManageCustomModels ? (
          <SettingRowGroup>
            {CLAUDE_MODEL_CHOICES.filter(
              (model) =>
                !state.customModels.some((current) => current.upstreamModelId === model.id),
            ).map((model) => (
              <SettingRow
                key={model.id}
                label={model.label}
                description="Available if included in your account"
                control={
                  <RowButton
                    disabled={state.modelBusy || !state.customModelsLoaded}
                    onClick={() => void state.addCustomModel(model.id)}
                  >
                    <PlusIcon aria-hidden="true" />
                    Add
                  </RowButton>
                }
              />
            ))}
          </SettingRowGroup>
        ) : null}
        {state.canManageCustomModels && addAfterConnect ? (
          <p className="text-sm text-fg-muted">{addAfterConnect}</p>
        ) : state.canManageCustomModels ? (
          <Disclosure
            title={
              isClaude
                ? "Add another Claude model"
                : noun === "model"
                  ? "Add a custom model"
                  : `Add a ${noun}`
            }
            defaultOpen={!isClaude}
          >
            <div ref={state.addWorkflowRef} className="flex min-w-0 flex-col gap-1.5">
              {state.modelKind ? (
                <SegmentedControl
                  size="sm"
                  aria-label={`What the ${noun} serves`}
                  options={[
                    { value: "chat", label: "Chat" },
                    { value: "embedding", label: "Embeddings" },
                  ]}
                  value={state.modelKind.value}
                  onValueChange={state.modelKind.set}
                  disabled={state.modelBusy}
                  className="mb-1 self-start"
                />
              ) : null}
              <div className="flex min-w-0 gap-2">
                <TextInput
                  ref={state.modelInputRef}
                  mono
                  value={state.modelSlug}
                  onChange={(event) => state.setModelSlug(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !state.modelBusy) {
                      event.preventDefault();
                      void state.addCustomModel();
                    }
                  }}
                  disabled={state.modelBusy}
                  className="min-w-0 flex-1"
                  placeholder={state.modelSlugPlaceholder ?? config.customModelPlaceholder}
                  aria-label={config.customModelInputAriaLabel}
                  aria-describedby={modelSlugHelpId}
                  aria-invalid={state.modelSlugInvalid || undefined}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={state.modelBusy || !state.modelSlugValid || state.modelSlugExists}
                  onClick={() => void state.addCustomModel()}
                  className="h-9 rounded-[10px] pointer-coarse:h-11"
                >
                  {state.modelBusy ? (
                    <Loader2Icon aria-hidden="true" className="motion-safe:animate-spin" />
                  ) : (
                    <PlusIcon aria-hidden="true" />
                  )}
                  {`Add ${noun}`}
                </Button>
              </div>
              <p
                id={modelSlugHelpId}
                className={
                  state.modelSlugInvalid
                    ? "text-xs leading-4.5 text-danger"
                    : "text-xs leading-4.5 text-fg-muted"
                }
                aria-live="polite"
                aria-atomic="true"
              >
                {state.modelSlugHelp}
              </p>
            </div>
          </Disclosure>
        ) : null}

        {state.customModelsError ? (
          <ErrorMessage
            title="Couldn't load custom models."
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={state.modelBusy}
                onClick={() => void state.refreshCustomModels()}
                className="rounded-[10px] pointer-coarse:h-11"
              >
                Try again
              </Button>
            }
            {...apiErrorDetails(state.customModelsError)}
          >
            {apiErrorAdvice(state.customModelsError)}
          </ErrorMessage>
        ) : null}

        {state.customModelsLoaded &&
        !state.customModelsError &&
        state.customModels.length === 0 &&
        !(state.canManageCustomModels && addAfterConnect) ? (
          <p className="text-sm text-fg-muted">{config.emptyCustomModelsDescription}</p>
        ) : null}

        {state.customModelsLoaded && !state.customModelsError && state.customModels.length > 0 ? (
          <SettingRowGroup
            role="list"
            aria-label={`${config.customModelNoun ? config.customModelsHeading : "Custom models"} on ${config.title}`}
            className="-mb-3"
          >
            {state.customModels.map((model) => (
              <SettingRow
                key={model.id}
                role="listitem"
                label={
                  <span>
                    {model.label ??
                      (isClaude ? claudeModelLabel(model.upstreamModelId) : model.upstreamModelId)}
                  </span>
                }
                description={
                  state.customModelDetail ? (
                    <>
                      <span className="block">{readiness}</span>
                      <span className="block">{state.customModelDetail(model)}</span>
                    </>
                  ) : (
                    readiness
                  )
                }
                control={
                  state.canManageCustomModels ? (
                    <span className="flex items-center gap-1">
                      {state.customModelAction?.(model)}
                      <Button
                        ref={(node) => {
                          if (node) state.removeButtonRefs.current.set(model.id, node);
                          else state.removeButtonRefs.current.delete(model.id);
                        }}
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        className="-mr-1.5 rounded-[10px] text-fg-subtle hover:text-danger pointer-coarse:size-11"
                        disabled={state.removingModelId !== null}
                        aria-label={`Remove ${model.upstreamModelId}`}
                        onClick={() => {
                          state.removeFocusTargetRef.current =
                            state.removeButtonRefs.current.get(model.id) ??
                            state.modelInputRef.current;
                          state.restoreRemovalFocusRef.current = true;
                          state.setModelPendingRemoval(model);
                        }}
                      >
                        {state.removingModelId === model.id ? (
                          <Loader2Icon aria-hidden="true" className="motion-safe:animate-spin" />
                        ) : (
                          <MinusCircleIcon aria-hidden="true" />
                        )}
                      </Button>
                    </span>
                  ) : null
                }
              />
            ))}
          </SettingRowGroup>
        ) : null}
      </div>
      <ConfirmDialog
        open={state.modelPendingRemoval !== null}
        onOpenChange={(next) => {
          if (!next) state.setModelPendingRemoval(null);
        }}
        title={
          state.modelPendingRemoval ? (
            <>
              Remove {config.modelToastName} “
              <span className="break-all">{state.modelPendingRemoval.upstreamModelId}</span>”?
            </>
          ) : (
            `Remove ${config.modelToastName}?`
          )
        }
        description="It disappears from new selections. Work already running and existing chats keep it."
        confirmLabel={`Remove ${noun}`}
        restoreFocusRef={state.removeFocusTargetRef}
        restoreFocusFallbackRef={state.modelInputRef}
        onConfirm={async () =>
          state.modelPendingRemoval
            ? await state.removeCustomModel(state.modelPendingRemoval)
            : false
        }
      />
    </DetailSection>
  );
}
