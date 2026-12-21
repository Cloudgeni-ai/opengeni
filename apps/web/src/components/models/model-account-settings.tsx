import type {
  ModelAccountRotationMode,
  ModelAccountSettingKey,
  ModelAccountSettingValues,
  ModelAccountSettingsOverview,
  UpdateOrganizationModelAccountSettingsRequest,
  UpdateWorkspaceModelAccountSettingsRequest,
  WorkspaceModelAccountSettings,
} from "@opengeni/sdk";
import { LockIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import {
  invalidateSharedQueries,
  sharedQueryWriter,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { CheckboxField, FieldStack } from "@opengeni/react/ui/field";
import { ListRowSkeleton, RowList } from "@opengeni/react/ui/list-row";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Section } from "@opengeni/react/ui/section";
import {
  SettingNavRow,
  SettingRow,
  SettingRowGroup,
  SettingRowLink,
} from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import {
  FallbackOrderControl,
  isRouteFallbackKey,
  modelFallbackOrder,
} from "./model-account-policy-controls";
import { ModelsFormPage } from "@opengeni/react/app/components/models/models-ui";

/* ----------------------------------------------------------------------------
   Using subscriptions: the default rules for the organization's model
   subscriptions. The Defaults scope sets each rule; a shared workspace can
   change a rule for itself unless the organization keeps it the same
   everywhere ("What workspaces can change"). Every value is resolved by the
   server (`subscription_effective_settings`); this file only shows what it
   returns and where each value comes from.

   One switch per provider says whether new chats share work between that
   provider's subscriptions. A rule that only matters while another is on
   (the fallback order) is indented under it and shown only then. A person
   turns their own subscription on per workspace on its own page (D-53), so
   there is no separate personal-fallback rule. On the Defaults scope each
   rule says which workspaces use it; on a workspace each rule says whether it
   uses the default or was changed there, with the default's value.
   -------------------------------------------------------------------------- */

/** The rules on these pages, in order. `providers` is changed on each provider's own page. */
export type AccountRule =
  | "rotation"
  | "personalConnectionsAllowed"
  | "crossProviderFailover"
  | "fallbackOrder";

type SwitchRule = "personalConnectionsAllowed" | "crossProviderFailover";

export const ACCOUNT_RULES: readonly AccountRule[] = [
  "rotation",
  "personalConnectionsAllowed",
  "crossProviderFailover",
  "fallbackOrder",
];

const RULES: Record<AccountRule, { label: string; description: string }> = {
  rotation: {
    label: "Spread work across accounts",
    description: "Spread new chats across a provider’s accounts, or start them on its primary one.",
  },
  personalConnectionsAllowed: {
    label: "Personal subscriptions",
    description:
      "People can connect their own subscriptions and use them for their own messages, where they turn them on.",
  },
  crossProviderFailover: {
    label: "Switch models when subscriptions run out",
    description: "Continue on the next model in the fallback order instead of waiting.",
  },
  fallbackOrder: {
    label: "Fallback order",
    description: "The models to try next, in order.",
  },
};

const PROVIDER_NAMES: Record<string, string> = {
  codex: "Codex",
  claude: "Claude",
  xai: "SuperGrok",
  antigravity: "Google Antigravity (Gemini)",
};
const PROVIDER_ORDER = ["codex", "claude", "xai"];

function providerName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}

/** Providers with a rotation rule, Codex, Claude, SuperGrok first. */
function rotationProviders(rotation: ModelAccountSettingValues["rotation"]): string[] {
  const rank = (provider: string) => {
    const index = PROVIDER_ORDER.indexOf(provider);
    return index === -1 ? PROVIDER_ORDER.length : index;
  };
  return Object.keys(rotation).sort(
    (left, right) => rank(left) - rank(right) || left.localeCompare(right),
  );
}

/** Work is spread unless the provider starts new chats on its primary account. */
const spreads = (mode: ModelAccountRotationMode | undefined) => mode !== "primary_first";

