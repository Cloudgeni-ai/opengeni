import type { ChangeConnectorAddressRequest } from "@opengeni/contracts";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { useEffect, useState } from "react";

import { HeaderFields, headerIssue, type Header } from "@/components/connector-header-fields";

/* ----------------------------------------------------------------------------
   Change a custom connector's address in place. It stays the same connector:
   tool names, tool choices and chats are kept. The one real question is the
   saved sign-in, which is asked only when it could reach another host.
   -------------------------------------------------------------------------- */

/** How the connector signs in today: nothing, a shared key or account, or each person's own. */
export type ConnectorAddressSignInKind = "none" | "key" | "shared_account" | "personal";

type SignInChoice = "keep" | "new";

function parsedUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    return /^https?:$/u.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/**
 * What the saved sign-in needs at the new address: nothing to ask, or a
 * choice. A key follows a change of path on the same server; everything else
 * shared is asked about.
 */
export function connectorAddressNeedsChoice(
  signIn: ConnectorAddressSignInKind,
  currentUrl: string,
  nextUrl: string,
): boolean {
  const current = parsedUrl(currentUrl);
  const next = parsedUrl(nextUrl);
  if (!next || next.href === current?.href) return false;
  if (signIn === "shared_account") return true;
  return signIn === "key" && next.origin !== current?.origin;
}

export function ChangeConnectorAddressDialog({
  open,
  onOpenChange,
  name,
  endpointUrl,
  signIn: knownSignIn,
  headerName = "Authorization",
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  endpointUrl: string;
  /** A function reads it when the dialog opens. */
  signIn: ConnectorAddressSignInKind | (() => Promise<ConnectorAddressSignInKind>);
  /** The header its key is sent in today. */
  headerName?: string | undefined;
  onSave: (request: ChangeConnectorAddressRequest) => Promise<void>;
}) {
  const [address, setAddress] = useState(endpointUrl);
  const [choice, setChoice] = useState<SignInChoice | null>(null);
  const [header, setHeader] = useState<Header>({ name: headerName, value: "" });
  const [errors, setErrors] = useState<{ address?: string; choice?: string; header?: string }>({});
  const [readSignIn, setReadSignIn] = useState<ConnectorAddressSignInKind | null>(null);
  const [readError, setReadError] = useState<unknown>(null);
  useEffect(() => {
    if (!open) return;
    setAddress(endpointUrl);
    setChoice(null);
    setHeader({ name: headerName, value: "" });
    setErrors({});
    setReadError(null);
    if (typeof knownSignIn === "string") return;
    let current = true;
    setReadSignIn(null);
    knownSignIn().then(
      (value) => current && setReadSignIn(value),
      (error: unknown) => current && setReadError(error),
    );
    return () => {
      current = false;
    };
    // The dialog starts over each time it opens, and only then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const signIn = typeof knownSignIn === "string" ? knownSignIn : readSignIn;
  const next = parsedUrl(address);
  const asks = signIn !== null && connectorAddressNeedsChoice(signIn, endpointUrl, address);
  const host = next?.host ?? "the new address";
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title="Change server address"
      description={`${name} stays the same connector: its tools keep their names and approval choices, and chats keep working.`}
      submitLabel="Change address"
      pendingLabel="Checking…"
      loading={signIn === null && readError === null}
      loadingFields={1}
      error={
        readError
          ? "Couldn't read how this connector signs in. Close this and try again."
          : undefined
      }
      submitDisabled={signIn === null}
      onSubmit={async () => {
        const target = address.trim();
        const issues = {
          ...(!next
            ? { address: "Enter the full address, starting with https://." }
            : target === endpointUrl
              ? { address: "The connector is already at this address." }
              : {}),
          ...(asks && !choice ? { choice: "Choose how it signs in at the new address." } : {}),
          ...(asks && signIn === "key" && choice === "new" && headerIssue(header)
            ? { header: headerIssue(header) }
            : {}),
        };
        setErrors(issues);
        if (Object.keys(issues).length) return false;
        await onSave({
          currentEndpointUrl: endpointUrl,
          endpointUrl: target,
          ...(asks && choice === "keep" ? { keepSavedSignIn: true } : {}),
          ...(asks && signIn === "key" && choice === "new"
            ? { headers: { [header.name.trim()]: header.value.trim() } }
            : {}),
        });
        return true;
      }}
      onSubmitted={() => onOpenChange(false)}
    >
      <FieldStack>
        <Field
          label="Server address"
          error={errors.address}
          hint={
            signIn === "personal"
              ? "The server is checked before anything is saved. Each person signs in once more at the new address."
              : "The server is checked before anything is saved."
          }
        >
          <TextInput
            type="url"
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              // Agreeing to send a sign-in is about one host only.
              setChoice(null);
              setErrors({});
            }}
            placeholder="https://mcp.example.com/mcp"
            maxLength={2048}
            mono
            suppressAutofill
          />
        </Field>
        {asks ? (
          <ChoiceCards
            label={
              signIn === "key"
                ? "Which key should it use there?"
                : "How should the shared account sign in there?"
            }
            value={choice ?? ""}
            onValueChange={(value) => {
              setChoice(value as SignInChoice);
              setErrors({});
            }}
            error={errors.choice}
          >
            {signIn === "key" ? (
              <ChoiceCard
                value="new"
                title="A new key"
                description={`The saved key is replaced and never sent to ${host}.`}
              />
            ) : (
              <ChoiceCard
                value="new"
                title="Sign in again"
                description={`The saved sign-in is never sent to ${host}. The connector pauses until someone reconnects it.`}
              />
            )}
            <ChoiceCard
              value="keep"
              title={signIn === "key" ? "The saved key" : "Keep the saved sign-in"}
              description={`It will be sent to ${host}. Choose this only if you trust that server with it.`}
            />
          </ChoiceCards>
        ) : null}
        {asks && signIn === "key" && choice === "new" ? (
          <HeaderFields
            header={header}
            onChange={(value) => {
              setHeader(value);
              setErrors({});
            }}
            error={errors.header}
          />
        ) : null}
      </FieldStack>
    </FormDialog>
  );
}
