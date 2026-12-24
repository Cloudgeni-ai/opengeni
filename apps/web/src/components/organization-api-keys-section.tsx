import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import {
  DEVELOPER_SETUP_API_KEY_PRESET,
  type OrganizationServiceAccountRole,
  type Permission,
} from "@opengeni/contracts";
import { CheckIcon, CopyIcon, KeyRoundIcon, PlusIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { ModelsFormPage } from "@opengeni/react/app/components/models/models-ui";
import {
  PermissionChecklist,
  WorkspaceScopeFields,
} from "@/components/organization-access/organization-access-fields";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Button } from "@opengeni/react/ui/button";
import { CopyField } from "@opengeni/react/ui/copy-field";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, FieldStack, TextArea, TextInput } from "@opengeni/react/ui/field";
import { SelectMenu, type SelectOption } from "@opengeni/react/ui/select-menu";
import { ListRow, ListRowSkeleton, RowList, type RowListColumn } from "@opengeni/react/ui/list-row";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { Notice } from "@opengeni/react/ui/notice";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { SecretOnce } from "@/components/ui/secret-field";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import {
  apiErrorDetails,
  isPermissionDenied,
  userErrorText,
  userErrorTextWithoutReference,
} from "@opengeni/react/ui/api-error";
import { RetryButton } from "@opengeni/react/ui/retry-button";
import { apiKeyStatus } from "@/lib/api-key-status";
import { permissionLabel } from "@/lib/api-key-presets";
import {
  apiKeyPolicySummary,
  creatorCanGive,
  creatorCanGiveInChosenWorkspaces,
  isMemberLevelApiKey,
  type KeyCreatorGrants,
  memberLevelPermission,
  presetPermissions,
  scopeSummary,
  serviceAccountFullAccessPermissions,
  type OrganizationWorkspaceScope,
} from "@/lib/organization-access";
import type { ApiKey } from "@opengeni/react/app/types";

type CreateOrganizationApiKeyRequest = Parameters<
  ChatClient<OpenGeniBrowserClient>["createOrganizationApiKey"]
>[1];
type CreateApiKeyResponse = Awaited<
  ReturnType<ChatClient<OpenGeniBrowserClient>["createOrganizationApiKey"]>
>;

type OrganizationApiKeysSectionProps = {
  organizationId: string;
  canManage: boolean;
  listApiKeys: () => Promise<ApiKey[]>;
  createApiKey: (request: CreateOrganizationApiKeyRequest) => Promise<CreateApiKeyResponse>;
  deleteApiKey: (apiKeyId: string) => Promise<ApiKey>;
  /**
   * Optional URL state: "new-key" shows Create API key in place of the list.
   * Without it the page keeps the state itself.
   */
  view?: "new-key" | undefined;
  onViewChange?: (view: "new-key" | undefined) => void;
  /** Shared workspaces for "Only selected workspaces"; null while loading. */
  workspaces?: { id: string; name: string }[] | null;
  /** The organization's service accounts, for "Service account" on Create API key. */
  listServiceAccounts?: () => Promise<KeyHolder[]>;
  /** Create API key opened from a service account's page. */
  initialServiceAccountId?: string;
  /**
   * An organization admin who isn't the owner: creates, changes and revokes
   * only keys that can't manage people, keys or billing, held by member
   * service accounts, as the server allows.
   */
  memberLevelOnly?: boolean;
  /**
   * With `memberLevelOnly`, the person's own grants: a key never gets what
   * they don't hold themselves (secret values outside their workspaces).
   */
  creatorGrants?: KeyCreatorGrants;
};

type KeyHolder = { id: string; name: string; role: "admin" | "member" };

const defaultKeyName = "Organization automation";
const NEW_HOLDER = "new";

type KeyAccessChoice = "full" | "read" | "developer_setup" | "custom";
const KEY_ACCESS_CHOICES: SelectOption<KeyAccessChoice>[] = [
  {
    value: "full",
    label: "Full access",
    description: "Everything, including people, keys, billing and secret values.",
  },
  {
    value: DEVELOPER_SETUP_API_KEY_PRESET.id,
    label: DEVELOPER_SETUP_API_KEY_PRESET.label,
    description: DEVELOPER_SETUP_API_KEY_PRESET.description,
  },
  {
    value: "read",
    label: "Read only",
    description:
      "See sessions, files, knowledge and settings. Can't change anything or read secret values.",
  },
  {
    value: "custom",
    label: "Custom",
    description: "Pick exactly what it can do.",
  },
];