/** "3 connected. New chats are spread evenly across accounts that can serve them." */
function rotationDescription(mode: ModelAccountRotationMode, count: number | undefined): string {
  const outcome = spreads(mode)
    ? "New chats are spread evenly across accounts that can serve them."
    : "New chats start on the primary account and use another when it can’t serve them.";
  return count === undefined ? outcome : `${count} connected. ${outcome}`;
}

const onOff = (value: boolean) => (value ? "On" : "Off");

/** A rule's value in one word ("On", "Off"), or null for the fallback order. */
function ruleValue(
  values: ModelAccountSettingValues,
  rule: AccountRule,
  provider?: string,
): string | null {
  if (rule === "rotation") return onOff(spreads(values.rotation[provider ?? ""]?.mode));
  if (rule === "fallbackOrder") return null;
  return onOff(values[rule]);
}

function QuietHint({ children }: { children: ReactNode }) {
  return <span className="inline-flex items-center gap-1 text-xs text-fg-subtle">{children}</span>;
}

const modelId = (id: string) => id;

/** "Opus → Sonnet → GPT-6.1 Sol"; one line per preferred model. */
function fallbackLines(
  order: Record<string, string[]>,
  modelLabel: (id: string) => string,
): string[] {
  return Object.entries(modelFallbackOrder(order)).map(([model, fallbacks]) =>
    [model, ...fallbacks].map(modelLabel).join(" → "),
  );
}

function FallbackSummary({ lines }: { lines: string[] }) {
  if (lines.length === 0) return <>No fallback models yet, so work waits for an account.</>;
  return (
    <>
      {lines.map((line) => (
        <span key={line} className="block break-words">
          {line}
        </span>
      ))}
    </>
  );
}

function failureMessage(caught: unknown): string {
  const details = (caught as { details?: { reason?: unknown } } | null)?.details;
  if (details?.reason === "setting_locked") return "Your organization locked this setting.";
  if (details?.reason === "version_conflict")
    return "Someone else changed this. Reload and try again.";
  return caught instanceof Error ? caught.message : "Couldn’t save the change.";
}

/** A change to the rules shown here, for the organization or one workspace. */
type RuleChange = {
  rotation?: Record<string, { mode: ModelAccountRotationMode }>;
  personalConnectionsAllowed?: boolean;
  crossProviderFailover?: boolean;
};

const NO_HINTS: Readonly<Record<string, ReactNode>> = {};

/**
 * The rule rows, shared by the organization's page and a workspace's. The
 * caller says which rules can't change here and why, and adds the quiet
 * line under each (locked, or a way back to the organization's setting).
 */
