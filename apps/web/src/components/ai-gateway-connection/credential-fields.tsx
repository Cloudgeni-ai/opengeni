import { SecretInput } from "@/components/ui/secret-field";
import {
  type OrganizationModelProviderAuthMethod,
  OrganizationModelProviderEntraAuthentication,
} from "@opengeni/contracts";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { Field, TextInput } from "@opengeni/react/ui/field";
import { useCallback, useState } from "react";
import type { ProviderConnection, ProviderEndpointField } from "./providers";

/** The resource endpoint saved next to the key, for providers that need one. */
export function ProviderEndpointInput({
  field,
  value,
  onChange,
  reading = null,
}: {
  field: ProviderEndpointField;
  value: string;
  onChange: (value: string) => void;
  /** The endpoint a pasted address amounts to, when it isn't the value itself. */
  reading?: string | null;
}) {
  // Judged once the person leaves the field, not while the URL is half typed.
  const [checked, setChecked] = useState(false);
  const problem = value.trim() ? field.validate(reading ?? value) : null;
  return (
    <Field
      label={field.label}
      hint={reading && !problem ? `Connects to ${reading}.` : field.hint}
      error={checked && problem ? problem : undefined}
      required
    >
      <TextInput
        mono
        type="url"
        inputMode="url"
        value={value}
        placeholder={field.placeholder}
        aria-label={field.ariaLabel}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => setChecked(true)}
      />
    </Field>
  );
}

/* ----------------------------------------------------------------------------
   How a connection signs in. Most providers take one key; Azure OpenAI can
   instead sign in with Microsoft Entra ID, as the organization's own app
   (tenant, application and client secret) or as this deployment's identity
   when the operator offers it.
   -------------------------------------------------------------------------- */

export const SIGN_IN_CHOICES: Record<
  OrganizationModelProviderAuthMethod,
  { title: string; description: string }
> = {
  api_key: {
    title: "API key",
    description: "A key from the resource’s Keys and Endpoint page.",
  },
  entra_client_secret: {
    title: "Microsoft Entra app",
    description:
      "An app registration and its client secret. Works when key access is turned off on the resource.",
  },
  entra_deployment_identity: {
    title: "This deployment's identity",
    description:
      "Signs in as the identity this deployment runs as. No secret to enter or rotate here.",
  },
};

const ENTRA_ROLE_HINT =
  "Give it the Cognitive Services OpenAI User role on the Azure OpenAI resource.";

type CredentialDraft = ReturnType<typeof useCredentialDraft>;

/** The credential being typed, and the sign-in it amounts to once complete. */
export function useCredentialDraft(
  state: Pick<ProviderConnection, "signInMethods" | "authMethod">,
) {
  const choices = state.signInMethods ?? ["api_key"];
  const initial =
    state.authMethod && choices.includes(state.authMethod) ? state.authMethod : "api_key";
  const [method, setMethod] = useState<OrganizationModelProviderAuthMethod>(initial);
  const [key, setKey] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const reset = useCallback(() => {
    setMethod(initial);
    setKey("");
    setTenantId("");
    setClientId("");
    setClientSecret("");
  }, [initial]);
  const parsed =
    method === "entra_client_secret"
      ? OrganizationModelProviderEntraAuthentication.safeParse({
          method,
          tenantId: tenantId.trim(),
          clientId: clientId.trim(),
          clientSecret,
        })
      : method === "entra_deployment_identity"
        ? OrganizationModelProviderEntraAuthentication.safeParse({ method })
        : null;
  const authentication = parsed?.success ? parsed.data : undefined;
  return {
    choices,
    method: choices.includes(method) ? method : "api_key",
    setMethod,
    key: method === "api_key" ? key : "",
    setKey,
    tenantId,
    setTenantId,
    clientId,
    setClientId,
    clientSecret,
    setClientSecret,
    reset,
    authentication,
    ready: method === "api_key" ? Boolean(key.trim()) : authentication !== undefined,
  };
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A plain identifier field, judged once the person leaves it. */
function EntraIdInput({
  label,
  hint,
  value,
  placeholder,
  problem,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  placeholder: string;
  problem: string | null;
  onChange: (value: string) => void;
}) {
  const [checked, setChecked] = useState(false);
  return (
    <Field
      label={label}
      hint={hint}
      error={checked && value.trim() && problem ? problem : undefined}
      required
    >
      <TextInput
        mono
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => setChecked(true)}
      />
    </Field>
  );
}

/** The sign-in choice (when there is one) and the fields of the chosen way. */
export function CredentialFields({
  state,
  draft,
  keyLabel,
  storedHint,
}: {
  state: Pick<ProviderConnection, "config">;
  draft: CredentialDraft;
  keyLabel: string;
  storedHint: string;
}) {
  const { config } = state;
  return (
    <>
      {draft.choices.length > 1 ? (
        <Field
          label="How it signs in"
          group
          hint={
            draft.method === "entra_deployment_identity"
              ? "The deployment operator manages this identity. Ask them which identity it is, and give it the Cognitive Services OpenAI User role on the Azure OpenAI resource."
              : undefined
          }
        >
          <ChoiceCards
            value={draft.method}
            onValueChange={(value) => draft.setMethod(value as OrganizationModelProviderAuthMethod)}
            aria-label="How it signs in"
          >
            {draft.choices.map((choice) => (
              <ChoiceCard
                key={choice}
                value={choice}
                title={SIGN_IN_CHOICES[choice].title}
                description={SIGN_IN_CHOICES[choice].description}
              />
            ))}
          </ChoiceCards>
        </Field>
      ) : null}
      {draft.method === "api_key" ? (
        <Field label={keyLabel} hint={`${config.keyHelp} ${storedHint}`}>
          <SecretInput
            value={draft.key}
            autoComplete="off"
            aria-label={config.keyAriaLabel}
            onChange={(event) => draft.setKey(event.target.value)}
          />
        </Field>
      ) : draft.method === "entra_client_secret" ? (
        <>
          <EntraIdInput
            label="Directory (tenant) ID"
            hint="On the app registration’s Overview page in Microsoft Entra ID."
            placeholder="00000000-0000-0000-0000-000000000000"
            value={draft.tenantId}
            problem={
              GUID_PATTERN.test(draft.tenantId.trim()) ||
              /^[^\s/]+\.[^\s/]+$/u.test(draft.tenantId.trim())
                ? null
                : "Enter the directory (tenant) ID, or a domain such as contoso.onmicrosoft.com."
            }
            onChange={draft.setTenantId}
          />
          <EntraIdInput
            label="Application (client) ID"
            hint="On the same Overview page."
            placeholder="00000000-0000-0000-0000-000000000000"
            value={draft.clientId}
            problem={
              GUID_PATTERN.test(draft.clientId.trim())
                ? null
                : "Enter the application (client) ID, such as 00000000-0000-0000-0000-000000000000."
            }
            onChange={draft.setClientId}
          />
          <Field
            label="Client secret"
            hint={`The secret’s Value from Certificates & secrets. ${ENTRA_ROLE_HINT} ${storedHint}`}
          >
            <SecretInput
              value={draft.clientSecret}
              autoComplete="off"
              aria-label={`${config.title} client secret`}
              onChange={(event) => draft.setClientSecret(event.target.value)}
            />
          </Field>
        </>
      ) : null}
    </>
  );
}