/**
 * The most a key can be given: everything (`admin`), or what a member service
 * account's keys may hold, because the person creating it isn't the owner,
 * its holder is a member, or its holder's role couldn't be loaded. `null`
 * while the chosen holder's role is still loading.
 */
type KeyCeiling =
  | { role: "admin" }
  | { role: "member"; because: "not_owner" | "member_holder" | "unknown_holder" }
  | null;

/** What a choice's key would hold under a role, as the server judges it. */
function choiceKey(
  choice: KeyAccessChoice,
  role: OrganizationServiceAccountRole,
): Parameters<typeof isMemberLevelApiKey>[0] {
  if (choice === "developer_setup")
    return { permissions: DEVELOPER_SETUP_API_KEY_PRESET.permissions, permissionMode: "legacy" };
  if (choice === "full")
    return { permissions: serviceAccountFullAccessPermissions(role), permissionMode: "explicit" };
  if (choice === "read")
    return { permissions: presetPermissions("read_only"), permissionMode: "explicit" };
  return { permissions: [], permissionMode: "explicit" };
}

/**
 * The access choices under a ceiling. Full access is everything the ceiling
 * allows (for a member, "Full member access"); a choice it can't hold stays
 * visible, off, saying why. `withheld`: what Full member access leaves out
 * because the person creating the key doesn't hold it; `chosenOnly`: what it
 * leaves out only because the key reaches every workspace.
 */
function keyAccessChoices(
  ceiling: KeyCeiling,
  withheld: readonly string[] = [],
  chosenOnly: readonly string[] = [],
): SelectOption<KeyAccessChoice>[] {
  if (ceiling?.role !== "member") return KEY_ACCESS_CHOICES;
  const beyond = withheld.filter((permission) => !chosenOnly.includes(permission));
  const labels = (permissions: readonly string[]) => permissions.map(permissionLabel).join(", ");
  return KEY_ACCESS_CHOICES.map((choice) => {
    if (choice.value === "full")
      return {
        ...choice,
        label: "Full member access",
        description:
          withheld.length === 0
            ? "Everything except managing people, keys, billing and budgets. Includes secret values."
            : [
                beyond.length === 0
                  ? "Everything except managing people, keys, billing and budgets."
                  : `Everything except managing people, keys, billing and budgets, and what's beyond your own access: ${labels(beyond)}.`,
                ...(chosenOnly.length > 0
                  ? [`${labels(chosenOnly)} only for chosen workspaces.`]
                  : []),
              ].join(" "),
      };
    if (isMemberLevelApiKey(choiceKey(choice.value, "member"))) return choice;
    return {
      ...choice,
      disabled: true,
      disabledReason:
        ceiling.because === "not_owner"
          ? "Sets budgets, which only the organization owner can give."
          : ceiling.because === "unknown_holder"
            ? "Couldn't load this service account's role. Reload the page to use Developer setup."
            : "Sets budgets, which needs an admin service account.",
    };
  });
}

const COLUMNS: RowListColumn[] = [
  { id: "lastUsed", label: "Last used", width: 116 },
  { id: "created", label: "Created", width: 116 },
];

/**
 * Organization settings > Developer: the organization's API keys first, then
 * the integration guide, collapsed.
 */
