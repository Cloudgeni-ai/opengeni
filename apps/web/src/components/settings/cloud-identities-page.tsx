// Settings > Cloud identities: the workspace's own identities in AWS, Azure
// and Google Cloud (docs/credentials.md#cloud-identities). The list shows each
// cloud's identities (one per cloud is its default) and opens a page per
// identity with what to paste into the cloud, its settings, and a verify that
// makes the same exchange agent commands make.
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import {
  createWorkspaceCloudIdentity,
  deleteWorkspaceCloudIdentity,
  getWorkspaceCloudIdentities,
  putWorkspaceCloudIdentity,
  removeWorkspaceCloudIdentity,
  updateWorkspaceCloudIdentity,
  verifyWorkspaceCloudIdentity,
  WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE,
  type GetWorkspaceCloudIdentitiesResponse,
  type VerifyWorkspaceCloudIdentityResponse,
  type WorkspaceCloud,
} from "@opengeni/sdk/workspace-integrations";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { Button } from "@opengeni/react/ui/button";
import { CopyField } from "@opengeni/react/ui/copy-field";
import { DetailPage } from "@opengeni/react/ui/detail-page";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FormPage } from "@opengeni/react/ui/form-dialog";
import { FLUSH_DETAIL_PAGE_CLASS, FLUSH_FORM_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { IconButton } from "@opengeni/react/ui/icon-button";
import { ListRow, ListRowSkeleton, RowList } from "@opengeni/react/ui/list-row";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { Notice } from "@opengeni/react/ui/notice";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SettingRow, SettingRowSkeleton } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Switch } from "@opengeni/react/ui/switch";
import { userErrorText } from "@opengeni/react/ui/api-error";

import { LoadFailure, Unavailable, useLoad, type Load } from "@/components/developer/shared";
import { AwsMark, AzureMark, GoogleCloudMark } from "@/components/secrets/provider-marks";
import {
  CLOUD_IDENTITY_CLOUDS as CLOUD_IDS,
  NEW_CLOUD_IDENTITY,
} from "@/lib/cloud-identities-route";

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

/**
 * One saved identity as the page uses it. `id` is null only from a server
 * that predates more than one identity per cloud: its single identity is
 * then changed through the per-cloud routes.
 */
type Entry = {
  id: string | null;
  name: string;
  /** A name was given; otherwise `name` is the cloud's own name. */
  named: boolean;
  default: boolean;
  enabled: boolean;
  updatedAt: string;
  federation: "external_id" | "web_identity" | undefined;
  record: Record<string, unknown>;
};

/** Whether the server lists every identity (it supports more than one per cloud). */
function listsIdentities(identities: Identities): boolean {
  return Array.isArray((identities as { identities?: unknown }).identities);
}

/** A cloud's identities, its default first. */
function entriesOf(identities: Identities, cloud: WorkspaceCloud): Entry[] {
  if (listsIdentities(identities)) {
    return identities.identities
      .filter((identity) => identity.cloud === cloud)
      .map((identity) => ({
        id: identity.id,
        name: identity.name,
        // A server from before `named` gave the cloud's name to unnamed ones.
        named: (identity as { named?: boolean }).named ?? identity.name !== CLOUDS[cloud].name,
        default: identity.default,
        enabled: identity.enabled,
        updatedAt: identity.updatedAt,
        federation: identity.cloud === "aws" ? identity.federation : undefined,
        record: identity as unknown as Record<string, unknown>,
      }));
  }
  const saved = identities[cloud];
  if (!saved) return [];
  return [
    {
      id: null,
      name: CLOUDS[cloud].name,
      named: false,
      default: true,
      enabled: saved.enabled,
      updatedAt: saved.updatedAt,
      federation: identities.aws && cloud === "aws" ? identities.aws.federation : undefined,
      record: saved as unknown as Record<string, unknown>,
    },
  ];
}

/** The identity a page shows: by id, the cloud's default when none is named. */
function entryFor(
  identities: Identities,
  cloud: WorkspaceCloud,
  identity: string | undefined,
): Entry | null {
  if (identity === NEW_CLOUD_IDENTITY) return null;
  const entries = entriesOf(identities, cloud);
  return identity
    ? (entries.find((entry) => entry.id === identity) ?? null)
    : (entries.find((entry) => entry.default) ?? null);
}