function AccountRuleRows({
  values,
  saving,
  accountCounts,
  blocked,
  hints = NO_HINTS,
  providerHints = NO_HINTS,
  onChange,
  fallbackOrder,
  modelLabel,
  switchingAvailable,
}: {
  values: ModelAccountSettingValues;
  saving: string | null;
  /** How many accounts each provider has, when known; a provider with fewer than two has no row. */
  accountCounts?: Readonly<Record<string, number>> | undefined;
  /** Why a rule can't change here, or undefined when it can. */
  blocked: (rule: AccountRule) => string | undefined;
  /** The quiet line under a rule: locked, or a way back to the organization's setting. */
  hints?: Partial<Record<AccountRule, ReactNode>> | undefined;
  /** The same for one provider's row; falls back to the rotation rule's. */
  providerHints?: Readonly<Record<string, ReactNode>> | undefined;
  onChange: (key: string, change: RuleChange) => void;
  /** The fallback order editor. */
  fallbackOrder: ReactNode;
  modelLabel: (id: string) => string;
  /** False when this deployment doesn't switch models: no switch or order to show. */
  switchingAvailable: boolean;
}) {
  const providers = rotationProviders(values.rotation).filter(
    (provider) => accountCounts === undefined || (accountCounts[provider] ?? 0) >= 2,
  );
  const rotationBlocked = blocked("rotation");
  const switchRow = (rule: SwitchRule, children?: ReactNode) => {
    const reason = blocked(rule);
    return (
      <SettingRow
        key={rule}
        label={RULES[rule].label}
        description={RULES[rule].description}
        hint={hints[rule]}
        controlWidth="compact"
        control={
          <Switch
            checked={values[rule]}
            pending={saving === rule}
            disabled={reason !== undefined || (saving !== null && saving !== rule)}
            disabledReason={reason}
            onCheckedChange={(checked) => onChange(rule, { [rule]: checked })}
          />
        }
      >
        {children}
      </SettingRow>
    );
  };
  return (
    <>
      {providers.map((provider) => {
        const mode = values.rotation[provider]?.mode ?? "spread";
        const key = `rotation:${provider}`;
        return (
          <SettingRow
            key={key}
            label={`Spread work across ${providerName(provider)} accounts`}
            description={rotationDescription(mode, accountCounts?.[provider])}
            hint={provider in providerHints ? providerHints[provider] : hints.rotation}
            controlWidth="compact"
            control={
              <Switch
                checked={spreads(mode)}
                pending={saving === key}
                disabled={rotationBlocked !== undefined || (saving !== null && saving !== key)}
                disabledReason={rotationBlocked}
                onCheckedChange={(checked) =>
                  onChange(key, {
                    rotation: { [provider]: { mode: checked ? "spread" : "primary_first" } },
                  })
                }
              />
            }
          />
        );
      })}
      {switchRow("personalConnectionsAllowed")}
      {switchingAvailable
        ? switchRow(
            "crossProviderFailover",
            values.crossProviderFailover ? (
              <SettingRow
                label={RULES.fallbackOrder.label}
                description={
                  <FallbackSummary lines={fallbackLines(values.fallbackOrder, modelLabel)} />
                }
                hint={hints.fallbackOrder}
                control={fallbackOrder}
              />
            ) : null,
          )
        : null}
    </>
  );
}

/* ----------------------------------------------------------------------------
   Organization: its rules, and which of them workspaces can change.
   -------------------------------------------------------------------------- */

export type ModelAccountSettingsOverviewState = {
  overview: ModelAccountSettingsOverview | null;
  loading: boolean;
  error: Error | null;
  /** The rule being saved, if any. */
  saving: string | null;
  reload: () => Promise<void>;
  /** Saves a change; true once it's saved and read again. */
  update: (key: string, request: UpdateOrganizationModelAccountSettingsRequest) => Promise<boolean>;
};

/** The organization's rules and the first page of its workspaces. Owners and admins only. */
export function useModelAccountSettingsOverview(
  organizationId: string | undefined,
  enabled: boolean,
): ModelAccountSettingsOverviewState {
  const client = useAppContext().client;
  const {
    data: overview,
    loading,
    error,
    refresh: reload,
  } = useSharedQuery(
    client,
    ["model-settings", "account-settings", "organization", organizationId ?? null],
    () => client.getModelAccountSettingsOverview(organizationId!),
    { enabled: enabled && Boolean(organizationId), staleTimeMs: 300_000 },
  );
  const [saving, setSaving] = useState<string | null>(null);
  const contextGeneration = useRef(0);
  const savingRef = useRef(false);

  useEffect(() => {
    contextGeneration.current += 1;
    savingRef.current = false;
    setSaving(null);
    return () => {
      contextGeneration.current += 1;
    };
  }, [client, enabled, organizationId]);

  const update = useCallback(
    async (key: string, request: UpdateOrganizationModelAccountSettingsRequest) => {
      if (!enabled || !organizationId || !overview || savingRef.current) return false;
      const context = contextGeneration.current;
      savingRef.current = true;
      setSaving(key);
      try {
        await client.updateOrganizationModelAccountSettings(organizationId, {
          ...request,
          expectedVersion: overview.organization.version,
        });
        // Locking clears workspace overrides: re-read every workspace.
        await invalidateSharedQueries(client, ["model-settings", "account-settings"]);
        return true;
      } catch (caught) {
        if (context === contextGeneration.current) toast.error(failureMessage(caught));
        return false;
      } finally {
        if (context === contextGeneration.current) {
          savingRef.current = false;
          setSaving(null);
        }
      }
    },
    [client, enabled, organizationId, overview],
  );

  return { overview, loading, error, saving, reload, update };
}