export function OrganizationApiKeysSection(props: OrganizationApiKeysSectionProps) {
  const { canManage, listApiKeys, memberLevelOnly = false } = props;
  const mountedRef = useRef(true);
  const readSequenceRef = useRef(0);
  const mutationSequenceRef = useRef(0);
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [apiKeysError, setApiKeysError] = useState<Error | null>(null);
  const [apiKeysLoaded, setApiKeysLoaded] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [localView, setLocalView] = useState<"new-key" | undefined>(undefined);
  const [revokingKey, setRevokingKey] = useState<ApiKey | null>(null);
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const view = props.onViewChange ? props.view : localView;
  const setView = props.onViewChange ?? setLocalView;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readSequenceRef.current += 1;
      mutationSequenceRef.current += 1;
    };
  }, []);

  const refreshApiKeys = useCallback(async () => {
    const sequence = readSequenceRef.current + 1;
    readSequenceRef.current = sequence;
    if (!canManage) {
      setApiKeys([]);
      setApiKeysError(null);
      setApiKeysLoaded(true);
      return;
    }
    try {
      const nextApiKeys = await listApiKeys();
      if (!mountedRef.current || readSequenceRef.current !== sequence) return;
      setApiKeys(nextApiKeys);
      setApiKeysError(null);
    } catch (error) {
      if (!mountedRef.current || readSequenceRef.current !== sequence) return;
      setApiKeysError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (mountedRef.current && readSequenceRef.current === sequence) {
        setApiKeysLoaded(true);
      }
    }
  }, [canManage, listApiKeys]);

  useEffect(() => {
    void refreshApiKeys();
  }, [refreshApiKeys]);

  async function createKey(request: CreateOrganizationApiKeyRequest): Promise<string | null> {
    const sequence = mutationSequenceRef.current + 1;
    mutationSequenceRef.current = sequence;
    const result = await props.createApiKey(request);
    if (!mountedRef.current || mutationSequenceRef.current !== sequence) return null;
    setApiKeys((current) => [
      result.apiKey,
      ...current.filter((key) => key.id !== result.apiKey.id),
    ]);
    setStatusMessage("Organization API key created. Copy it before you leave this page.");
    return result.token;
  }

  async function revokeKey(apiKey: ApiKey): Promise<void> {
    const sequence = mutationSequenceRef.current + 1;
    mutationSequenceRef.current = sequence;
    setBusyKeyId(apiKey.id);
    try {
      const revoked = await props.deleteApiKey(apiKey.id);
      if (!mountedRef.current || mutationSequenceRef.current !== sequence) return;
      setApiKeys((current) => current.map((key) => (key.id === revoked.id ? revoked : key)));
      setStatusMessage(`Revoked ${apiKey.name}.`);
      toast.success(`Revoked ${apiKey.name}`, {
        description: "Requests using it are refused from now on.",
      });
    } catch (error) {
      if (!mountedRef.current || mutationSequenceRef.current !== sequence) return;
      throw new Error(`Couldn't revoke ${apiKey.name}. ${userErrorText(error)}`, { cause: error });
    } finally {
      if (mountedRef.current && mutationSequenceRef.current === sequence) setBusyKeyId(null);
    }
  }

  const status = (
    <span role="status" aria-live="polite" className="sr-only">
      {statusMessage}
    </span>
  );

  if (view === "new-key" && canManage) {
    return (
      <>
        {status}
        <CreateApiKeyPage
          onClose={() => setView(undefined)}
          onCreate={createKey}
          workspaces={props.workspaces ?? null}
          memberLevelOnly={memberLevelOnly}
          {...(props.listServiceAccounts ? { listServiceAccounts: props.listServiceAccounts } : {})}
          {...(props.initialServiceAccountId
            ? { initialServiceAccountId: props.initialServiceAccountId }
            : {})}
          {...(memberLevelOnly && props.creatorGrants
            ? { creatorGrants: props.creatorGrants }
            : {})}
        />
      </>
    );
  }

  const openCreate = () => setView("new-key");
  const createButton = (
    <RowButton variant="default" onClick={openCreate}>
      <PlusIcon aria-hidden="true" />
      Create API key
    </RowButton>
  );
  const activeCount = apiKeys.filter((key) => apiKeyStatus(key) === "active").length;
  const listed = canManage && apiKeysLoaded && !(apiKeysError && apiKeys.length === 0);

  let body;
  // A permission refusal reads the same as not having it: say who can, no Try again.
  if (!canManage || (apiKeysError && apiKeys.length === 0 && isPermissionDenied(apiKeysError))) {
    body = (
      <Notice tone="muted" title="You can't manage organization API keys">
        Ask an organization owner or admin to create or revoke them.
      </Notice>
    );
  } else if (apiKeysError && apiKeys.length === 0) {
    body = (
      <ErrorMessage
        variant="block"
        title="Couldn't load organization API keys."
        announce
        action={<RetryButton onRetry={() => refreshApiKeys()} />}
        {...apiErrorDetails(apiKeysError)}
      >
        {userErrorTextWithoutReference(apiKeysError)}
      </ErrorMessage>
    );
  } else if (!apiKeysLoaded) {
    body = (
      <RowList label="Organization API keys" columns={COLUMNS} busy flush>
        <ListRowSkeleton count={2} />
      </RowList>
    );
  } else if (apiKeys.length === 0) {
    body = (
      <EmptyState
        variant="page"
        icon={<KeyRoundIcon />}
        title="No organization API keys yet"
        description="Create a key for a server that creates and runs workspaces for your product."
        action={
          <Button type="button" onClick={openCreate} className="pointer-coarse:h-11">
            <PlusIcon aria-hidden="true" />
            Create API key
          </Button>
        }
        className="pt-8 pb-6"
      />
    );
  } else {
    body = (
      <div className="flex min-w-0 flex-col gap-3">
        {apiKeysError ? (
          <ErrorMessage
            variant="inline"
            title="Couldn't refresh organization API keys."
            announce
            action={<RetryButton onRetry={() => refreshApiKeys()} />}
            {...apiErrorDetails(apiKeysError)}
          >
            {userErrorTextWithoutReference(apiKeysError)}
          </ErrorMessage>
        ) : null}
        <RowList label="Organization API keys" columns={COLUMNS} nameLabel="Key" flush>
          {apiKeys.map((apiKey) => {
            const keyStatus = apiKeyStatus(apiKey);
            return (
              <ListRow
                key={apiKey.id}
                leading={<LogoTile icon={<KeyRoundIcon />} />}
                title={apiKey.name}
                status={
                  keyStatus === "active" ? undefined : (
                    <StatusBadge variant="dot" status={keyStatus}>
                      {keyStatus === "revoked" ? "Revoked" : "Expired"}
                    </StatusBadge>
                  )
                }
                description={
                  <>
                    {apiKey.serviceAccount ? `${apiKey.serviceAccount.name} · ` : null}
                    <span translate="no" className="font-mono">
                      {apiKey.prefix}…
                    </span>
                    {apiKey.permissionMode === "explicit" && apiKey.policy
                      ? ` · ${apiKeyPolicySummary(apiKey.policy)} · ${scopeSummary(apiKey.policy.workspaceScope, props.workspaces ?? null)}`
                      : null}
                    {apiKey.description ? ` · ${apiKey.description}` : null}
                  </>
                }
                cells={{
                  lastUsed: apiKey.lastUsedAt ? (
                    <RelativeTime date={apiKey.lastUsedAt} />
                  ) : (
                    <span className="text-fg-subtle">Never</span>
                  ),
                  created: <RelativeTime date={apiKey.createdAt} format="date" />,
                }}
                control={
                  keyStatus === "revoked" ||
                  (memberLevelOnly && !isMemberLevelApiKey(apiKey)) ? undefined : (
                    <RowButton
                      aria-label={`Revoke organization API key ${apiKey.name}`}
                      disabled={busyKeyId !== null}
                      onClick={() => setRevokingKey(apiKey)}
                    >
                      Revoke
                    </RowButton>
                  )
                }
              />
            );
          })}
        </RowList>
      </div>
    );
  }

  return (
    <>
      {status}
      <SectionStack>
        <Section
          title="API keys"
          description={
            listed && apiKeys.length > 0
              ? `${activeCount === 0 ? "No active keys" : `${activeCount} active`}. Server credentials that create and run every shared workspace, never Personal ones.`
              : "Server credentials that create and run every shared workspace, never Personal ones."
          }
          action={listed && apiKeys.length > 0 ? createButton : undefined}
        >
          {body}
        </Section>
        <IntegrationGuide organizationId={props.organizationId} />
        <DestructiveConfirm
          open={revokingKey !== null}
          onOpenChange={(open) => {
            if (!open) setRevokingKey(null);
          }}
          title={`Revoke ${revokingKey?.name ?? "this key"}?`}
          consequences={
            revokingKey
              ? [
                  `Every request using ${revokingKey.prefix}… is refused right away.`,
                  "Anything using it needs a new key to keep working.",
                  "This can't be undone.",
                ]
              : []
          }
          confirmLabel="Revoke key"
          pendingLabel="Revoking…"
          onConfirm={async () => {
            if (revokingKey) await revokeKey(revokingKey);
          }}
        />
      </SectionStack>
    </>
  );
}

