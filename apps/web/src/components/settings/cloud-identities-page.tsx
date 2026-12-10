// Settings > Cloud identities: the workspace's own identity in AWS, Azure and
// Google Cloud (docs/credentials.md#cloud-identities). The list opens one
// page per cloud with what to paste into the cloud, the cloud's settings, and
// a verify that makes the same exchange agent commands make.
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import {
  deleteWorkspaceCloudIdentity,
  getWorkspaceCloudIdentities,
  putWorkspaceCloudIdentity,
  verifyWorkspaceCloudIdentity,
  WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE,
  type GetWorkspaceCloudIdentitiesResponse,
  type VerifyWorkspaceCloudIdentityResponse,
  type WorkspaceCloud,
} from "@opengeni/sdk/workspace-integrations";
import { Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { Button } from "@opengeni/react/ui/button";
import { CopyField } from "@opengeni/react/ui/copy-field";
import { DetailPage } from "@opengeni/react/ui/detail-page";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FormPage } from "@opengeni/react/ui/form-dialog";
import { FLUSH_DETAIL_PAGE_CLASS, FLUSH_FORM_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { ListRow, RowList } from "@opengeni/react/ui/list-row";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { Notice } from "@opengeni/react/ui/notice";
import { SettingRowSkeleton } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { userErrorText } from "@opengeni/react/ui/api-error";

import { LoadFailure, Unavailable, useLoad, type Load } from "@/components/developer/shared";
import { AwsMark, AzureMark, GoogleCloudMark } from "@/components/secrets/provider-marks";
import { CLOUD_IDENTITY_CLOUDS as CLOUD_IDS } from "@/lib/cloud-identities-route";

export type CloudIdentitiesClient = Pick<ChatClient<OpenGeniBrowserClient>, "requestJson">;
type Identities = GetWorkspaceCloudIdentitiesResponse;

type FieldSpec = {
  key: string;
  label: string;
  placeholder: string;
  optional?: boolean;
  hint?: string;
};

const CLOUDS: Record<
  WorkspaceCloud,
  {
    name: string;
    mark: () => ReactNode;
    audience: string | null;
    steps: string;
    fields: FieldSpec[];
  }
> = {
  aws: {
    name: "AWS",
    mark: () => <AwsMark />,
    audience: "sts.amazonaws.com",
    steps:
      "In AWS IAM, add an OpenID Connect provider with these values and a role that trusts it. Give the role what agents need, then paste its ARN below.",
    fields: [
      {
        key: "roleArn",
        label: "Role ARN",
        placeholder: "arn:aws:iam::123456789012:role/opengeni-agent",
      },
      {
        key: "region",
        label: "Region",
        placeholder: "eu-north-1",
        optional: true,
      },
    ],
  },
  azure: {
    name: "Azure",
    mark: () => <AzureMark />,
    audience: "api://AzureADTokenExchange",
    steps:
      "In Microsoft Entra ID, add a federated credential with these values to an app registration or managed identity. Give it Azure roles, then paste its IDs below.",
    fields: [
      {
        key: "tenantId",
        label: "Tenant ID",
        placeholder: "00000000-0000-0000-0000-000000000000",
      },
      {
        key: "clientId",
        label: "Client ID",
        placeholder: "00000000-0000-0000-0000-000000000000",
        hint: "The app registration's application (client) ID, or the managed identity's client ID.",
      },
      {
        key: "subscriptionId",
        label: "Subscription ID",
        placeholder: "00000000-0000-0000-0000-000000000000",
        optional: true,
      },
    ],
  },
  gcp: {
    name: "Google Cloud",
    mark: () => <GoogleCloudMark />,
    audience: null,
    steps:
      "In Google Cloud, create a workload identity pool with an OIDC provider that uses these values, then paste the provider's name below.",
    fields: [
      {
        key: "workloadIdentityProvider",
        label: "Workload identity provider",
        placeholder:
          "projects/123456789012/locations/global/workloadIdentityPools/opengeni/providers/opengeni",
      },
      {
        key: "serviceAccountEmail",
        label: "Service account",
        placeholder: "agent@my-project.iam.gserviceaccount.com",
        optional: true,
      },
      {
        key: "projectId",
        label: "Project ID",
        placeholder: "my-project",
        optional: true,
      },
    ],
  },
};

const GCP_PROVIDER =
  /^projects\/(\d{1,20})\/locations\/global\/workloadIdentityPools\/([a-z0-9-]{4,32})\/providers\/[a-z0-9-]{4,32}$/u;

function CloudTile({ cloud }: { cloud: WorkspaceCloud }) {
  return <LogoTile icon={CLOUDS[cloud].mark()} />;
}

/** What a saved identity is, in one line; null when the cloud has none. */
function identitySummary(identities: Identities, cloud: WorkspaceCloud): string | null {
  if (cloud === "aws") return identities.aws?.roleArn ?? null;
  if (cloud === "azure") return identities.azure ? `Client ID ${identities.azure.clientId}` : null;
  return identities.gcp?.serviceAccountEmail ?? identities.gcp?.workloadIdentityProvider ?? null;
}

function savedValues(identities: Identities, cloud: WorkspaceCloud): Record<string, string> {
  const values = (record: Record<string, unknown> | null) =>
    Object.fromEntries(
      CLOUDS[cloud].fields.map((field) => {
        const value = record?.[field.key];
        return [field.key, typeof value === "string" ? value : ""];
      }),
    );
  return values(identities[cloud] as Record<string, unknown> | null);
}

/**
 * The write named a version that is no longer saved (another admin changed,
 * set up or removed it). Other refusals, such as a 409 that says who must
 * create the organization's issuer key first, keep their own message.
 */
function changedMeanwhile(error: unknown): boolean {
  const details = (error as { details?: { code?: unknown } } | null)?.details;
  return details?.code === WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE;
}

function cloudApi(client: CloudIdentitiesClient, workspaceId: string) {
  return {
    read: () => getWorkspaceCloudIdentities(client, workspaceId),
    /**
     * Saves the form's fields. Whether the identity is paused, and an AWS
     * role's credential lifetime, are left out, so the server keeps what it
     * has. `shown` is the saved version the form edits: the server refuses
     * (409) if it changed or was removed since, or, with none shown, if one
     * was set up meanwhile, so a stale form never overwrites another admin's
     * identity or brings back a removed one. `resume` turns a paused identity
     * on, keeping how an AWS role signs in.
     */
    save: (
      cloud: WorkspaceCloud,
      values: Record<string, string>,
      shown: { updatedAt: string } | null,
      resume?: { federation: "external_id" | "web_identity" | undefined },
    ) => {
      const optional = (key: string) => values[key]?.trim() || null;
      const enabled = {
        ...(resume ? { enabled: true } : {}),
        expectedUpdatedAt: shown?.updatedAt ?? null,
      };
      if (cloud === "aws") {
        return putWorkspaceCloudIdentity(client, workspaceId, "aws", {
          roleArn: values.roleArn ?? "",
          region: optional("region"),
          federation: resume?.federation ?? "web_identity",
          ...enabled,
        });
      }
      if (cloud === "azure") {
        return putWorkspaceCloudIdentity(client, workspaceId, "azure", {
          tenantId: values.tenantId ?? "",
          clientId: values.clientId ?? "",
          subscriptionId: optional("subscriptionId"),
          ...enabled,
        });
      }
      return putWorkspaceCloudIdentity(client, workspaceId, "gcp", {
        workloadIdentityProvider: values.workloadIdentityProvider ?? "",
        serviceAccountEmail: optional("serviceAccountEmail"),
        projectId: optional("projectId"),
        ...enabled,
      });
    },
    /** Removes `shown` only: the server refuses (409) if it changed since. */
    remove: (cloud: WorkspaceCloud, shown: { updatedAt: string }) =>
      deleteWorkspaceCloudIdentity(client, workspaceId, cloud, {
        expectedUpdatedAt: shown.updatedAt,
      }),
    verify: (cloud: WorkspaceCloud) => verifyWorkspaceCloudIdentity(client, workspaceId, cloud),
  };
}

export function CloudIdentitiesSettings({
  client,
  workspaceId,
  cloud,
  onOpen,
}: {
  client: CloudIdentitiesClient;
  workspaceId: string;
  /** The cloud whose page is open. */
  cloud?: WorkspaceCloud | undefined;
  onOpen: (cloud: WorkspaceCloud | undefined) => void;
}) {
  const read = useCallback(
    () => getWorkspaceCloudIdentities(client, workspaceId),
    [client, workspaceId],
  );
  const [state, reload, setState] = useLoad(read);
  if (cloud) {
    return (
      <CloudIdentityPage
        api={cloudApi(client, workspaceId)}
        cloud={cloud}
        state={state}
        onReload={reload}
        onSaved={setState}
        onBack={() => onOpen(undefined)}
      />
    );
  }
  return <CloudIdentityList state={state} onReload={reload} onOpen={onOpen} />;
}

function CloudIdentityList({
  state,
  onReload,
  onOpen,
}: {
  state: Load<Identities>;
  onReload: () => Promise<void>;
  onOpen: (cloud: WorkspaceCloud) => void;
}) {
  if (state.kind === "loading") {
    return (
      <div role="status" aria-label="Loading cloud identities">
        {CLOUD_IDS.map((cloud) => (
          <SettingRowSkeleton key={cloud} />
        ))}
      </div>
    );
  }
  if (state.kind === "denied") {
    return (
      <Unavailable title="Only workspace admins can manage cloud identities.">
        Ask a workspace admin for access.
      </Unavailable>
    );
  }
  if (state.kind === "failed") {
    return (
      <LoadFailure
        title="Couldn't load cloud identities."
        error={state.error}
        onRetry={() => void onReload()}
      />
    );
  }
  const identities = state.value;
  return (
    <RowList label="Cloud identities" flush>
      {CLOUD_IDS.map((cloud) => {
        const summary = identitySummary(identities, cloud);
        const paused = identities[cloud]?.enabled === false;
        return (
          <ListRow
            key={cloud}
            leading={<CloudTile cloud={cloud} />}
            title={CLOUDS[cloud].name}
            description={summary ?? "Not set up"}
            status={
              paused ? (
                <StatusBadge status="paused" variant="dot">
                  Paused
                </StatusBadge>
              ) : undefined
            }
            indicator="open"
            onOpen={() => onOpen(cloud)}
          />
        );
      })}
    </RowList>
  );
}

function CopyValue({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string | undefined;
}) {
  return (
    <Field label={label} hint={hint}>
      <CopyField variant="field" wrap value={value} label={label.toLowerCase()} />
    </Field>
  );
}

type CloudApi = ReturnType<typeof cloudApi>;

function CloudIdentityPage({
  api,
  cloud,
  state,
  onReload,
  onSaved,
  onBack,
}: {
  api: CloudApi;
  cloud: WorkspaceCloud;
  state: Load<Identities>;
  onReload: () => Promise<void>;
  onSaved: (identities: Identities) => void;
  onBack: () => void;
}) {
  const back = { label: "Cloud identities", onClick: onBack };
  if (state.kind === "loading") {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        <div role="status" aria-label={`Loading ${CLOUDS[cloud].name}`}>
          <SettingRowSkeleton />
          <SettingRowSkeleton />
        </div>
      </DetailPage>
    );
  }
  if (state.kind !== "ready") {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        <CloudIdentityList state={state} onReload={onReload} onOpen={() => undefined} />
      </DetailPage>
    );
  }
  return (
    <CloudIdentityForm
      // Kept across its own save, so the verify result stays on screen.
      key={cloud}
      api={api}
      cloud={cloud}
      identities={state.value}
      back={back}
      onSaved={onSaved}
    />
  );
}