/** "Every rule", "3 of 5 rules" or "Nothing": what workspaces can change for themselves. */
type OverviewWorkspace = ModelAccountSettingsOverview["workspaces"][number];

/** "Every rule", "3 of 5 rules" or "Nothing": what workspaces can change for themselves. */
export function changeableRulesSummary(locked: readonly string[]): string {
  const open = ACCOUNT_RULES.filter((rule) => !locked.includes(rule)).length;
  if (open === ACCOUNT_RULES.length) return "Every rule";
  if (open === 0) return "Nothing";
  return `${open} of ${ACCOUNT_RULES.length} rules`;
}

/**
 * Which workspaces use a default rule: "Used by every workspace", or "Used by
 * 2 of 3 workspaces · Research has its own (Off)". Null while some workspaces
 * aren't read (more than one page), so it never claims a count it lacks.
 */
export function ruleReach(
  workspaces: readonly OverviewWorkspace[] | null,
  rule: AccountRule,
  provider?: string,
): string | null {
  if (!workspaces || workspaces.length === 0) return null;
  const own = workspaces.filter((workspace) =>
    rule === "rotation"
      ? workspace.sources.rotation === "workspace" &&
        workspace.entrySources.rotation[provider ?? ""] === "workspace"
      : workspace.sources[rule] === "workspace",
  );
  if (own.length === 0) return "Used by every workspace";
  const using = workspaces.length - own.length;
  const lead =
    using === 0
      ? "Not used by any workspace"
      : `Used by ${using} of ${workspaces.length} workspaces`;
  if (own.length > 1) return `${lead} · ${own.length} have their own`;
  const [only] = own as [OverviewWorkspace];
  const value = ruleValue(only.values, rule, provider);
  return `${lead} · ${only.name} has its own${value ? ` (${value})` : ""}`;
}

/** The default rules, each saying which workspaces use it, and a row to "What workspaces can change". */
export function OrganizationAccountRulesSection({
  organizationName,
  state,
  accountCounts,
  modelLabel = modelId,
  onEditLocks,
}: {
  organizationName: string;
  state: ModelAccountSettingsOverviewState;
  /** How many accounts the organization has per provider, once they're read. */
  accountCounts?: Readonly<Record<string, number>> | undefined;
  /** A model's name, for the fallback order. */
  modelLabel?: (id: string) => string;
  /** Opens "What workspaces can change". */
  onEditLocks: () => void;
}) {
  const organization = state.overview?.organization;
  // Which workspaces use each rule, once every workspace is read.
  const workspaces = state.overview?.nextCursor === null ? state.overview.workspaces : null;
  const reachHint = (rule: AccountRule, provider?: string): ReactNode => {
    if (organization?.locked.includes(rule)) {
      return (
        <QuietHint>
          <LockIcon aria-hidden="true" className="size-3" />
          Used by every workspace. Workspaces can’t change it.
        </QuietHint>
      );
    }
    const reach = ruleReach(workspaces, rule, provider);
    return reach ? <QuietHint>{reach}</QuietHint> : null;
  };
  return (
    <Section title="Using subscriptions" description="How chats use the subscriptions you connect.">
      {state.error && !organization ? (
        <ErrorMessage
          title={`Couldn’t load how ${organizationName} shares its subscriptions.`}
          action={<RowButton onClick={() => void state.reload()}>Try again</RowButton>}
        >
          Nothing was changed.
        </ErrorMessage>
      ) : !organization ? (
        <RowList label="Using subscriptions" flush>
          <ListRowSkeleton count={3} />
        </RowList>
      ) : (
        <SettingRowGroup>
          <AccountRuleRows
            values={organization.values}
            saving={state.saving}
            accountCounts={accountCounts}
            blocked={() => undefined}
            hints={Object.fromEntries(ACCOUNT_RULES.map((rule) => [rule, reachHint(rule)]))}
            providerHints={Object.fromEntries(
              Object.keys(organization.values.rotation).map((provider) => [
                provider,
                reachHint("rotation", provider),
              ]),
            )}
            onChange={(key, change) => void state.update(key, change)}
            modelLabel={modelLabel}
            switchingAvailable={organization.crossProviderFailoverAvailable !== false}
            fallbackOrder={
              <FallbackOrderControl
                order={organization.values.fallbackOrder}
                modelLabel={modelLabel}
                saving={state.saving !== null}
                onSave={async (model, fallbacks) => {
                  await state.update("fallbackOrder", {
                    fallbackOrder: { ...organization.values.fallbackOrder, [model]: fallbacks },
                  });
                }}
              />
            }
          />
          <SettingNavRow
            label="What workspaces can change"
            description="Rules a workspace’s admins, and each person in their Personal workspace, can set differently."
            value={changeableRulesSummary(organization.locked)}
            onOpen={onEditLocks}
          />
        </SettingRowGroup>
      )}
    </Section>
  );
}

