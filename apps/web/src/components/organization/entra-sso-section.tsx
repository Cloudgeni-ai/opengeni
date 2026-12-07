import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import type {
  EntraSsoConnection,
  GetEntraSsoResponse,
  UpdateEntraSsoRequest,
  UpdateEntraSsoResponse,
} from "@opengeni/contracts/entra-sso";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@opengeni/react/ui/button";
import { CheckboxField } from "@opengeni/react/ui/field";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Section } from "@opengeni/react/ui/section";
import { SettingRow, SettingRowGroup, SettingRowSkeleton } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";
import { userErrorText } from "@opengeni/react/ui/api-error";

/* ----------------------------------------------------------------------------
   Organization settings > Security & data > Single sign-on: connect the
   organization's Microsoft Entra tenant, pick which of its verified domains
   SSO covers, turn it on, and (owners) Require SSO. docs/entra-sso.md.
   -------------------------------------------------------------------------- */

const RETURN_PARAMETER = "entra_sso";

/** What the admin sees after coming back from Microsoft. */
export const ENTRA_SSO_RETURN_MESSAGES: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Microsoft Entra ID is connected. Choose the domains SSO covers." },
  cancelled: { ok: false, text: "Connecting to Microsoft was cancelled." },
  expired: { ok: false, text: "That took too long. Connect again." },
  consent_failed: {
    ok: false,
    text: "Microsoft didn't grant consent. Connect again as an Entra administrator.",
  },
  personal_account: {
    ok: false,
    text: "That's a personal Microsoft account. Connect with your work account.",
  },
  tenant_not_allowed: {
    ok: false,
    text: "This Opengeni server only accepts sign-in from its own Microsoft tenant. Connect that tenant.",
  },
  not_tenant_admin: {
    ok: false,
    text: "Connect as a Global Administrator or Privileged Role Administrator of your Entra tenant.",
  },
  sign_in_failed: { ok: false, text: "Microsoft sign-in didn't complete. Try again." },
  domains_unavailable: {
    ok: false,
    text: "Couldn't read your tenant's verified domains from Microsoft. Try again.",
  },
  tenant_in_use: {
    ok: false,
    text: "This Microsoft tenant is already connected to another organization.",
  },
  require_sso_on: {
    ok: false,
    text: "Turn off Require SSO before connecting a different Microsoft tenant.",
  },
  not_organization_admin: {
    ok: false,
    text: "Sign in to Opengeni as an owner or admin of this organization, then connect again.",
  },
  sso_not_offered: {
    ok: false,
    text: "Single sign-on is no longer offered to this organization, so the tenant wasn't connected.",
  },
};

function path(organizationId: string): string {
  return `/v1/organizations/${organizationId}/sso/microsoft`;
}

export function EntraSsoSection({
  client,
  organizationId,
  isOwner,
}: {
  client: ChatClient<OpenGeniBrowserClient>;
  organizationId: string;
  isOwner: boolean;
}) {
  const [state, setState] = useState<GetEntraSsoResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"require" | "disconnect" | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setState(await client.requestJson<GetEntraSsoResponse>("GET", path(organizationId)));
    } catch (loadError) {
      setError(loadError);
    }
  }, [client, organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Coming back from Microsoft: say how connecting went, once.
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get(RETURN_PARAMETER);
    if (!outcome) return;
    url.searchParams.delete(RETURN_PARAMETER);
    window.history.replaceState(window.history.state, "", url.toString());
    const message = ENTRA_SSO_RETURN_MESSAGES[outcome] ?? ENTRA_SSO_RETURN_MESSAGES.sign_in_failed!;
    if (message.ok) toast.success(message.text);
    else toast.error(message.text);
  }, []);

  const connect = useCallback(async () => {
    setBusy("connect");
    try {
      const { url } = await client.requestJson<{ url: string }>(
        "POST",
        `${path(organizationId)}/connect`,
        { returnPath: `${window.location.pathname}${window.location.search}` },
      );
      window.location.assign(url);
    } catch (connectError) {
      toast.error("Couldn't start connecting to Microsoft", {
        description: userErrorText(connectError),
      });
      setBusy(null);
    }
  }, [client, organizationId]);

  const update = useCallback(
    async (key: string, change: Omit<UpdateEntraSsoRequest, "expectedRevision">) => {
      const connection = state?.connection;
      if (!connection) return;
      setBusy(key);
      try {
        const result = await client.requestJson<UpdateEntraSsoResponse>(
          "PATCH",
          path(organizationId),
          { ...change, expectedRevision: connection.revision },
        );
        setState((current) => (current ? { ...current, connection: result.connection } : current));
        if (result.endedSessions > 0) {
          toast.success(
            `Require SSO is on. ${result.endedSessions} sign-in${result.endedSessions === 1 ? "" : "s"} without Microsoft ended.`,
          );
        }
      } catch (updateError) {
        toast.error("Couldn't change single sign-on", { description: userErrorText(updateError) });
        void load();
      } finally {
        setBusy(null);
      }
    },
    [client, load, organizationId, state?.connection],
  );

  if (state && !state.available) return null;
  return (
    <Section
      title="Single sign-on"
      description="People sign in with their work Microsoft account and join this organization."
    >
      {error && !state ? (
        <ErrorMessage
          variant="inline"
          title="Couldn't load single sign-on."
          action={<RowButton onClick={() => void load()}>Try again</RowButton>}
        >
          {userErrorText(error)}
        </ErrorMessage>
      ) : !state ? (
        <SettingRowSkeleton />
      ) : !state.connection ? (
        <SettingRow
          label="Microsoft Entra ID"
          description="An Entra administrator approves Opengeni for your tenant. Its verified domains become available here."
          control={
            <RowButton disabled={busy !== null} onClick={() => void connect()}>
              Connect
            </RowButton>
          }
        />
      ) : (
        <ConnectedRows
          connection={state.connection}
          isOwner={isOwner}
          busy={busy}
          onConnect={() => void connect()}
          onUpdate={(key, change) => void update(key, change)}
          onConfirm={setConfirm}
        />
      )}
      <FormDialog
        open={confirm === "require"}
        onOpenChange={(open) => setConfirm(open ? "require" : null)}
        size="sm"
        title="Require SSO?"
        description="Everyone with these email domains then signs in only with Microsoft, and their other sign-ins end now. You keep your password and passkey as the emergency owner."
        submitLabel="Require SSO"
        pendingLabel="Turning on…"
        onSubmit={async () => {
          await update("require", { requireSso: true });
        }}
        onSubmitted={() => setConfirm(null)}
      />
      <FormDialog
        open={confirm === "disconnect"}
        onOpenChange={(open) => setConfirm(open ? "disconnect" : null)}
        size="sm"
        title="Disconnect Microsoft Entra ID?"
        description="Single sign-on and Require SSO turn off. People keep their accounts and can sign in with Microsoft or any other method they have."
        submitLabel="Disconnect"
        pendingLabel="Disconnecting…"
        tone="destructive"
        initialFocus="cancel"
        onSubmit={async () => {
          try {
            await client.requestJson("DELETE", path(organizationId));
            setState((current) => (current ? { ...current, connection: null } : current));
          } catch (deleteError) {
            toast.error("Couldn't disconnect", { description: userErrorText(deleteError) });
          }
        }}
        onSubmitted={() => setConfirm(null)}
      />
    </Section>
  );
}

