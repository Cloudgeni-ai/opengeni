import { CopyIcon, Loader2Icon, Trash2Icon } from "lucide-react";
import { useState, type FormEvent } from "react";

import {
  customApiOAuthAppDraft,
  customApiOAuthAppRequest,
  sameCustomApiOAuthAppRevision,
  type CustomApiOAuthAppDraft,
} from "@/components/capabilities/custom-api-flow";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { Input } from "@opengeni/react/ui/input";
import { Label } from "@opengeni/react/ui/label";
import type { CustomApiOAuthApp, SaveCustomApiOAuthAppRequest } from "@opengeni/react/app/types";

/**
 * The sign-in app an administrator sets up for one custom API provider domain,
 * so each member can sign in to that API with their own account. The client
 * secret is write-only: the form never shows a stored one.
 */
export function CustomApiOAuthAppForm({
  providerDomain,
  app,
  redirectUri,
  declaredScopes,
  busy,
  onSave,
  onDelete,
  onCancel,
}: {
  providerDomain: string;
  app: CustomApiOAuthApp | null;
  redirectUri: string | null;
  declaredScopes: readonly string[];
  busy: boolean;
  onSave: (request: SaveCustomApiOAuthAppRequest) => void;
  /** Resolves whether the app was removed; false keeps the confirmation open. */
  onDelete: (app: CustomApiOAuthApp) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // The draft, the kept-secret check and the expected version all come from
  // the app as it was when the editor opened. A newer revision arriving later
  // (another administrator's change, or a fresh list after a cached one) is
  // never applied to this draft: the administrator reloads it explicitly.
  const [base, setBase] = useState<CustomApiOAuthApp | null>(app);
  const [draft, setDraft] = useState<CustomApiOAuthAppDraft>(() =>
    customApiOAuthAppDraft(app, declaredScopes),
  );
  const [error, setError] = useState<string | null>(null);
  const update = (patch: Partial<CustomApiOAuthAppDraft>) => setDraft({ ...draft, ...patch });
  const changedElsewhere = !sameCustomApiOAuthAppRevision(base, app);

  function reload() {
    setBase(app);
    setDraft(customApiOAuthAppDraft(app, declaredScopes));
    setError(null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (changedElsewhere) return;
    const result = customApiOAuthAppRequest(draft, base);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setError(null);
    onSave(result.request);
  }

  const publicClient = draft.tokenEndpointAuthMethod === "none";
  return (
    <form
      className="grid gap-4 rounded-xl border border-border bg-bg/50 p-4"
      onSubmit={submit}
      aria-label={`Sign-in app for ${providerDomain}`}
    >
      <div>
        <h4 className="text-sm font-semibold text-fg">Sign-in app for {providerDomain}</h4>
        <p className="mt-1 text-xs leading-5 text-fg-muted">
          Register an OAuth app with the API's sign-in server, then enter its details here. Each
          member then signs in with their own account.
        </p>
      </div>

      {redirectUri ? (
        <div className="grid gap-1.5">
          <Label htmlFor="custom-oauth-redirect-uri">Redirect URI to register</Label>
          <div className="flex gap-2">
            <Input id="custom-oauth-redirect-uri" value={redirectUri} readOnly />
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="Copy redirect URI"
              onClick={() => void navigator.clipboard?.writeText(redirectUri)}
            >
              <CopyIcon />
            </Button>
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <FormField
          id="custom-oauth-authorization-url"
          label="Authorization URL"
          value={draft.authorizationUrl}
          placeholder="https://login.example.com/oauth2/authorize"
          onChange={(authorizationUrl) => update({ authorizationUrl })}
        />
        <FormField
          id="custom-oauth-token-url"
          label="Token URL"
          value={draft.tokenUrl}
          placeholder="https://login.example.com/oauth2/token"
          onChange={(tokenUrl) => update({ tokenUrl })}
        />
        <FormField
          id="custom-oauth-client-id"
          label="Client ID"
          value={draft.clientId}
          onChange={(clientId) => update({ clientId })}
        />
        <div className="grid gap-1.5">
          <Label htmlFor="custom-oauth-auth-method">Client authentication</Label>
          <select
            id="custom-oauth-auth-method"
            value={draft.tokenEndpointAuthMethod}
            onChange={(event) =>
              update({
                tokenEndpointAuthMethod: event.target
                  .value as CustomApiOAuthAppDraft["tokenEndpointAuthMethod"],
              })
            }
            className="h-9 rounded-md border border-border bg-transparent px-3 text-sm text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-input/30"
          >
            <option value="client_secret_post">Client secret in the request body</option>
            <option value="client_secret_basic">Client secret in HTTP Basic</option>
            <option value="none">Public client (no secret)</option>
          </select>
        </div>
      </div>

      {publicClient ? null : (
        <FormField
          id="custom-oauth-client-secret"
          label="Client secret"
          value={draft.clientSecret}
          type="password"
          autoComplete="new-password"
          placeholder={base?.hasClientSecret ? "Stored. Leave empty to keep it." : ""}
          onChange={(clientSecret) => update({ clientSecret })}
        />
      )}

      <FormField
        id="custom-oauth-scopes"
        label="Scopes (separated by spaces)"
        value={draft.scopes}
        placeholder="offline_access openid api://example/access_as_user"
        onChange={(scopes) => update({ scopes })}
      />

      <div className="grid gap-2">
        <label className="flex items-start gap-3 text-xs text-fg">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-brand"
            checked={draft.sendResourceParameter}
            onChange={(event) => update({ sendResourceParameter: event.target.checked })}
          />
          <span>
            <span className="font-medium">Send the resource parameter (RFC 8707)</span>
            <span className="mt-0.5 block text-2xs leading-4 text-fg-muted">
              Leave this off unless the sign-in server asks for it. Microsoft Entra ID v2 takes the
              API from the scopes instead.
            </span>
          </span>
        </label>
        {draft.sendResourceParameter ? (
          <FormField
            id="custom-oauth-resource"
            label="Resource"
            value={draft.resource}
            placeholder="https://api.example.com"
            onChange={(resource) => update({ resource })}
          />
        ) : null}
      </div>

      {changedElsewhere ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-xs leading-5 text-status-waiting"
        >
          <span>
            {app
              ? "Someone changed this sign-in app since you opened it."
              : "Someone removed this sign-in app since you opened it."}{" "}
            Load the current settings before saving.
          </span>
          <Button type="button" variant="outline" size="sm" onClick={reload}>
            Load current settings
          </Button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs leading-5 text-status-waiting">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap justify-between gap-2">
        <div>
          {base ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy || changedElsewhere}
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2Icon />
              Remove sign-in app
            </Button>
          ) : null}
          {base ? (
            <ConfirmDialog
              open={confirmingDelete}
              onOpenChange={setConfirmingDelete}
              title={`Remove the sign-in app for ${providerDomain}?`}
              description="Every Connection signed in with it stops renewing, and setting the app up again doesn't bring them back: each member signs in again."
              confirmLabel="Remove sign-in app"
              pendingLabel="Removing…"
              onConfirm={() => onDelete(base)}
            />
          ) : null}
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={busy || changedElsewhere}>
            {busy ? <Loader2Icon className="animate-spin" /> : null}
            {base ? "Save sign-in app" : "Set up sign-in"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function FormField({
  id,
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  autoComplete,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: string;
  autoComplete?: string;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        type={type}
        autoComplete={autoComplete ?? "off"}
        suppressAutofill={type !== "password"}
      />
    </div>
  );
}