/* ----------------------------------------------------------------------------
   When an API key runs out: for each organization key, the key whose route
   serves the same models when the provider says the first key's account has
   no credits or quota left. Stored in the fallback order as a route entry
   (`organization-openai/*` → [`organization-azure-openai/*`]). Chats keep the
   model people chose and go back to the first key by itself once it works.
   -------------------------------------------------------------------------- */

/** An organization key's model route, such as `organization-openai`, and its name. */
export type OrganizationKeyRoute = { routeId: string; label: string };

const NO_SWITCH = "none";

/** The route a key switches to, or null; a route entry names its fallbacks as `<route>/*`. */
export function routeFallbackOf(order: Record<string, string[]>, routeId: string): string | null {
  const [first] = order[`${routeId}/*`] ?? [];
  return first && isRouteFallbackKey(first) ? first.slice(0, -2) : null;
}

/** The fallback order with one key's switch set (or removed when `fallback` is null). */
export function withRouteFallback(
  order: Record<string, string[]>,
  routeId: string,
  fallback: string | null,
): Record<string, string[]> {
  const { [`${routeId}/*`]: _previous, ...rest } = order;
  return fallback === null ? rest : { ...rest, [`${routeId}/*`]: [`${fallback}/*`] };
}

/** One row per organization key: which key chats continue on when it runs out. */
export function OrganizationKeyFallbackSection({
  state,
  routes,
}: {
  state: ModelAccountSettingsOverviewState;
  /** The organization's connected API keys. The section shows once there are two. */
  routes: readonly OrganizationKeyRoute[];
}) {
  const organization = state.overview?.organization;
  if (!organization || routes.length < 2) return null;
  const order = organization.values.fallbackOrder;
  const labels = new Map(routes.map((route) => [route.routeId, route.label]));
  const locked = organization.locked.includes("fallbackOrder");
  return (
    <Section
      title="When an API key runs out"
      description="When a provider says a key has no credits or quota left, chats continue on another key that serves the same model, and go back to the first key by themselves once it works again. Chats keep the model people chose."
    >
      <SettingRowGroup>
        {routes.map((route) => {
          const fallback = routeFallbackOf(order, route.routeId);
          const key = `routeFallback:${route.routeId}`;
          return (
            <SettingRow
              key={route.routeId}
              label={route.label}
              description={
                fallback
                  ? `Continues on ${labels.get(fallback) ?? fallback} when this key runs out.`
                  : "Chats stop when this key runs out."
              }
              hint={
                locked ? (
                  <QuietHint>
                    <LockIcon aria-hidden="true" className="size-3" />
                    Used by every workspace. Workspaces can’t change it.
                  </QuietHint>
                ) : null
              }
              control={
                <SelectMenu
                  aria-label={`When ${route.label} runs out`}
                  size="sm"
                  className="w-56 max-w-full"
                  disabled={state.saving !== null}
                  options={[
                    { value: NO_SWITCH, label: "Doesn’t switch" },
                    ...routes
                      .filter((other) => other.routeId !== route.routeId)
                      .map((other) => ({
                        value: other.routeId,
                        label: `Switch to ${other.label}`,
                      })),
                  ]}
                  value={fallback ?? NO_SWITCH}
                  onValueChange={(value) =>
                    void state.update(key, {
                      fallbackOrder: withRouteFallback(
                        order,
                        route.routeId,
                        value === NO_SWITCH ? null : value,
                      ),
                    })
                  }
                />
              }
            />
          );
        })}
      </SettingRowGroup>
    </Section>
  );
}