/** What a saved identity is, in one line. */
function entrySummary(cloud: WorkspaceCloud, entry: Entry): string {
  const value = (key: string) =>
    typeof entry.record[key] === "string" ? (entry.record[key] as string) : "";
  if (cloud === "aws") return value("roleArn");
  if (cloud === "azure") return `Client ID ${value("clientId")}`;
  return value("serviceAccountEmail") || value("workloadIdentityProvider");
}

function savedValues(cloud: WorkspaceCloud, entry: Entry | null): Record<string, string> {
  return Object.fromEntries(
    CLOUDS[cloud].fields.map((field) => {
      const value = entry?.record[field.key];
      return [field.key, typeof value === "string" ? value : ""];
    }),
  );
}

/** The name field's value: empty while it shows the cloud's own name. */
function savedName(entry: Entry | null): string {
  return entry?.named ? entry.name : "";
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
  /** The form's fields for `cloud`, optional ones null when empty. */
  const fields = (cloud: WorkspaceCloud, values: Record<string, string>) => {
    const optional = (key: string) => values[key]?.trim() || null;
    if (cloud === "aws") return { roleArn: values.roleArn ?? "", region: optional("region") };
    if (cloud === "azure") {
      return {
        tenantId: values.tenantId ?? "",
        clientId: values.clientId ?? "",
        subscriptionId: optional("subscriptionId"),
      };
    }
    return {
      workloadIdentityProvider: values.workloadIdentityProvider ?? "",
      serviceAccountEmail: optional("serviceAccountEmail"),
      projectId: optional("projectId"),
    };
  };
  /** The per-cloud write a server without per-identity routes takes. */
  const putDefault = (
    cloud: WorkspaceCloud,
    values: Record<string, string>,
    extra: { enabled?: boolean; expectedUpdatedAt: string | null },
    federation: "external_id" | "web_identity",
  ) =>
    cloud === "aws"
      ? putWorkspaceCloudIdentity(client, workspaceId, "aws", {
          ...(fields("aws", values) as { roleArn: string; region: string | null }),
          federation,
          ...extra,
        })
      : putWorkspaceCloudIdentity(client, workspaceId, cloud as "azure", {
          ...(fields(cloud, values) as { tenantId: string; clientId: string }),
          ...extra,
        });
  return {
    read: () => getWorkspaceCloudIdentities(client, workspaceId),
    /**
     * Saves the form. Whether the identity is paused, and an AWS role's
     * credential lifetime, are left out, so the server keeps what it has.
     * `shown` is the saved version the form edits: the server refuses (409)
     * if it changed or was removed since, so a stale form never overwrites
     * another admin's change or brings back a removed identity. Without
     * `shown`, `adding` adds another identity; otherwise it sets up the
     * cloud's first one, only while it still has none (409 once another
     * admin did). Saving switches an AWS role to the workspace's token.
     */
    save: async (
      cloud: WorkspaceCloud,
      shown: Entry | null,
      form: { values: Record<string, string>; name: string; makeDefault: boolean },
      perIdentity: boolean,
      adding: boolean,
    ): Promise<{ identities: Identities; identityId: string | null }> => {
      const name = form.name.trim();
      const body = {
        ...fields(cloud, form.values),
        ...(cloud === "aws" ? { federation: "web_identity" as const } : {}),
      } as never;
      if (!perIdentity) {
        const identities = await putDefault(
          cloud,
          form.values,
          { expectedUpdatedAt: shown?.updatedAt ?? null },
          "web_identity",
        );
        return { identities, identityId: null };
      }
      if (!shown?.id) {
        // The cloud's first identity only while it still has none; either way
        // the page goes on with the id the write returns.
        const created = await createWorkspaceCloudIdentity(
          client,
          workspaceId,
          cloud as "azure",
          {
            ...(body as object),
            ...(name ? { name } : {}),
            ...(adding ? (form.makeDefault ? { default: true } : {}) : { expectedUpdatedAt: null }),
          } as never,
        );
        return { identities: created, identityId: created.identityId };
      }
      const identities = await updateWorkspaceCloudIdentity(
        client,
        workspaceId,
        shown.id,
        cloud as "azure",
        {
          ...(body as object),
          name: name || null,
          ...(form.makeDefault && !shown.default ? { default: true as const } : {}),
          expectedUpdatedAt: shown.updatedAt,
        },
      );
      return { identities, identityId: shown.id };
    },
    /**
     * Turns on the identity shown, as saved: the server refuses if another
     * admin changed or removed it since, and nothing else changes, including
     * how an AWS role signs in.
     */
    resume: (cloud: WorkspaceCloud, shown: Entry) =>
      shown.id
        ? updateWorkspaceCloudIdentity(client, workspaceId, shown.id, cloud as "azure", {
            enabled: true,
            expectedUpdatedAt: shown.updatedAt,
          })
        : putDefault(
            cloud,
            savedValues(cloud, shown),
            { enabled: true, expectedUpdatedAt: shown.updatedAt },
            shown.federation ?? "web_identity",
          ),
    /** Removes `shown` only: the server refuses (409) if it changed since. */
    remove: (cloud: WorkspaceCloud, shown: Entry) =>
      shown.id
        ? removeWorkspaceCloudIdentity(client, workspaceId, cloud, shown.id, {
            expectedUpdatedAt: shown.updatedAt,
          })
        : deleteWorkspaceCloudIdentity(client, workspaceId, cloud, {
            expectedUpdatedAt: shown.updatedAt,
          }),
    verify: (cloud: WorkspaceCloud, shown: Entry) =>
      verifyWorkspaceCloudIdentity(client, workspaceId, cloud, shown.id ?? undefined),
  };
}

