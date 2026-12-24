import { ProviderTile } from "@opengeni/react/app/components/models/models-ui";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { FieldStack } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { useEffect, useState } from "react";
import { CredentialFields, ProviderEndpointInput, useCredentialDraft } from "./credential-fields";
import type { ProviderConnection } from "./providers";

export function ReplaceKeyDialog({
  state,
  open,
  onOpenChange,
}: {
  state: ProviderConnection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { config } = state;
  const [endpoint, setEndpoint] = useState(state.endpoint ?? "");
  const credential = useCredentialDraft(state);
  const { reset } = credential;
  useEffect(() => {
    if (!open) {
      reset();
      setEndpoint(state.endpoint ?? "");
    }
  }, [open, state.endpoint, reset]);
  // A pasted Foundry or Cognitive Services address, or a Target URI, is read
  // as the resource's endpoint, as when connecting.
  const readEndpoint = config.endpointField?.read?.(endpoint)?.endpoint ?? null;
  const endpointToSave = readEndpoint ?? endpoint.trim();
  const endpointBlocked = Boolean(config.endpointField?.validate(endpointToSave));
  const choosing = credential.choices.length > 1;
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      leading={<ProviderTile provider={config.mark ?? config.provider} />}
      title={
        config.provider === "claude_subscription"
          ? "Replace Claude setup token"
          : choosing
            ? `Change how ${config.title} signs in`
            : state.hasKey === false
              ? `Add a key to ${config.title}`
              : `Replace the ${config.title} key`
      }
      description={
        state.hasKey === false
          ? "New work uses the key right away."
          : "New work uses the new credential right away. Work already running finishes on the old one."
      }
      submitLabel={
        config.provider === "claude_subscription"
          ? "Replace token"
          : choosing
            ? "Save sign-in"
            : state.hasKey === false
              ? "Add key"
              : "Replace key"
      }
      pendingLabel="Saving…"
      submitDisabled={!credential.ready || endpointBlocked}
      onSubmit={async () =>
        await state.saveKey(credential.key, {
          ...(config.endpointField ? { endpoint: endpointToSave } : {}),
          ...(credential.authentication ? { authentication: credential.authentication } : {}),
        })
      }
      onSubmitted={() => onOpenChange(false)}
    >
      <FieldStack>
        {config.endpointField ? (
          <ProviderEndpointInput
            field={config.endpointField}
            value={endpoint}
            onChange={setEndpoint}
            reading={
              readEndpoint && readEndpoint !== endpoint.trim().replace(/\/+$/, "")
                ? readEndpoint
                : null
            }
          />
        ) : null}
        <CredentialFields
          state={state}
          draft={credential}
          keyLabel={
            config.provider === "claude_subscription"
              ? "Setup token"
              : (config.credentialLabelText ?? "API key")
          }
          storedHint="It's stored encrypted and never shown again."
        />
      </FieldStack>
    </FormDialog>
  );
}

export function ProviderDisconnectDialog({
  state,
  open,
  onOpenChange,
  onDisconnected,
}: {
  state: ProviderConnection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDisconnected: () => void;
}) {
  const { config } = state;
  const models = state.customModels.length;
  return (
    <DestructiveConfirm
      open={open}
      onOpenChange={onOpenChange}
      title={`Disconnect ${config.title}?`}
      consequences={[
        models > 0
          ? `The ${models === 1 ? "model" : `${models} models`} using this connection stop working for new work.`
          : `Models billed to ${config.title} stop working for new work.`,
        "Work already running finishes first.",
        config.provider === "claude_subscription"
          ? "The saved token is removed from Opengeni. Your Claude subscription stays active."
          : state.authMethod === "entra_client_secret"
            ? "The saved client secret is removed from Opengeni. You can connect again at any time."
            : state.authMethod === "entra_deployment_identity"
              ? "Opengeni stops signing in as this deployment's identity here. You can connect again at any time."
              : "The saved API key is removed from Opengeni. You can reconnect with a valid key.",
      ]}
      confirmLabel="Disconnect"
      pendingLabel="Disconnecting…"
      onConfirm={async () => {
        const done = await state.disconnect();
        if (done) onDisconnected();
        return done;
      }}
    />
  );
}