/**
 * Which rules workspaces can change. Turning one off keeps the
 * organization's setting in every workspace and replaces their changes.
 */
export function AccountRuleLocksPage({
  organizationName,
  state,
  onClose,
}: {
  organizationName: string;
  state: ModelAccountSettingsOverviewState;
  onClose: () => void;
}) {
  const organization = state.overview?.organization;
  const saved = organization?.locked ?? [];
  const [draft, setDraft] = useState<readonly string[] | null>(null);
  const locked = draft ?? saved;
  const changed =
    draft !== null && ACCOUNT_RULES.some((rule) => draft.includes(rule) !== saved.includes(rule));
  // Which workspaces changed each rule, when every workspace is on the first page.
  const workspaces = state.overview?.nextCursor === null ? state.overview.workspaces : null;
  const changedIn = (rule: AccountRule) =>
    workspaces?.filter((workspace) => workspace.sources[rule] === "workspace").map((w) => w.name) ??
    [];
  return (
    <ModelsFormPage
      title="What workspaces can change"
      description="Workspace admins can set these rules differently for their workspace, and each person for their Personal workspace. Anything you turn off uses the default, everywhere."
      submitLabel="Save"
      pendingLabel="Saving…"
      loading={!organization && !state.error}
      loadingFields={5}
      submitDisabled={!changed}
      error={
        state.error && !organization
          ? `Couldn’t load ${organizationName}’s rules. Reload the page.`
          : null
      }
      onClose={onClose}
      onSubmit={async () => {
        const next = [
          ...saved.filter((key) => !ACCOUNT_RULES.includes(key as AccountRule)),
          ...ACCOUNT_RULES.filter((rule) => locked.includes(rule)),
        ] as ModelAccountSettingKey[];
        return state.update("locks", { locked: next });
      }}
      onSubmitted={onClose}
    >
      <FieldStack>
        {ACCOUNT_RULES.map((rule) => {
          const names = changedIn(rule);
          const replacing = names.length > 0 && locked.includes(rule) && !saved.includes(rule);
          return (
            <CheckboxField
              key={rule}
              label={RULES[rule].label}
              description={
                replacing
                  ? `${names.join(", ")} will go back to the default.`
                  : names.length > 0
                    ? `Changed in ${names.join(", ")}.`
                    : RULES[rule].description
              }
              checked={!locked.includes(rule)}
              onCheckedChange={(open) =>
                setDraft(
                  open
                    ? locked.filter((key) => key !== rule)
                    : [...locked.filter((key) => key !== rule), rule],
                )
              }
            />
          );
        })}
      </FieldStack>
    </ModelsFormPage>
  );
}

/* ----------------------------------------------------------------------------
   Workspace: its effective rules, each changeable unless locked, with a
   one-step return to the organization's value.
   -------------------------------------------------------------------------- */

export type WorkspaceModelAccountSettingsState = {
  settings: WorkspaceModelAccountSettings | null;
  error: Error | null;
  saving: string | null;
  reload: () => Promise<void>;
  update: (key: string, request: UpdateWorkspaceModelAccountSettingsRequest) => Promise<void>;
};

