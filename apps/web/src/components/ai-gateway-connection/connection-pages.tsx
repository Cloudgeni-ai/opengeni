import {
  ConnectionAccessFormPage,
  ConnectionAccessRows,
  useConnectionAccess,
} from "@/components/connection-access-settings";
import { ClaudeSignInPage } from "@/components/models/claude-signin";
import { ClaudeUsage } from "@/components/models/claude-usage";
import {
  ModelsFormPage,
  ProviderTile,
  useModelsListLabel,
} from "@opengeni/react/app/components/models/models-ui";
import { apiErrorAdvice, apiErrorDetails } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import {
  DetailAside,
  DetailAsideItem,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "@opengeni/react/ui/detail-page";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { KeyRoundIcon, UnplugIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import {
  CredentialFields,
  ProviderEndpointInput,
  SIGN_IN_CHOICES,
  useCredentialDraft,
} from "./credential-fields";
import { ProviderCustomModels } from "./custom-models";
import { ProviderDisconnectDialog, ReplaceKeyDialog } from "./key-dialogs";
import { providerStatus } from "./provider-status";
import type { ProviderConnection, ProviderConnectionView } from "./providers";

/**
 * The provider's page: key, custom models, and (once limited) the models it
 * serves. `onBack` leaves the page; without it the page has no back link.
 */
export function ProviderConnectionPage({
  state,
  scopeName,
  onBack,
  onConnect,
  onEditAccess,
  footnote,
  keys,
}: {
  state: ProviderConnection;
  /** The workspace's or organization's name. */
  scopeName?: ReactNode;
  /** A last quiet section, such as where else a key can be connected. */
  footnote?: ReactNode;
  /** A section after the models, such as an organization's several Anthropic API keys. */
  keys?: ReactNode;
  onBack?: (() => void) | undefined;
  onConnect: () => void;
  onEditAccess?: (() => void) | undefined;
}) {
  const listLabel = useModelsListLabel();
  const { config } = state;
  const status = providerStatus(state);
  const signIn = state.connected ? state.authMethod : undefined;
  const changeSignIn = (state.signInMethods?.length ?? 0) > 1;
  const [replacing, setReplacing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [removingKey, setRemovingKey] = useState(false);
  const access = useConnectionAccess({
    ...state.accessTarget,
    enabled: state.connected && Boolean(onEditAccess),
  });
  // "Models it can serve" shows only once this key is limited; Allowed models covers the rest.
  const showAccess =
    state.connected &&
    Boolean(onEditAccess) &&
    Boolean(
      access.error ||
      (access.data && (state.organization || access.data.policy.allowedModels !== null)),
    );
  const header = (
    <DetailPageHeader
      leading={<ProviderTile provider={config.mark ?? config.provider} />}
      title={config.title}
      chips={
        status.status === "loading" ? null : (
          <StatusBadge
            variant="outline"
            status={
              status.status === "connected"
                ? "connected"
                : status.status === "unavailable"
                  ? "unavailable"
                  : "off"
            }
          >
            {status.label}
          </StatusBadge>
        )
      }
      meta={[
        config.provider === "claude_subscription"
          ? "Claude plan"
          : signIn && signIn !== "api_key"
            ? SIGN_IN_CHOICES[signIn].title
            : state.hasKey === false
              ? "No API key"
              : "API key",
        scopeName ?? state.scopeLabel,
      ]}
      actions={
        state.canManageConnection ? (
          state.connected ? (
            <>
              <RowButton
                onClick={
                  config.provider === "claude_subscription" ? onConnect : () => setReplacing(true)
                }
                disabled={state.busy}
              >
                {config.provider === "claude_subscription"
                  ? "Sign in again"
                  : changeSignIn
                    ? "Change sign-in"
                    : state.hasKey === false
                      ? "Add key"
                      : "Replace key"}
              </RowButton>
              <MoreMenu label={`More actions for ${config.title}`}>
                {config.provider === "claude_subscription" ? (
                  <DropdownMenuItem onSelect={() => setReplacing(true)}>
                    Replace setup token
                  </DropdownMenuItem>
                ) : null}
                {state.removeKey && state.hasKey !== false ? (
                  <DropdownMenuItem onSelect={() => setRemovingKey(true)}>
                    Remove key
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem variant="destructive" onSelect={() => setDisconnecting(true)}>
                  <UnplugIcon />
                  Disconnect
                </DropdownMenuItem>
              </MoreMenu>
            </>
          ) : !state.error ? (
            <Button
              type="button"
              size="sm"
              onClick={onConnect}
              className="rounded-[10px] pointer-coarse:h-11"
            >
              Connect {config.title}
            </Button>
          ) : null
        ) : null
      }
    />
  );
  return (
    <DetailPage
      back={onBack ? { label: listLabel, onClick: onBack } : undefined}
      className={FLUSH_DETAIL_PAGE_CLASS}
    >
      {header}
      <DetailPageBody
        aside={
          <DetailAside label={`About ${config.title}`}>
            {signIn === "entra_client_secret" || signIn === "entra_deployment_identity" ? (
              <DetailAsideItem label="Signs in with" icon={<KeyRoundIcon />}>
                {signIn === "entra_client_secret"
                  ? "Microsoft Entra app, secret stored encrypted"
                  : "This deployment's identity"}
              </DetailAsideItem>
            ) : (
              <DetailAsideItem
                label={config.credentialLabelText ?? "API key"}
                icon={<KeyRoundIcon />}
              >
                {status.status === "loading"
                  ? "Loading…"
                  : status.status === "unavailable"
                    ? "Unavailable"
                    : state.connected
                      ? state.hasKey === false
                        ? "None"
                        : "Stored encrypted"
                      : "Not connected"}
              </DetailAsideItem>
            )}
            {(config.endpointField ?? config.endpointLabel) && state.connected && state.endpoint ? (
              <DetailAsideItem label={config.endpointField?.label ?? config.endpointLabel}>
                <span className="font-mono text-xs break-all">{state.endpoint}</span>
              </DetailAsideItem>
            ) : null}
            {/* Who it's for is in the header meta; the aside doesn't repeat it. */}
            <DetailAsideItem label="Billed to">{config.billedTo}</DetailAsideItem>
          </DetailAside>
        }
      >
        {state.error ? (
          <DetailSection>
            <ErrorMessage
              title={`Couldn't check ${config.title}.`}
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void state.refreshConnection()}
                  className="rounded-[10px] pointer-coarse:h-11"
                >
                  Try again
                </Button>
              }
              {...apiErrorDetails(state.error)}
            >
              {apiErrorAdvice(state.error)}
            </ErrorMessage>
          </DetailSection>
        ) : null}
        {!state.canManageConnection ? (
          <DetailSection>
            <p className="text-sm text-fg-muted">{config.connectionManagerDescription}</p>
          </DetailSection>
        ) : null}
        {state.claudeUsage && state.connected ? <ClaudeUsage state={state.claudeUsage} /> : null}
        <ProviderCustomModels state={state} />
        {keys ?? null}
        {showAccess && onEditAccess ? (
          <DetailSection title="Access">
            <SettingRowGroup className="-my-3">
              <ConnectionAccessRows
                access={access}
                organization={state.organization}
                canManage={state.canManageAccess}
                onEdit={onEditAccess}
              />
            </SettingRowGroup>
          </DetailSection>
        ) : null}
        {footnote ? <DetailSection>{footnote}</DetailSection> : null}
      </DetailPageBody>
      <ReplaceKeyDialog state={state} open={replacing} onOpenChange={setReplacing} />
      {state.removeKey ? (
        <ConfirmDialog
          open={removingKey}
          onOpenChange={setRemovingKey}
          title={`Remove the ${config.title} key?`}
          description="Opengeni stops sending a key to this endpoint. You can add one again at any time."
          confirmLabel="Remove key"
          pendingLabel="Removing…"
          onConfirm={async () => (await state.removeKey?.()) ?? false}
        />
      ) : null}
      <ProviderDisconnectDialog
        state={state}
        open={disconnecting}
        onOpenChange={setDisconnecting}
        onDisconnected={() => onBack?.()}
      />
    </DetailPage>
  );
}

/** The key step of Connect: one secret field, then the provider's page. */
/**
 * What a connect step needs from a provider's connection. The organization
 * hook, the workspace gateway hook and a workspace's own model keys
 * (useWorkspaceModelKeyConnect) all provide it, so a provider's connect step
 * is the same page wherever it is connected.
 */
export type ProviderConnectState = Pick<
  ProviderConnectionView,
  | "config"
  | "accessTarget"
  | "organization"
  | "connected"
  | "canManageConnection"
  | "saveKey"
  | "refreshConnection"
  | "signInMethods"
  | "authMethod"
  | "endpoint"
>;

export function ProviderConnectPage({
  state,
  onClose,
  onConnected,
  footerStart,
  fields,
  blockedReason,
  afterSave,
}: {
  state: ProviderConnectState;
  onClose: () => void;
  onConnected: () => void;
  footerStart?: ReactNode;
  /** Fields above the key, such as which workspaces can use it. */
  fields?: ReactNode;
  /** Why the key can't be saved yet (a choice above is incomplete). */
  blockedReason?: string | null;
  /** Runs once the key is saved, before its page opens (the form stays pending). */
  afterSave?: (() => Promise<void>) | undefined;
}) {
  const listLabel = useModelsListLabel();
  const { config } = state;
  const [endpoint, setEndpoint] = useState(state.endpoint ?? "");
  // A new connection names its first model here; replacing a key keeps its models.
  const modelField = state.connected ? undefined : config.firstModelField;
  const [model, setModel] = useState(modelField?.initialValue ?? "");
  // The model a pasted address named, kept in step with the address until edited.
  const modelFromEndpoint = useRef<string | null>(null);
  const [checked, setChecked] = useState({ model: false });
  const [error, setError] = useState<string | null>(null);
  const credential = useCredentialDraft(state);
  const endpointField = config.endpointField;
  const readEndpoint = endpointField?.read?.(endpoint) ?? null;
  const endpointToSave = readEndpoint?.endpoint ?? endpoint.trim();
  const endpointBlocked = Boolean(endpointField?.validate(endpointToSave));
  const modelProblem = modelField ? modelField.validate(model.trim()) : null;
  if (config.provider === "claude_subscription")
    return (
      <ClaudeSignInPage
        key={`${state.organization}:${state.accessTarget.organizationId ?? state.accessTarget.workspaceId}`}
        state={state}
        onClose={onClose}
        onConnected={onConnected}
        footerStart={footerStart}
        fields={fields}
        blockedReason={blockedReason}
        afterSave={afterSave}
      />
    );
  const checksFirst = Boolean(modelField);
  return (
    <ModelsFormPage
      connectStep
      backLabel={state.connected ? config.title : listLabel}
      headerAside={<ProviderTile provider={config.mark ?? config.provider} />}
      title={
        state.connected
          ? credential.choices.length > 1
            ? `Change how ${config.title} signs in`
            : `Replace ${config.title} API key`
          : `Connect ${config.title}`
      }
      description={(!state.connected && config.connectSummary) || config.summary}
      onClose={onClose}
      submitLabel={state.connected ? "Save replacement" : `Connect ${config.title}`}
      pendingLabel={checksFirst ? "Checking connection…" : "Connecting…"}
      submitAnalyticsAction={config.analyticsAction}
      submitDisabled={
        !credential.ready ||
        endpointBlocked ||
        Boolean(modelProblem) ||
        !state.canManageConnection ||
        Boolean(blockedReason)
      }
      disabledReason={
        state.canManageConnection
          ? (blockedReason ?? undefined)
          : "Only people who can manage connections can add a key."
      }
      footerStart={
        // A key checked before saving always says so, wherever it is connected.
        (footerStart === false && checksFirst ? undefined : footerStart) ??
        (checksFirst
          ? "We’ll check it with a short test message before saving."
          : state.organization
            ? "Shared with your organization’s workspaces. You can limit access on the account page."
            : undefined)
      }
      error={error}
      onSubmit={async () => {
        setError(null);
        const saved = await state.saveKey(credential.key, {
          ...(endpointField ? { endpoint: endpointToSave } : {}),
          ...(credential.authentication ? { authentication: credential.authentication } : {}),
          ...(modelField ? { models: [model.trim()] } : {}),
          reportError: setError,
        });
        if (saved) await afterSave?.();
        return saved;
      }}
      onSubmitted={onConnected}
    >
      <FieldStack>
        {fields}
        {endpointField ? (
          <ProviderEndpointInput
            field={endpointField}
            value={endpoint}
            onChange={(value) => {
              setEndpoint(value);
              setError(null);
              // A pasted Target URI names its deployment: fill it in, unless
              // the person already typed another one.
              const named = endpointField.read?.(value)?.model ?? null;
              if (named !== null || modelFromEndpoint.current !== null) {
                setModel((current) =>
                  current.trim() === "" || current === modelFromEndpoint.current
                    ? (named ?? "")
                    : current,
                );
              }
              modelFromEndpoint.current = named;
            }}
            reading={
              readEndpoint && readEndpoint.endpoint !== endpoint.trim().replace(/\/+$/, "")
                ? readEndpoint.endpoint
                : null
            }
          />
        ) : null}
        {modelField ? (
          <Field
            label={modelField.label}
            hint={modelField.hint}
            error={checked.model && model.trim() && modelProblem ? modelProblem : undefined}
            required
          >
            <TextInput
              mono
              aria-label={config.customModelInputAriaLabel}
              value={model}
              placeholder={modelField.placeholder}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => {
                setModel(event.target.value);
                setError(null);
              }}
              onBlur={() => setChecked({ model: true })}
            />
          </Field>
        ) : null}
        <CredentialFields
          state={state}
          draft={credential}
          keyLabel={config.credentialLabelText ?? "API key"}
          storedHint={
            checksFirst
              ? "It is stored encrypted and never shown again."
              : credential.method === "api_key"
                ? "It is stored encrypted. Connecting makes no model calls."
                : "It is stored encrypted. Connecting signs in once to check it and makes no model calls."
          }
        />
      </FieldStack>
    </ModelsFormPage>
  );
}

/** What "Models it can serve" edits for this provider. */
export function ProviderAccessPage({
  state,
  organizationName,
  onClose,
}: {
  state: ProviderConnection;
  organizationName?: string | undefined;
  onClose: () => void;
}) {
  const access = useConnectionAccess(state.accessTarget);
  return (
    <ConnectionAccessFormPage
      access={access}
      organization={state.organization}
      organizationName={organizationName}
      canManage={state.canManageAccess}
      name={state.config.title}
      onClose={onClose}
    />
  );
}