/** Create API key: its own page, and the key shown once on the same page. */
function CreateApiKeyPage({
  onClose,
  onCreate,
  workspaces,
  listServiceAccounts,
  initialServiceAccountId,
  memberLevelOnly,
  creatorGrants,
}: {
  onClose: () => void;
  onCreate: (request: CreateOrganizationApiKeyRequest) => Promise<string | null>;
  workspaces: { id: string; name: string }[] | null;
  listServiceAccounts?: () => Promise<KeyHolder[]>;
  initialServiceAccountId?: string;
  memberLevelOnly: boolean;
  creatorGrants?: KeyCreatorGrants;
}) {
  // Who holds the key: a new service account named after it, or an existing one.
  const [holders, setHolders] = useState<KeyHolder[] | null>(null);
  const [holder, setHolder] = useState<string>(initialServiceAccountId ?? NEW_HOLDER);
  useEffect(() => {
    if (!listServiceAccounts) return;
    let live = true;
    listServiceAccounts()
      .then((accounts) => {
        if (!live) return;
        // An admin who isn't the owner gives keys only to member service accounts.
        setHolders(memberLevelOnly ? accounts.filter((each) => each.role === "member") : accounts);
        if (
          memberLevelOnly &&
          accounts.find((each) => each.id === initialServiceAccountId)?.role === "admin"
        )
          setHolder(NEW_HOLDER);
      })
      .catch(() => {
        if (live) setHolders([]);
      });
    return () => {
      live = false;
    };
  }, [initialServiceAccountId, listServiceAccounts, memberLevelOnly]);
  const [name, setName] = useState(defaultKeyName);
  const [description, setDescription] = useState("");
  const [access, setAccess] = useState<KeyAccessChoice>(memberLevelOnly ? "read" : "full");
  // The key's ceiling is its service account's role. A new service account
  // becomes an admin only when the key needs it, which only the owner can give.
  const chosenHolder =
    holder === NEW_HOLDER ? undefined : holders?.find((each) => each.id === holder);
  // An existing holder missing from the list: still loading, or its role is
  // unknown (the list failed). Member level works for either role.
  const holderRoleUnknown = holder !== NEW_HOLDER && !chosenHolder;
  const ceiling: KeyCeiling = memberLevelOnly
    ? { role: "member", because: "not_owner" }
    : chosenHolder?.role === "member"
      ? { role: "member", because: "member_holder" }
      : holderRoleUnknown && holders === null && listServiceAccounts
        ? null
        : holderRoleUnknown
          ? { role: "member", because: "unknown_holder" }
          : { role: "admin" };
  const ceilingRole: OrganizationServiceAccountRole = ceiling?.role ?? "admin";
  const [custom, setCustom] = useState<string[]>(() => presetPermissions("read_only"));
  const [scope, setScope] = useState<OrganizationWorkspaceScope>({ kind: "all" });
  // A key never gets what its creator doesn't hold, wherever it reaches.
  const creatorGives = (permission: string) =>
    !creatorGrants || creatorCanGive(creatorGrants, scope, permission);
  const canGrant = (permission: string) =>
    (ceilingRole === "admin" || memberLevelPermission(permission)) && creatorGives(permission);
  // A key for every workspace also reaches ones created later, so what the
  // creator holds only in some workspaces is for chosen workspaces only.
  const chosenWorkspacesOnly = (permission: string) =>
    scope.kind === "all" &&
    !!creatorGrants &&
    creatorCanGiveInChosenWorkspaces(
      creatorGrants,
      permission,
      (workspaces ?? []).map((workspace) => workspace.id),
    );
  const withheldFromFull = serviceAccountFullAccessPermissions(ceilingRole).filter(
    (each) => !creatorGives(each),
  );
  const accessChoices = keyAccessChoices(
    ceiling,
    withheldFromFull,
    withheldFromFull.filter(chosenWorkspacesOnly),
  );
  const chosenAccess = accessChoices.find((choice) => choice.value === access);
  // Only after switching holder: a choice the new holder can't hold says why at once.
  const unavailableReason = chosenAccess?.disabled ? chosenAccess.disabledReason : undefined;
  const [accessError, setAccessError] = useState<{ permissions?: string; workspaces?: string }>({});
  const [nameError, setNameError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // On the one-time step focus moves to Copy, so the key isn't skipped unseen.
    if (token) pageRef.current?.querySelector<HTMLElement>("[data-slot=form-body] button")?.focus();
  }, [token]);

  if (token) {
    return (
      <div ref={pageRef} className="min-w-0">
        <ModelsFormPage
          backLabel="Developer"
          onClose={onClose}
          title="API key created"
          description={name.trim() || defaultKeyName}
          submitLabel="I've saved it"
          cancelLabel={null}
          onSubmitted={onClose}
        >
          <SecretOnce
            value={token}
            label="API key"
            details={
              <>
                Store it on your server as{" "}
                <code translate="no" className="font-mono text-fg">
                  OPENGENI_API_KEY
                </code>
                . Never ship it to a browser or app.
              </>
            }
          />
        </ModelsFormPage>
      </div>
    );
  }

  return (
    <div ref={pageRef} className="min-w-0">
      <ModelsFormPage
        backLabel="Developer"
        onClose={onClose}
        title="Create API key"
        description="For servers and agents that can't sign in through a browser. It never opens Personal workspaces."
        submitLabel="Create API key"
        pendingLabel="Creating…"
        onSubmit={async () => {
          const trimmed = name.trim();
          if (!trimmed) {
            setNameError("Name the key.");
            return false;
          }
          // Shown in place already; nothing is sent.
          if (unavailableReason) return false;
          if (ceiling === null)
            throw new Error("Service accounts are still loading. Try again in a moment.");
          const permissions =
            access === "custom"
              ? (custom.filter(canGrant) as Permission[])
              : access === "read"
                ? presetPermissions("read_only")
                : serviceAccountFullAccessPermissions(ceilingRole).filter(canGrant);
          if (access === "custom" && permissions.length === 0) {
            setAccessError({ permissions: "Pick at least one permission." });
            return false;
          }
          if (scope.kind === "selected" && scope.workspaceIds.length === 0) {
            setAccessError({ workspaces: "Choose at least one workspace." });
            return false;
          }
          try {
            const created = await onCreate({
              name: trimmed,
              ...(holder !== NEW_HOLDER ? { serviceAccountId: holder } : {}),
              ...(description.trim() ? { description: description.trim() } : {}),
              // Developer setup keeps its own server-defined tier.
              ...(access === "developer_setup"
                ? { access }
                : {
                    policy: {
                      // A member's Full access is an explicit list; the server stores it as Custom.
                      preset:
                        access === "read"
                          ? "read_only"
                          : access === "full" && ceilingRole === "admin"
                            ? "full"
                            : "custom",
                      permissions,
                      workspaceScope: scope,
                    },
                  }),
            });
            if (created === null) return false;
            setToken(created);
            return false;
          } catch (error) {
            throw new Error(
              `The key wasn't created. ${userErrorText(error, "Check your permission and plan limit, then try again.")}`,
              { cause: error },
            );
          }
        }}
      >
        <FieldStack>
          <Field label="Name" error={nameError ?? undefined}>
            <TextInput
              value={name}
              suppressAutofill
              maxLength={200}
              placeholder="Production automation"
              onChange={(event) => {
                setName(event.target.value);
                setNameError(null);
              }}
            />
          </Field>
          <Field label="Description" optional>
            <TextArea
              value={description}
              rows={3}
              maxLength={500}
              placeholder="What will use this key?"
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
          {listServiceAccounts ? (
            <Field label="Service account">
              <SelectMenu
                options={[
                  {
                    value: NEW_HOLDER,
                    label: "New service account",
                    description: "Named after this key.",
                  },
                  ...(holders ?? []).map((each) => ({
                    value: each.id,
                    label: each.name,
                    meta: each.role === "admin" ? "Admin" : "Member",
                  })),
                ]}
                value={holder}
                onValueChange={(next) => {
                  setHolder(next);
                  setAccessError({});
                }}
                loading={holders === null}
                className="w-full"
              />
            </Field>
          ) : null}
          <Field
            label="Access"
            // Unknown until the chosen service account's role loads.
            hint={ceiling === null ? undefined : chosenAccess?.description}
            error={unavailableReason}
          >
            <SelectMenu
              options={accessChoices}
              value={access}
              onValueChange={(next) => {
                setAccess(next);
                setAccessError({});
              }}
              loading={ceiling === null}
              showMetaInTrigger={false}
              className="w-full"
            />
          </Field>
          {access === "custom" ? (
            <Field label="Permissions" group error={accessError.permissions}>
              <PermissionChecklist
                selected={custom}
                canGrant={canGrant}
                {...(ceiling?.role === "member"
                  ? {
                      withheldHint: (permission: string) =>
                        !creatorGives(permission) && memberLevelPermission(permission)
                          ? chosenWorkspacesOnly(permission)
                            ? "only for chosen workspaces"
                            : "beyond your own access"
                          : ceiling.because === "not_owner"
                            ? "only the organization owner"
                            : ceiling.because === "unknown_holder"
                              ? "role couldn't be loaded"
                              : "needs an admin service account",
                    }
                  : {})}
                onChange={(next) => {
                  setCustom(next);
                  setAccessError({});
                }}
              />
            </Field>
          ) : null}
          {access === "developer_setup" ? null : (
            <WorkspaceScopeFields
              organizationName="this organization"
              scope={scope}
              onScopeChange={(next) => {
                setScope(next);
                setAccessError({});
              }}
              workspaces={workspaces}
              {...(accessError.workspaces ? { error: accessError.workspaces } : {})}
            />
          )}
        </FieldStack>
      </ModelsFormPage>
    </div>
  );
}