function ConnectedRows({
  connection,
  isOwner,
  busy,
  onConnect,
  onUpdate,
  onConfirm,
}: {
  connection: EntraSsoConnection;
  isOwner: boolean;
  busy: string | null;
  onConnect: () => void;
  onUpdate: (key: string, change: Omit<UpdateEntraSsoRequest, "expectedRevision">) => void;
  onConfirm: (dialog: "require" | "disconnect") => void;
}) {
  const [domains, setDomains] = useState(() => new Set(connection.domains));
  useEffect(() => setDomains(new Set(connection.domains)), [connection.domains]);
  const changed =
    domains.size !== connection.domains.length ||
    connection.domains.some((domain) => !domains.has(domain));
  const tenant = connection.tenantName ?? connection.tenantId;
  // While Require SSO is on, only owners change single sign-on.
  const locked = busy !== null || (connection.requireSso && !isOwner);
  return (
    <SettingRowGroup>
      <SettingRow
        label="Microsoft Entra ID"
        description={`Connected to ${tenant}${connection.connectedBy ? ` by ${connection.connectedBy}` : ""}.`}
        control={
          <RowButton disabled={locked} onClick={() => onConfirm("disconnect")}>
            Disconnect
          </RowButton>
        }
      />
      <SettingRow
        label="Domains"
        description="People whose email is at a chosen domain use this organization's SSO. Domains come from Entra."
        variant="stacked"
      >
        <div className="grid gap-2">
          {connection.verifiedDomains.map((domain) => (
            <CheckboxField
              key={domain}
              label={domain}
              checked={domains.has(domain)}
              disabled={locked}
              onCheckedChange={(checked) =>
                setDomains((current) => {
                  const next = new Set(current);
                  if (checked) next.add(domain);
                  else next.delete(domain);
                  return next;
                })
              }
            />
          ))}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {changed ? (
              <Button
                size="sm"
                disabled={locked}
                onClick={() => onUpdate("domains", { domains: [...domains].sort() })}
              >
                Save domains
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" disabled={locked} onClick={onConnect}>
              Refresh from Entra
            </Button>
          </div>
        </div>
      </SettingRow>
      <SettingRow
        label="Single sign-on"
        description={
          connection.enabled
            ? `On. ${connection.userCount} ${connection.userCount === 1 ? "person has" : "people have"} signed in with it. Microsoft confirms each person daily.`
            : "People at these domains join as members when they sign in with Microsoft."
        }
        control={
          <Switch
            aria-label="Single sign-on"
            checked={connection.enabled}
            pending={busy === "enabled"}
            disabled={locked || (!connection.enabled && connection.domains.length === 0)}
            onCheckedChange={(next) => onUpdate("enabled", { enabled: next })}
          />
        }
      />
      {connection.enabled ? (
        <SettingRow
          label="Require SSO"
          description={
            connection.requireSso
              ? "On. People at these domains sign in only with Microsoft. The owner who turned it on keeps their password and passkey for emergencies."
              : isOwner
                ? "People at these domains can sign in only with Microsoft. You keep your password and passkey for emergencies."
                : "People at these domains can sign in only with Microsoft. Only an owner can turn this on."
          }
          control={
            <Switch
              aria-label="Require SSO"
              checked={connection.requireSso}
              pending={busy === "require"}
              disabled={busy !== null || !isOwner}
              onCheckedChange={(next) => {
                if (next) onConfirm("require");
                else onUpdate("require", { requireSso: false });
              }}
            />
          }
        />
      ) : null}
    </SettingRowGroup>
  );
}
