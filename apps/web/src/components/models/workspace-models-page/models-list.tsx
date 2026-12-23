import { DefaultSessionModelPreferenceRow } from "@/components/default-session-model";
import {
  AllowedModelsRow,
  type ModelAccessPolicyState,
  OpengeniCreditsSwitchRow,
  useModelAccessPolicy,
} from "@/components/model-access-policy";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import { SettingNavRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import type { ModelAccountSettingValues, WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { KeyRoundIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import {
  WorkspaceAccountRulesSection,
  type WorkspaceModelAccountSettingsState,
} from "../model-account-settings";
import { compactionSummary } from "../model-compaction-page";

/** For people who can't add accounts: who can, in one calm line. */
export function WhoCanConnect({ organizationName }: { organizationName: string }) {
  return (
    <p className="m-0 pt-2 pb-3 text-sm leading-5 text-fg-muted">
      {`Only admins of this workspace or ${organizationName} can add accounts.`}
    </p>
  );
}

export function ModelsList({
  workspaceId,
  workspaceName,
  defaultRules,
  accountRules,
  personal,
  organizationName,
  revision,
  canManageSettings,
  canConnect,
  empty,
  describePayer,
  whoCanConnect,
  onEditAllowed,
  onEditCompaction,
  onConnect,
  accountsNote,
  accounts,
  providerSections,
}: {
  workspaceId: string;
  /** "Design", or "your Personal workspace". */
  workspaceName: string;
  /** The default subscription rules, when this person can read them. */
  defaultRules?: ModelAccountSettingValues | undefined;
  accountRules: WorkspaceModelAccountSettingsState;
  /** A Personal workspace: its account rules show only to its owner, who can change them. */
  personal: boolean;
  /** The organization whose defaults this workspace follows until it changes them. */
  organizationName: string;
  revision: number;
  canManageSettings: boolean;
  /** Can add an account, for everyone or for this workspace. */
  canConnect: boolean;
  /** Nothing is connected (and nothing is still loading). */
  empty: boolean;
  /** Who pays for the default model, for its row: "paid with Acme's Opengeni credits". */
  describePayer: (model: WorkspaceModelCatalogModel) => string;
  /** For people who can't add accounts: who can. */
  whoCanConnect: ReactNode;
  onEditAllowed: () => void;
  onEditCompaction: () => void;
  onConnect: () => void;
  /** The line above the list that says which Codex accounts new work uses. */
  accountsNote?: ReactNode;
  accounts: ReactNode;
  providerSections: ReactNode;
}) {
  const policy = useModelAccessPolicy(workspaceId);
  const firstRevision = useRef(revision);
  useEffect(() => {
    if (revision !== firstRevision.current) void policy.reload();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reload only when a connection changed
  }, [revision]);
  const connect = (
    <RowButton variant="default" onClick={onConnect}>
      <PlusIcon aria-hidden="true" />
      Connect provider
    </RowButton>
  );
  // Model providers first, as on the Defaults: what runs models here.
  // Then what a new chat starts with, and how subscriptions are shared.
  return (
    <SectionStack>
      <Section
        title="Model providers"
        description={`Subscriptions, API keys and credits that run models in ${workspaceName}.`}
        action={canConnect && !empty ? connect : null}
      >
        {empty ? (
          <EmptyState
            variant="page"
            icon={<KeyRoundIcon />}
            title="No model providers connected"
            description={
              canConnect
                ? "Connect a subscription or an API key to run models here."
                : "Nothing pays for models here yet."
            }
            action={canConnect ? connect : null}
            className="pt-8 pb-6"
          />
        ) : (
          <>
            {accountsNote}
            {accounts}
          </>
        )}
        {whoCanConnect}
      </Section>
      <WorkspaceDefaultsSection
        key={`defaults:${workspaceId}:${revision}`}
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        organizationName={organizationName}
        canManage={canManageSettings}
        policy={policy}
        describePayer={describePayer}
        onEditAllowed={onEditAllowed}
        onEditCompaction={onEditCompaction}
      />
      {personal && accountRules.settings?.canEdit !== true ? null : (
        <WorkspaceAccountRulesSection
          organizationName={organizationName}
          workspaceName={workspaceName}
          defaults={defaultRules}
          state={accountRules}
        />
      )}
      {providerSections}
    </SectionStack>
  );
}

/**
 * A workspace's Defaults: what new work here starts with. Each follows the
 * organization's default until the workspace changes it, and says which.
 */
function WorkspaceDefaultsSection({
  workspaceId,
  workspaceName = "this workspace",
  organizationName,
  canManage,
  policy,
  describePayer,
  onEditAllowed,
  onEditCompaction,
}: {
  workspaceId: string;
  workspaceName?: string;
  organizationName: string;
  canManage: boolean;
  /** This workspace's Allowed models and catalog, from `useModelAccessPolicy`. */
  policy: ModelAccessPolicyState;
  describePayer?: ((model: WorkspaceModelCatalogModel) => string) | undefined;
  onEditAllowed: () => void;
  onEditCompaction: () => void;
}) {
  return (
    <Section
      title="New chats"
      description={`What new chats in ${workspaceName} start with and which models people can pick.`}
    >
      <SettingRowGroup>
        <DefaultSessionModelPreferenceRow
          workspaceId={workspaceId}
          canManage={canManage}
          describePayer={describePayer}
          organizationName={organizationName}
        />
        <AllowedModelsRow
          state={policy}
          onEdit={onEditAllowed}
          organizationName={organizationName}
        />
        <OpengeniCreditsSwitchRow state={policy} canManage={canManage} />
        <SettingNavRow
          label="Context & compaction"
          description="When to summarize long conversations, by model."
          value={compactionSummary(policy.models, { organizationName })}
          onOpen={onEditCompaction}
        />
      </SettingRowGroup>
    </Section>
  );
}