function CloudIdentityForm({
  api,
  cloud,
  identities,
  back,
  onSaved,
}: {
  api: CloudApi;
  cloud: WorkspaceCloud;
  identities: Identities;
  back: { label: string; onClick: () => void };
  onSaved: (identities: Identities) => void;
}) {
  const spec = CLOUDS[cloud];
  const saved = identities[cloud];
  const paused = saved?.enabled === false;
  const initial = savedValues(identities, cloud);
  const [values, setValues] = useState(initial);
  const [result, setResult] = useState<VerifyWorkspaceCloudIdentityResponse | null>(null);
  const [removing, setRemoving] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  // The result shows under the fields: bring it into view when it arrives.
  useEffect(() => {
    if (result) resultRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [result]);
  // The server trims what it saves, so surrounding spaces are no change.
  const changed =
    !saved || spec.fields.some((field) => (values[field.key] ?? "").trim() !== initial[field.key]);
  const missing = spec.fields.find((field) => !field.optional && !values[field.key]?.trim());

  const submit = async () => {
    setResult(null);
    if (changed) {
      try {
        const next = await api.save(cloud, values, saved);
        onSaved(next);
        setValues(savedValues(next, cloud));
      } catch (error) {
        if (changedMeanwhile(error)) {
          // Show what is saved now, in the form too: saving again never
          // writes this draft over a version the admin hasn't seen.
          const current = await reloadSaved();
          if (current) setValues(savedValues(current, cloud));
          if (saved && current && !current[cloud]) {
            throw new Error(`Someone removed the ${spec.name} identity meanwhile.`, {
              cause: error,
            });
          }
          throw new Error(
            `Someone changed the ${spec.name} identity meanwhile. It now shows what is saved; make your change again.`,
            { cause: error },
          );
        }
        throw new Error(userErrorText(error, "Couldn't save it. Try again."), {
          cause: error,
        });
      }
    }
    try {
      setResult(await api.verify(cloud));
    } catch (error) {
      setResult({
        ok: false,
        message: userErrorText(error, "Couldn't verify it. Try again."),
      });
    }
    // Stay on the page with the result.
    return false;
  };

  /** Shows what is saved now, after a write found another version. */
  const reloadSaved = async (): Promise<Identities | null> => {
    try {
      const current = await api.read();
      onSaved(current);
      return current;
    } catch {
      // The message the caller shows still says what to do.
      return null;
    }
  };

  const resume = async () => {
    if (!saved) return;
    try {
      // Resume turns on the identity shown, as saved: the server refuses if
      // another admin changed or removed it since, and nothing else changes,
      // including how an AWS role signs in.
      onSaved(await api.save(cloud, initial, saved, { federation: identities.aws?.federation }));
      toast(`${spec.name} identity resumed`);
    } catch (error) {
      if (changedMeanwhile(error)) {
        const current = await api.read().catch(() => null);
        if (current) {
          onSaved(current);
          setValues(savedValues(current, cloud));
        }
        toast.error(`The ${spec.name} identity changed meanwhile. Check it, then resume.`);
        return;
      }
      toast.error(userErrorText(error, "Couldn't resume it. Try again."));
    }
  };

  const trust = trustValues(cloud, identities, values);
  return (
    <FormPage
      className={FLUSH_FORM_PAGE_CLASS}
      back={back}
      title={spec.name}
      headerAside={
        saved ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove the ${spec.name} identity`}
            title="Remove"
            className="-mr-1.5 rounded-[10px] text-fg-subtle hover:text-danger pointer-coarse:size-11"
            onClick={() => setRemoving(true)}
          >
            <Trash2Icon aria-hidden="true" />
          </Button>
        ) : undefined
      }
      submitLabel={changed ? "Save and verify" : "Verify"}
      pendingLabel={changed ? "Saving…" : "Verifying…"}
      cancelLabel={null}
      submitDisabled={Boolean(missing) || !identities.issuer}
      disabledReason={
        identities.issuer
          ? undefined
          : "This deployment has no public URL. Its operator sets OPENGENI_PUBLIC_BASE_URL."
      }
      onSubmit={submit}
    >
      <FieldStack>
        {paused ? (
          <Notice
            tone="info"
            title="Paused"
            action={
              <Button type="button" variant="outline" size="sm" onClick={() => void resume()}>
                Resume
              </Button>
            }
          >
            Agents don't get {spec.name} credentials.
          </Notice>
        ) : null}
        {cloud === "aws" && saved && identities.aws?.federation === "external_id" ? (
          <Notice tone="info">
            This role uses an external ID. Saving it here switches it to the workspace's token.
          </Notice>
        ) : null}
        <p className="m-0 text-sm leading-5 text-fg-muted">{spec.steps}</p>
        {trust.before.map((entry) => (
          <CopyValue key={entry.label} label={entry.label} value={entry.value} />
        ))}
        {spec.fields.map((field) => (
          <Field
            key={field.key}
            label={field.label}
            id={`cloud-identity-${cloud}-${field.key}`}
            optional={field.optional}
            hint={field.hint}
          >
            <TextInput
              value={values[field.key] ?? ""}
              placeholder={field.placeholder}
              mono
              suppressAutofill
              onChange={(event) => {
                const next = event.target.value;
                setValues((current) => ({ ...current, [field.key]: next }));
                setResult(null);
              }}
            />
          </Field>
        ))}
        {trust.after.map((entry) => (
          <CopyValue key={entry.label} label={entry.label} value={entry.value} hint={entry.hint} />
        ))}
        {result ? (
          <div ref={resultRef} className="scroll-mb-24">
            <VerifyResult cloud={cloud} result={result} paused={paused} />
          </div>
        ) : null}
      </FieldStack>
      <DestructiveConfirm
        open={removing}
        onOpenChange={setRemoving}
        variant="consequences"
        title={`Remove the ${spec.name} identity?`}
        consequences={[
          `New agent commands in this workspace get no ${spec.name} credentials.`,
          "Credentials already given out are not revoked. They stay valid until they expire.",
        ]}
        confirmLabel="Remove"
        pendingLabel="Removing…"
        onConfirm={async () => {
          if (!saved) return;
          try {
            await api.remove(cloud, saved);
          } catch (error) {
            if (changedMeanwhile(error)) {
              // Another admin changed or removed it: show what is saved now,
              // and removing it takes a new confirmation.
              const current = await reloadSaved();
              setRemoving(false);
              if (current && !current[cloud]) {
                toast(`${spec.name} identity removed`);
                back.onClick();
                return;
              }
              if (current) setValues(savedValues(current, cloud));
              toast.error(
                `The ${spec.name} identity changed meanwhile. Check it before removing it.`,
              );
              return;
            }
            throw new Error(`Couldn't remove it. ${userErrorText(error, "Try again.")}`, {
              cause: error,
            });
          }
          onSaved({ ...identities, [cloud]: null });
          toast(`${spec.name} identity removed`);
          back.onClick();
        }}
      />
    </FormPage>
  );
}