export function useWorkspaceModelAccountSettings(
  workspaceId: string,
  enabled: boolean,
): WorkspaceModelAccountSettingsState {
  const client = useAppContext().client;
  const {
    data: settings,
    error,
    refresh: reload,
  } = useSharedQuery(
    client,
    ["model-settings", "account-settings", "workspace", workspaceId],
    () => client.getWorkspaceModelAccountSettings(workspaceId),
    { enabled, staleTimeMs: 300_000 },
  );
  const [saving, setSaving] = useState<string | null>(null);
  const savingRef = useRef(false);
  const contextGeneration = useRef(0);

  useEffect(() => {
    contextGeneration.current += 1;
    savingRef.current = false;
    setSaving(null);
    return () => {
      contextGeneration.current += 1;
    };
  }, [client, enabled, workspaceId]);

  const update = useCallback(
    async (key: string, request: UpdateWorkspaceModelAccountSettingsRequest) => {
      if (!enabled || !settings || savingRef.current) return;
      const context = contextGeneration.current;
      const write = sharedQueryWriter(client);
      savingRef.current = true;
      setSaving(key);
      try {
        const saved = await client.updateWorkspaceModelAccountSettings(workspaceId, {
          ...request,
          expectedVersion: settings.version,
        });
        write(["model-settings", "account-settings", "workspace", workspaceId], saved);
        await invalidateSharedQueries(client, [
          "model-settings",
          "account-settings",
          "organization",
        ]);
      } catch (caught) {
        if (context === contextGeneration.current) {
          toast.error(failureMessage(caught));
          void reload();
        }
      } finally {
        if (context === contextGeneration.current) {
          savingRef.current = false;
          setSaving(null);
        }
      }
    },
    [client, enabled, reload, settings, workspaceId],
  );

  return { settings, error, saving, reload, update };
}

/**
 * What a workspace set for itself instead of following the organization, in
 * words: "Spread Claude work: Off", "Switch models: On", "Own fallback order".
 * A locked rule is the organization's, so it is never a change.
 */
export function accountRuleChanges(
  settings: Pick<
    WorkspaceModelAccountSettings,
    "values" | "sources" | "entrySources" | "crossProviderFailoverAvailable"
  >,
): string[] {
  // Switching rules do nothing on a deployment that doesn't switch models.
  const inert = (rule: AccountRule) =>
    settings.crossProviderFailoverAvailable === false &&
    (rule === "crossProviderFailover" || rule === "fallbackOrder");
  const own = (rule: AccountRule) => settings.sources[rule] === "workspace" && !inert(rule);
  const { values } = settings;
  return [
    ...(own("rotation")
      ? rotationProviders(values.rotation)
          .filter((provider) => settings.entrySources.rotation[provider] === "workspace")
          .map(
            (provider) =>
              `Spread ${providerName(provider)} work: ${onOff(spreads(values.rotation[provider]?.mode))}`,
          )
      : []),
    ...(own("personalConnectionsAllowed")
      ? [`Personal subscriptions: ${onOff(values.personalConnectionsAllowed)}`]
      : []),
    ...(own("crossProviderFailover")
      ? [`Switch models: ${onOff(values.crossProviderFailover)}`]
      : []),
    ...(own("fallbackOrder") ? ["Own fallback order"] : []),
  ];
}

/** "Design uses the defaults." or "2 rules changed for Design. The rest use the defaults." */
function workspaceRulesSummary(changes: number, workspaceName: string): string {
  if (changes > 0) {
    return `${changes === 1 ? "1 rule" : `${changes} rules`} changed for ${workspaceName}. The rest use the defaults.`;
  }
  // The scope header already says a change here applies only to this workspace.
  // A Personal workspace is "your Personal workspace": the sentence starts it.
  const named = `${workspaceName.charAt(0).toUpperCase()}${workspaceName.slice(1)}`;
  return `${named} uses the defaults for every rule.`;
}

