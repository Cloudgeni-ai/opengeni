import { type ModelAllowlist, workspaceSettingsAllowCreditModels } from "@opengeni/contracts";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { workspaceModelAllowlists } from "../workspace-model-allowlists";

/**
 * Per-workspace model/provider availability policy. NULL fields = unrestricted.
 * Non-null allowedProviders is a strict allowlist over resolved provider
 * identities; non-null allowedModels an additional exact model-id allowlist.
 * Consumers: the API model choke points (fail 422) and the worker's
 * post-resolution gate (a blocked provider never reaches a model call and
 * never silently remaps).
 *
 * The organization's allowlist (organization_model_defaults) is a ceiling for
 * every workspace in it. A workspace row only narrows it: a model must pass
 * both. Without a row the workspace uses the organization's list as is; with
 * neither, every model is allowed.
 */
export type WorkspaceModelPolicy = {
  allowedProviders: string[] | null;
  allowedModels: string[] | null;
  /**
   * True: a listed model also allows its catalog-declared newer versions on
   * the same route (`modelAllowlistAllows`). Omitted or false: exact ids only.
   */
  includeNewerModels?: boolean;
};

/**
 * The policy a workspace runs with: the allowlists it follows plus its own
 * credit switch (`allowCreditModels`, the workspace setting). The switch is
 * independent of where the allowlists come from, so following the
 * organization's allowlists never turns credits back on.
 */
export type EffectiveWorkspaceModelPolicy = WorkspaceModelPolicy & {
  /** False blocks every model billed in Opengeni credits, current and future. */
  allowCreditModels: boolean;
  /**
   * The model lists a model must pass, each with its own newer-version choice:
   * the organization's, then the workspace's own. Present only when one of
   * them includes newer models; `allowedModels` is then the narrowed exact
   * list, for readers that only show it.
   */
  modelAllowlists?: ModelAllowlist[];
};

function restrictsAnything(policy: WorkspaceModelPolicy | null | undefined): boolean {
  return Boolean(policy && (policy.allowedProviders !== null || policy.allowedModels !== null));
}

/** One allowlist narrowed by another; null allows everything. */
function narrowAllowlist(ceiling: string[] | null, own: string[] | null): string[] | null {
  if (ceiling === null) return own;
  if (own === null) return ceiling;
  const allowed = new Set(ceiling);
  return own.filter((id) => allowed.has(id));
}

/**
 * What a workspace may use: its own allowlists within the organization's. A
 * model passes only when both allow its provider and both allow the model.
 */
function narrowWorkspaceModelPolicy(
  organization: WorkspaceModelPolicy | null,
  workspace: WorkspaceModelPolicy | null,
): WorkspaceModelPolicy | null {
  if (!organization) return workspace;
  if (!workspace) return organization;
  return {
    allowedProviders: narrowAllowlist(organization.allowedProviders, workspace.allowedProviders),
    allowedModels: narrowAllowlist(organization.allowedModels, workspace.allowedModels),
  };
}

/**
 * The workspace's own policy row and the organization's ceiling above it.
 * `organization` is null when the organization allows every model.
 */
export async function getWorkspaceModelPolicyLayers(
  db: Database,
  workspaceId: string,
): Promise<{
  workspace: WorkspaceModelPolicy | null;
  organization: WorkspaceModelPolicy | null;
  /** The workspace's credit switch; true unless its setting is explicitly false. */
  allowCreditModels: boolean;
}> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        workspaceSettings: schema.workspaces.settings,
        workspaceAllowedProviders: schema.workspaceModelPolicies.allowedProviders,
        workspaceAllowedModels: schema.workspaceModelPolicies.allowedModels,
        workspaceIncludeNewerModels: schema.workspaceModelPolicies.includeNewerModels,
        workspacePolicyId: schema.workspaceModelPolicies.id,
        organizationAllowedProviders: schema.organizationModelDefaults.allowedProviders,
        organizationAllowedModels: schema.organizationModelDefaults.allowedModels,
        organizationIncludeNewerModels: schema.organizationModelDefaults.includeNewerModels,
      })
      .from(schema.workspaces)
      .leftJoin(
        schema.workspaceModelPolicies,
        eq(schema.workspaceModelPolicies.workspaceId, schema.workspaces.id),
      )
      .leftJoin(
        schema.organizationModelDefaults,
        eq(schema.organizationModelDefaults.accountId, schema.workspaces.accountId),
      )
      .where(eq(schema.workspaces.id, workspaceId))
      .limit(1);
    if (!row) return { workspace: null, organization: null, allowCreditModels: true };
    const organization = {
      allowedProviders: row.organizationAllowedProviders ?? null,
      allowedModels: row.organizationAllowedModels ?? null,
      // Only a saved list carries the choice (also enforced by the 1985 trigger).
      includeNewerModels:
        row.organizationAllowedModels != null && row.organizationIncludeNewerModels === true,
    };
    return {
      workspace: row.workspacePolicyId
        ? {
            allowedProviders: row.workspaceAllowedProviders ?? null,
            allowedModels: row.workspaceAllowedModels ?? null,
            includeNewerModels:
              row.workspaceAllowedModels != null && row.workspaceIncludeNewerModels === true,
          }
        : null,
      organization: restrictsAnything(organization) ? organization : null,
      allowCreditModels: workspaceSettingsAllowCreditModels(row.workspaceSettings),
    };
  });
}