export function CloudIdentitiesSettings({
  client,
  workspaceId,
  cloud,
  identity,
  onOpen,
}: {
  client: CloudIdentitiesClient;
  workspaceId: string;
  /** The cloud whose page is open. */
  cloud?: WorkspaceCloud | undefined;
  /** The identity whose page is open: its id, or "new"; the cloud's default when omitted. */
  identity?: string | undefined;
  onOpen: (cloud: WorkspaceCloud | undefined, identity?: string | undefined) => void;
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
        identity={identity}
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
  onOpen: (cloud: WorkspaceCloud, identity?: string | undefined) => void;
}) {
  if (state.kind === "loading") {
    // The same sections as the loaded list, so nothing moves when it arrives.
    return (
      <SectionStack
        variant="open"
        divided={false}
        role="status"
        aria-label="Loading cloud identities"
      >
        {CLOUD_IDS.map((cloud) => (
          <Section key={cloud} title={`${CLOUDS[cloud].name} identities`}>
            <RowList label={`${CLOUDS[cloud].name} identities`} busy flush>
              <ListRowSkeleton count={1} />
            </RowList>
          </Section>
        ))}
      </SectionStack>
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
  // One section per cloud, the same whether it has no, one or several
  // identities: its identities as rows, one Add on the title line.
  return (
    <SectionStack variant="open" divided={false}>
      {CLOUD_IDS.map((cloud) => {
        const entries = entriesOf(identities, cloud);
        const title = `${CLOUDS[cloud].name} identities`;
        // Each cloud takes only its first identity for now: the one-per-cloud
        // unique indexes stay until a later release's migration drops them, so
        // saving a second one would fail. Add returns for a cloud that already
        // has an identity once that migration ships.
        const canAdd = entries.length === 0;
        return (
          <Section
            key={cloud}
            title={title}
            action={
              canAdd ? (
                <IconButton
                  label={`Add ${CLOUDS[cloud].name} identity`}
                  // The first one is the cloud's setup; later ones are added beside it.
                  onClick={() =>
                    onOpen(cloud, entries.length === 0 ? undefined : NEW_CLOUD_IDENTITY)
                  }
                >
                  <PlusIcon aria-hidden="true" />
                </IconButton>
              ) : undefined
            }
          >
            {entries.length === 0 ? (
              <EmptyState variant="inline" title="None yet" />
            ) : (
              <RowList label={title} flush>
                {entries.map((entry) => (
                  <ListRow
                    key={entry.id ?? cloud}
                    leading={<CloudTile cloud={cloud} />}
                    title={entry.name}
                    // Which one chats use matters only once there is a choice.
                    titleAddon={
                      entry.default && entries.length > 1 ? <MetaChip>Default</MetaChip> : undefined
                    }
                    description={entrySummary(cloud, entry)}
                    status={
                      entry.enabled ? undefined : (
                        <StatusBadge status="paused" variant="dot">
                          Paused
                        </StatusBadge>
                      )
                    }
                    indicator="open"
                    onOpen={() => onOpen(cloud, entry.id ?? undefined)}
                  />
                ))}
              </RowList>
            )}
          </Section>
        );
      })}
    </SectionStack>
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
  identity,
  state,
  onReload,
  onSaved,
  onBack,
}: {
  api: CloudApi;
  cloud: WorkspaceCloud;
  identity: string | undefined;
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
  const adding = identity === NEW_CLOUD_IDENTITY;
  const initialEntry = entryFor(state.value, cloud, identity);
  // A link to an identity someone removed opens nothing to edit or add.
  if (identity && !adding && !initialEntry) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        <Notice tone="info" title="This identity was removed" />
      </DetailPage>
    );
  }
  return (
    <CloudIdentityForm
      // Kept across its own save, so the verify result stays on screen.
      key={`${cloud}:${identity ?? ""}`}
      api={api}
      cloud={cloud}
      adding={adding}
      initialEntry={initialEntry}
      identities={state.value}
      back={back}
      onSaved={onSaved}
    />
  );
}

function CloudIdentityForm({
  api,
  cloud,
  adding,
  initialEntry,
  identities,
  back,
  onSaved,
}: {
  api: CloudApi;
  cloud: WorkspaceCloud;
  /** Opened with Add another: saving adds an identity. */
  adding: boolean;
  initialEntry: Entry | null;
  identities: Identities;
  back: { label: string; onClick: () => void };
  onSaved: (identities: Identities) => void;
}) {
  const spec = CLOUDS[cloud];
  const perIdentity = listsIdentities(identities);
  // The identity this page edits: the one it opened with, or the one its
  // first save added.
  const [ownId, setOwnId] = useState(initialEntry?.id ?? null);
  const entries = entriesOf(identities, cloud);
  // Once known, its id is the only target: a reload never moves the page to
  // another identity, such as one another admin just made the default.
  const saved = ownId
    ? (entries.find((entry) => entry.id === ownId) ?? null)
    : initialEntry && !initialEntry.id
      ? (entries.find((entry) => entry.default) ?? null)
      : null;
  const others = entries.filter((entry) => entry !== saved);
  // Naming and the default matter once a cloud has more than one identity.
  const several = perIdentity && others.length > 0;
  const paused = saved?.enabled === false;
  const initialValues = savedValues(cloud, saved);
  const initialName = savedName(saved);
  const [values, setValues] = useState(initialValues);
  const [name, setName] = useState(initialName);
  const [makeDefault, setMakeDefault] = useState(saved?.default ?? false);
  const [result, setResult] = useState<VerifyWorkspaceCloudIdentityResponse | null>(null);
  const [removing, setRemoving] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  // The result shows under the fields: bring it into view when it arrives.
  useEffect(() => {
    if (result) resultRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [result]);
  // The server trims what it saves, so surrounding spaces are no change.
  const changed =
    !saved ||
    spec.fields.some((field) => (values[field.key] ?? "").trim() !== initialValues[field.key]) ||
    name.trim() !== initialName ||
    (makeDefault && !saved.default);
  const missing = spec.fields.find((field) => !field.optional && !values[field.key]?.trim());
  // A new identity beside others needs a name, and a named one keeps one. An
  // existing unnamed one (the single identity from before) shows as the
  // cloud's name and verifies as it is.
  const nameRequired = several && (!saved || initialName !== "");
  const nameMissing = nameRequired && !name.trim();
  const title = saved?.name ?? `New ${spec.name} identity`;

  /** The form shows exactly what `entry` saves. */
  const showEntry = (entry: Entry | null) => {
    setValues(savedValues(cloud, entry));
    setName(savedName(entry));
    setMakeDefault(entry?.default ?? false);
  };

  const showSaved = (next: Identities, id: string | null) => {
    onSaved(next);
    showEntry(
      id
        ? (entriesOf(next, cloud).find((candidate) => candidate.id === id) ?? null)
        : (entriesOf(next, cloud).find((candidate) => candidate.default) ?? null),
    );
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

  const submit = async () => {
    setResult(null);
    let shown = saved;
    if (changed) {
      try {
        const next = await api.save(
          cloud,
          saved,
          { values, name, makeDefault },
          perIdentity,
          adding && !saved,
        );
        if (!saved && next.identityId) setOwnId(next.identityId);
        showSaved(next.identities, next.identityId ?? saved?.id ?? null);
        shown =
          entriesOf(next.identities, cloud).find((entry) =>
            next.identityId ? entry.id === next.identityId : entry.default,
          ) ?? null;
      } catch (error) {
        if (changedMeanwhile(error)) {
          // Show what is saved now, in the form too: saving again never
          // writes this draft over a version the admin hasn't seen.
          const current = await reloadSaved();
          const now = current
            ? (entriesOf(current, cloud).find((entry) =>
                saved?.id ? entry.id === saved.id : entry.default,
              ) ?? null)
            : null;
          if (current) showEntry(now);
          // Another admin set the cloud up first: this page now edits theirs.
          if (!saved && now?.id) setOwnId(now.id);
          if (saved && current && !now) {
            throw new Error(`Someone removed this ${spec.name} identity meanwhile.`, {
              cause: error,
            });
          }
          throw new Error(
            `Someone changed this ${spec.name} identity meanwhile. It now shows what is saved; make your change again.`,
            { cause: error },
          );
        }
        throw new Error(userErrorText(error, "Couldn't save it. Try again."), {
          cause: error,
        });
      }
    }
    if (!shown) return false;
    try {
      setResult(await api.verify(cloud, shown));
    } catch (error) {
      setResult({
        ok: false,
        message: userErrorText(error, "Couldn't verify it. Try again."),
      });
    }
    // Stay on the page with the result.
    return false;
  };

  const resume = async () => {
    if (!saved) return;
    try {
      onSaved(await api.resume(cloud, saved));
      toast(`${saved.name} resumed`);
    } catch (error) {
      if (changedMeanwhile(error)) {
        const current = await reloadSaved();
        const now = current
          ? (entriesOf(current, cloud).find((entry) =>
              saved.id ? entry.id === saved.id : entry.default,
            ) ?? null)
          : null;
        if (current) showEntry(now);
        toast.error(`${saved.name} changed meanwhile. Check it, then resume.`);
        return;
      }
      toast.error(userErrorText(error, "Couldn't resume it. Try again."));
    }
  };

  // Someone removed the identity this page edits: nothing to save or verify.
  if (ownId && !saved) {
    return (
      <DetailPage back={back} className={FLUSH_DETAIL_PAGE_CLASS}>
        <Notice tone="info" title="This identity was removed" />
      </DetailPage>
    );
  }
  const trust = trustValues(cloud, identities, saved, values);
  return (
    <FormPage
      className={FLUSH_FORM_PAGE_CLASS}
      back={back}
      title={title}
      headerAside={
        // The default can't be removed while another identity exists: the
        // Default row says to move the default first.
        saved && !(saved.default && several) ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${saved.name}`}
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
      submitDisabled={Boolean(missing) || nameMissing || !identities.issuer}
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
            Agents don't get {spec.name} credentials from it.
          </Notice>
        ) : null}
        {cloud === "aws" && saved?.federation === "external_id" ? (
          <Notice tone="info">
            This role uses an external ID. Saving it here switches it to the workspace's token.
          </Notice>
        ) : null}
        {perIdentity ? (
          <Field label="Name" id={`cloud-identity-${cloud}-name`} optional={!nameRequired}>
            <TextInput
              value={name}
              placeholder={`${spec.name} read-only`}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        ) : null}
        {several ? (
          <SettingRow
            label="Default"
            description={
              saved?.default
                ? "Chats and schedules use it unless their agent chooses another. Make another identity the default to change or remove this one."
                : "Chats and schedules use it unless their agent chooses another."
            }
            control={
              <Switch
                checked={makeDefault}
                disabled={saved?.default === true}
                aria-label="Default"
                onCheckedChange={(checked) => setMakeDefault(checked)}
              />
            }
          />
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
        title={`Remove ${saved?.name ?? spec.name}?`}
        consequences={[
          saved && !saved.default
            ? `Agents that use it get the default ${spec.name} identity instead.`
            : `New agent commands in this workspace get no ${spec.name} credentials.`,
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
              const now = current
                ? (entriesOf(current, cloud).find((entry) =>
                    saved.id ? entry.id === saved.id : entry.default,
                  ) ?? null)
                : null;
              if (current && !now) {
                toast(`${saved.name} removed`);
                back.onClick();
                return;
              }
              if (current) showEntry(now);
              toast.error(`${saved.name} changed meanwhile. Check it before removing it.`);
              return;
            }
            throw new Error(`Couldn't remove it. ${userErrorText(error, "Try again.")}`, {
              cause: error,
            });
          }
          await reloadSaved();
          toast(`${saved.name} removed`);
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
  saved: Entry | null,
  values: Record<string, string>,
): { before: TrustValue[]; after: TrustValue[] } {
  const issuer = identities.issuer ? [{ label: "Issuer", value: identities.issuer }] : [];
  if (cloud !== "gcp") {
    return {
      before: [
        ...issuer,
        {
          label: "Audience",
          value:
            (typeof saved?.record.audience === "string" ? saved.record.audience : null) ??
            CLOUDS[cloud].audience ??
            "",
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