export function WorkspaceAccountRulesSection({
  organizationName,
  workspaceName,
  defaults,
  state,
}: {
  organizationName: string;
  workspaceName: string;
  /** The default values, when the viewer can read them; names the value a reset goes back to. */
  defaults?: ModelAccountSettingValues | undefined;
  state: WorkspaceModelAccountSettingsState;
}) {
  const catalog = useAppContext().clientConfig?.models ?? [];
  const modelLabel = (id: string) => catalog.find((model) => model.id === id)?.label ?? id;
  const settings = state.settings;
  if (!settings) {
    return state.error ? (
      <Section title="Using subscriptions">
        <ErrorMessage
          title={`Couldn’t load how ${workspaceName} shares subscriptions.`}
          action={<RowButton onClick={() => void state.reload()}>Try again</RowButton>}
        >
          Nothing was changed.
        </ErrorMessage>
      </Section>
    ) : null;
  }
  const lockedReason = `${organizationName} keeps this the same in every workspace.`;
  const readOnlyReason = `Only admins of ${workspaceName} or ${organizationName} can change this.`;
  const lockHint = (
    <QuietHint>
      <LockIcon aria-hidden="true" className="size-3" />
      {lockedReason}
    </QuietHint>
  );
  /* Every rule says where its value comes from: "Uses the default (On)", or
     "Changed for Design" with one step back to the default and its value. */
  const sourceHint = (
    source: "organization" | "workspace" | "locked",
    value: string | null,
    defaultValue: string | null,
    key: string,
    request: UpdateWorkspaceModelAccountSettingsRequest,
  ): ReactNode => {
    if (source === "locked") return lockHint;
    if (source !== "workspace") {
      return <QuietHint>{value ? `Uses the default (${value})` : "Uses the default"}</QuietHint>;
    }
    const reset = defaultValue ? `Use the default (${defaultValue})` : "Use the default";
    return (
      <span className="inline-flex flex-wrap items-center gap-x-1.5 text-xs text-fg-subtle">
        <span className="font-medium text-fg-muted">{`Changed for ${workspaceName}`}</span>
        {settings.canEdit ? (
          <>
            <span aria-hidden="true">·</span>
            <SettingRowLink
              disabled={state.saving !== null}
              onClick={() => void state.update(key, request)}
            >
              {reset}
            </SettingRowLink>
          </>
        ) : null}
      </span>
    );
  };
  return (
    <Section
      title="Using subscriptions"
      description={workspaceRulesSummary(accountRuleChanges(settings).length, workspaceName)}
    >
      <SettingRowGroup>
        <AccountRuleRows
          values={settings.values}
          saving={state.saving}
          blocked={(rule) =>
            settings.sources[rule] === "locked"
              ? lockedReason
              : settings.canEdit
                ? undefined
                : readOnlyReason
          }
          hints={Object.fromEntries(
            ACCOUNT_RULES.map((rule) => [
              rule,
              rule === "rotation"
                ? settings.sources.rotation === "locked"
                  ? lockHint
                  : null
                : sourceHint(
                    settings.sources[rule],
                    ruleValue(settings.values, rule),
                    defaults ? ruleValue(defaults, rule) : null,
                    `reset:${rule}`,
                    { [rule]: null } as UpdateWorkspaceModelAccountSettingsRequest,
                  ),
            ]),
          )}
          providerHints={Object.fromEntries(
            Object.keys(settings.values.rotation).map((provider) => [
              provider,
              sourceHint(
                settings.sources.rotation === "locked"
                  ? "locked"
                  : (settings.entrySources.rotation[provider] ?? "organization"),
                ruleValue(settings.values, "rotation", provider),
                defaults ? ruleValue(defaults, "rotation", provider) : null,
                `reset:rotation:${provider}`,
                { rotation: { [provider]: null } },
              ),
            ]),
          )}
          onChange={(key, change) => void state.update(key, change)}
          modelLabel={modelLabel}
          switchingAvailable={settings.crossProviderFailoverAvailable !== false}
          fallbackOrder={
            <FallbackOrderControl
              order={settings.values.fallbackOrder}
              modelLabel={modelLabel}
              saving={state.saving !== null}
              disabled={!settings.canEdit || settings.sources.fallbackOrder === "locked"}
              onSave={(model, fallbacks) =>
                state.update("fallbackOrder", { fallbackOrder: { [model]: fallbacks } })
              }
              onReset={(model) =>
                state.update("reset:fallbackOrder", { fallbackOrder: { [model]: null } })
              }
            />
          }
        />
      </SettingRowGroup>
    </Section>
  );
}