/**
 * The policy this workspace runs with: its own allowlists narrowed within its
 * organization's, plus its credit switch. Null only when nothing is
 * restricted (every model allowed and credits on).
 */
export async function getWorkspaceModelPolicy(
  db: Database,
  workspaceId: string,
): Promise<EffectiveWorkspaceModelPolicy | null> {
  return effectiveWorkspaceModelPolicy(await getWorkspaceModelPolicyLayers(db, workspaceId));
}

/** The policy a workspace runs with, from its already-read layers. */
function effectiveWorkspaceModelPolicy(
  layers: Awaited<ReturnType<typeof getWorkspaceModelPolicyLayers>>,
): EffectiveWorkspaceModelPolicy | null {
  const allowlists = narrowWorkspaceModelPolicy(layers.organization, layers.workspace);
  if (!restrictsAnything(allowlists) && layers.allowCreditModels) return null;
  const modelAllowlists = workspaceModelAllowlists(layers.organization, layers.workspace);
  return {
    allowedProviders: allowlists?.allowedProviders ?? null,
    allowedModels: allowlists?.allowedModels ?? null,
    allowCreditModels: layers.allowCreditModels,
    ...(modelAllowlists ? { modelAllowlists } : {}),
  };
}

/** Remove the workspace's own policy so it uses its organization's list as is. */
export async function deleteWorkspaceModelPolicy(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .delete(schema.workspaceModelPolicies)
        .where(eq(schema.workspaceModelPolicies.workspaceId, input.workspaceId));
    },
  );
}

/**
 * Create or replace the workspace's own model policy. Passing null for a field
 * clears that restriction. It only ever narrows the organization's list, so
 * {null, null} allows exactly what the organization allows.
 */
export async function upsertWorkspaceModelPolicy(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    allowedProviders: string[] | null;
    allowedModels: string[] | null;
    /** Undefined keeps the saved choice (false for a new row). */
    includeNewerModels?: boolean | undefined;
  },
): Promise<WorkspaceModelPolicy> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.workspaceModelPolicies)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          allowedProviders: input.allowedProviders,
          allowedModels: input.allowedModels,
          includeNewerModels: input.includeNewerModels ?? null,
        })
        .onConflictDoUpdate({
          target: [schema.workspaceModelPolicies.workspaceId],
          set: {
            allowedProviders: input.allowedProviders,
            allowedModels: input.allowedModels,
            // Omitted keeps the saved choice, but only one saved with a list:
            // a list recreated over a cleared one starts exact.
            includeNewerModels:
              input.allowedModels === null
                ? false
                : input.includeNewerModels === undefined
                  ? sql`case when ${schema.workspaceModelPolicies.allowedModels} is null then false else ${schema.workspaceModelPolicies.includeNewerModels} end`
                  : input.includeNewerModels,
            updatedAt: new Date(),
          },
        })
        .returning({
          allowedProviders: schema.workspaceModelPolicies.allowedProviders,
          allowedModels: schema.workspaceModelPolicies.allowedModels,
          includeNewerModels: schema.workspaceModelPolicies.includeNewerModels,
        });
      return {
        ...row!,
        includeNewerModels: row!.allowedModels != null && row!.includeNewerModels === true,
      };
    },
  );
}