type TrustValue = { label: string; value: string; hint?: string | undefined };

/**
 * What to paste into the cloud: `before` the cloud's settings, and `after`
 * them what only exists once those settings are filled in (GCP's principal),
 * so typing never pushes the field being typed in down the page.
 */
function trustValues(
  cloud: WorkspaceCloud,
  identities: Identities,
  values: Record<string, string>,
): { before: TrustValue[]; after: TrustValue[] } {
  const issuer = identities.issuer ? [{ label: "Issuer", value: identities.issuer }] : [];
  if (cloud !== "gcp") {
    return {
      before: [
        ...issuer,
        {
          label: "Audience",
          value: identities[cloud]?.audience ?? CLOUDS[cloud].audience ?? "",
        },
        { label: "Subject", value: identities.subject },
      ],
      after: [],
    };
  }
  const provider = GCP_PROVIDER.exec(values.workloadIdentityProvider?.trim() ?? "");
  return {
    before: [
      ...issuer,
      { label: "Attribute mapping", value: "google.subject=assertion.sub" },
      {
        label: "Attribute condition",
        value: `assertion.sub == '${identities.subject}'`,
      },
    ],
    after: provider
      ? [
          {
            label: "Principal",
            value: `principal://iam.googleapis.com/projects/${provider[1]}/locations/global/workloadIdentityPools/${provider[2]}/subject/${identities.subject}`,
            hint: "Grant it the roles agents need, or the Workload Identity User role on the service account.",
          },
        ]
      : [],
  };
}

function VerifyResult({
  cloud,
  result,
  paused,
}: {
  cloud: WorkspaceCloud;
  result: VerifyWorkspaceCloudIdentityResponse;
  paused: boolean;
}): ReactNode {
  return result.ok ? (
    <Notice tone="success" title="Verified">
      {paused
        ? `${CLOUDS[cloud].name} accepted the workspace's token.`
        : `Agents can now use ${CLOUDS[cloud].name}.`}
    </Notice>
  ) : (
    <Notice tone="failed" title="Not verified">
      {result.brief ?? result.message ?? `${CLOUDS[cloud].name} refused the workspace's token.`}
    </Notice>
  );
}