/** How an external product uses the key: collapsed, for the people who need it. */
function IntegrationGuide({ organizationId }: { organizationId: string }) {
  const quickStart = organizationQuickStart(organizationId);
  const [copied, setCopied] = useState(false);
  return (
    <div className="min-w-0">
      <Disclosure
        title="Integration guide"
        summary="Organization ID, what a key can reach, and a quick start"
      >
        <div className="flex min-w-0 flex-col gap-5 pt-2 pb-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="text-fg-muted">Organization ID</span>
            <CopyField value={organizationId} label="organization ID" size="md" />
          </div>
          <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-sm leading-5 text-fg-muted">
            <li>
              The key can create, configure and run every shared workspace, and manage their API
              keys.
            </li>
            <li>Each workspace holds one customer's settings, sessions, files and tools.</li>
            <li>Personal workspaces and personal resources stay with their person.</li>
          </ul>
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex min-w-0 items-center justify-between gap-3">
              <h3 className="text-sm leading-5 font-medium text-fg">Quick start</h3>
              <RowButton
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(quickStart);
                    setCopied(true);
                  } catch {
                    toast.error("Couldn't copy the code", {
                      description: "Select it and copy it by hand.",
                    });
                  }
                }}
              >
                {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
                {copied ? "Copied" : "Copy code"}
              </RowButton>
            </div>
            <pre
              tabIndex={0}
              className="max-w-full overflow-auto overscroll-contain rounded-[14px] border border-border bg-surface p-4 text-xs leading-[18px] text-fg"
            >
              <code translate="no" className="font-mono">
                {quickStart}
              </code>
            </pre>
            <p className="text-xs leading-[18px] text-fg-muted">
              After an unclear result, send the same external source and tenant ID again. You get
              the original workspace back, with its settings unchanged.
            </p>
          </div>
        </div>
      </Disclosure>
    </div>
  );
}

function organizationQuickStart(organizationId: string): string {
  return `import { OpenGeniClient } from "@opengeni/sdk";

const client = new OpenGeniClient({
  baseUrl: process.env.OPENGENI_API_BASE_URL!,
  apiKey: process.env.OPENGENI_API_KEY!,
});

const { workspace } = await client.ensureWorkspace({
  accountId: "${organizationId}",
  externalSource: "your-product",
  externalId: tenant.id,
  name: tenant.name,
});

const session = await client.createSession(workspace.id, {
  initialMessage: userMessage,
  idempotencyKey: productRequest.id,
  agent: {
    identity: "You are Acme's assistant. You help customers with their orders.",
    // Start from nothing and turn on what this agent needs.
    capabilities: { from: "none", webSearch: true, knowledge: true },
  },
  skills: selectedSkills,
});

// session.agent and session.effectiveTools show what it can do.`;
}
