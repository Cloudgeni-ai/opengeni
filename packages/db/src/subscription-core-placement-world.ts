import { sql, type SQL } from "drizzle-orm";
import {
  evaluateWorkspaceModelPolicy,
  SubscriptionPersonalAuthorityV2,
  type ModelAllowlist,
  type WorkspaceModelPolicyContract,
} from "@opengeni/contracts";
import {
  declaredCacheLifetimeMs,
  subscriptionCoreModelPolicyProviderIds,
  type ModelDescriptor,
  type PlacementInput,
  type ReselectionPoint,
} from "@opengeni/subscriptions";
import {
  askTogether,
  isTransactionHandle,
  rawRows,
  throwUnanswered,
  withRlsContext,
  withSessionRlsActorContext,
  type Answer,
  type Answers,
  type Database,
  type Questions,
} from "./database";
import type { RlsTransactionConfig } from "./plan-affinity";
import {
  resolvePolicyPredecessors,
  workspaceModelAllowlists,
  type PolicyPredecessorsByModel,
} from "./workspace-model-allowlists";
import {
  assertSubscriptionTurnLeaseCurrent,
  listSubscriptionConnectionsForPlacement,
  readSubscriptionEffectiveSettings,
  readSubscriptionSessionBinding,
} from "./subscription-core-repository";
import {
  subscriptionCoreConnectionKind,
  subscriptionCoreProviderId,
  type SubscriptionCoreProvider,
} from "./subscription-core/provider";

const CORE_SUBSCRIPTION_SUBJECT = "service:subscription-core";

export type SubscriptionCorePlacementWorldRequest = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  sessionOwnerSubjectId: string | null;
  sessionOwnerMembershipId: string | null;
  initiatingHumanSubjectId: string | null;
  /** Parsed immutable v2 value read from this exact accepted turn, never recomputed. */
  acceptedAuthorityV2: SubscriptionPersonalAuthorityV2;
  preferredModelId: string;
  reasoningLevel: string;
  models: readonly ModelDescriptor[];
  reselectionPoints: readonly ReselectionPoint[];
  now: Date;
  /**
   * Read the session binding under its row lock (`FOR UPDATE`), held until
   * the transaction ends: placement decides from, and commits to, the
   * binding no pin or other placement can change meanwhile (SUB-STICK-02).
   * Taken before any per-connection lock (lease, request), the order a pin
   * also uses: binding row, then the connection.
   */
  lockBinding?: boolean;
};

export type SubscriptionCorePlacementWorldResult<T> =
  | { status: "not_visible" }
  | { status: "completed"; value: T };

export type SubscriptionCoreAcceptedTurnIdentity = Pick<
  SubscriptionCorePlacementWorldRequest,
  | "accountId"
  | "workspaceId"
  | "sessionId"
  | "turnId"
  | "sessionOwnerSubjectId"
  | "sessionOwnerMembershipId"
  | "initiatingHumanSubjectId"
>;

export type SubscriptionCoreAcceptedTurnAccessResult<T> =
  | { status: "not_visible" }
  | { status: "completed"; value: T };

export type SubscriptionCoreRefreshResult<T> =
  | { status: "not_visible" }
  | { status: "lease_lost" }
  | { status: "refused" }
  | { status: "completed"; value: T };

/** The credential a refresh callback rotates, read under the refresh lock. */
export type SubscriptionCoreRefreshCredential = {
  refreshGeneration: number;
  credentialEncrypted: string;
  expiresAt: Date | null;
};

type SessionPlacementRow = {
  owner_subject_id: string | null;
  owner_membership_id: string | null;
  initiating_human_subject_id: string | null;
  visibility: string;
  compaction_locked: boolean;
  workspace_kind: string;
  allowed_providers: string[] | null;
  allowed_models: string[] | null;
  workspace_allowed_models: string[] | null;
  workspace_include_newer_models: boolean | null;
  organization_allowed_models: string[] | null;
  organization_include_newer_models: boolean | null;
};

/**
 * Load one provider's placement world and run the caller's placement/lease
 * operation in the same tenant- and session-scoped transaction. Database
 * authorization functions establish access from the exact accepted turn;
 * callers cannot use this as a general account or session reader.
 */
export async function withSubscriptionCoreProviderPlacementWorld<T>(
  db: Database,
  provider: SubscriptionCoreProvider,
  request: SubscriptionCorePlacementWorldRequest,
  operation: (tx: Database, input: PlacementInput) => Promise<T>,
): Promise<SubscriptionCorePlacementWorldResult<T>> {
  const providerId = subscriptionCoreProviderId(provider);
  // A declaration that is not a positive lifetime fails placement closed
  // instead of reading as always cold or always warm (SUB-STICK-04).
  declaredCacheLifetimeMs(provider.adapter.cacheFacts);
  const acceptedAuthority = SubscriptionPersonalAuthorityV2.parse(request.acceptedAuthorityV2);
  // Before this transaction; inside a caller's, through it (never a second connection).
  const predecessors = await resolvePolicyPredecessors(
    request.models.map((model) => model.id),
    isTransactionHandle(db) ? db : undefined,
  );
  return await withSubscriptionCoreAcceptedTurn(db, request, async (tx) => {
    const [session] = await rawRows<SessionPlacementRow>(
      tx,
      sql`select session.owner_subject_id,
                session.owner_organization_membership_id::text as owner_membership_id,
                turn.initiating_human_subject_id,
                session.visibility,
                ${provider.sessionCompactionLock ?? sql`false`} as compaction_locked,
                get_workspace_kind(workspace.account_id, workspace.id) as workspace_kind,
                -- The workspace's own lists narrowed within its organization's.
                case when policy.allowed_providers is null then organization_defaults.allowed_providers
                  when organization_defaults.allowed_providers is null then policy.allowed_providers
                  else array(select allowed from unnest(policy.allowed_providers) allowed
                    where allowed = any(organization_defaults.allowed_providers)) end
                  as allowed_providers,
                case when policy.allowed_models is null then organization_defaults.allowed_models
                  when organization_defaults.allowed_models is null then policy.allowed_models
                  else array(select allowed from unnest(policy.allowed_models) allowed
                    where allowed = any(organization_defaults.allowed_models)) end
                  as allowed_models,
                -- Each layer as saved, for a list that includes newer models.
                policy.allowed_models as workspace_allowed_models,
                (policy.allowed_models is not null and policy.include_newer_models is true)
                  as workspace_include_newer_models,
                organization_defaults.allowed_models as organization_allowed_models,
                (organization_defaults.allowed_models is not null
                  and organization_defaults.include_newer_models is true)
                  as organization_include_newer_models
              from sessions session
              join session_turns turn on turn.account_id = session.account_id
                and turn.workspace_id = session.workspace_id and turn.session_id = session.id
              join workspaces workspace on workspace.account_id = session.account_id
                and workspace.id = session.workspace_id
              left join workspace_model_policies policy on policy.workspace_id = workspace.id
              left join organization_model_defaults organization_defaults
                on organization_defaults.account_id = workspace.account_id
              where session.account_id = ${request.accountId}::uuid
                and session.workspace_id = ${request.workspaceId}::uuid
                and session.id = ${request.sessionId}::uuid
                and turn.id = ${request.turnId}::uuid
              limit 1`,
    );
    if (!session) {
      throw new Error("Accepted subscription session disappeared during placement");
    }
    const personalAuthority =
      acceptedAuthority.personal.find((authority) => authority.provider === providerId) ?? null;
    let personalAuthorityAuthorized = false;
    if (
      personalAuthority &&
      session.owner_subject_id &&
      (session.owner_membership_id === personalAuthority.ownerMembershipId ||
        personalAuthority.sharedSessionChoice?.sessionId === request.sessionId) &&
      request.initiatingHumanSubjectId
    ) {
      const [authorization] = await rawRows<{ authorized: boolean }>(
        tx,
        sql`select opengeni_private.authorize_subscription_personal_placement_access(
                ${request.accountId}::uuid, ${request.workspaceId}::uuid,
                ${request.sessionId}::uuid, ${request.turnId}::uuid, ${providerId},
                ${personalAuthority.ownerMembershipId}::uuid,
                ${personalAuthority.authorityGeneration}::bigint,
                ${session.owner_subject_id}, ${request.initiatingHumanSubjectId}
              ) as authorized`,
      );
      personalAuthorityAuthorized = authorization?.authorized === true;
    }

    const [effectiveSettings, binding, workspacePolicy, connectionRows] = await Promise.all([
      readSubscriptionEffectiveSettings(tx, request.accountId, request.workspaceId),
      readSubscriptionSessionBinding(tx, {
        workspaceId: request.workspaceId,
        sessionId: request.sessionId,
        provider: providerId,
        forUpdate: request.lockBinding === true,
      }),
      {
        allowedProviders: session.allowed_providers,
        allowedModels: session.allowed_models,
        ...sessionModelAllowlists(session),
      },
      listSubscriptionConnectionsForPlacement(tx, {
        accountId: request.accountId,
        workspaceId: request.workspaceId,
        provider: providerId,
        kind: subscriptionCoreConnectionKind(provider),
        now: request.now,
        health: "stored",
      }),
    ]);

    let people: PlacementInput["people"] = [];
    if (session.owner_membership_id) {
      // The exact accepted-turn gate above established that a non-null owner
      // membership is active. Runtime roles intentionally cannot read the
      // organization_memberships table directly.
      people = [{ membershipId: session.owner_membership_id, active: true }];
    }

    if (
      personalAuthorityAuthorized &&
      personalAuthority &&
      personalAuthority.ownerMembershipId !== session.owner_membership_id
    ) {
      // The personal-access SQL gate proved this accepting human's live
      // membership. Do not replace the independently verified chat owner.
      people = [...people, { membershipId: personalAuthority.ownerMembershipId, active: true }];
    }
    const workspaceKind = session.workspace_kind === "personal" ? "personal" : "shared";
    const workspaceAllowedModelIds =
      workspacePolicy.allowedProviders === null && workspacePolicy.allowedModels === null
        ? null
        : modelIdsAllowedByWorkspacePolicy(
            workspacePolicy,
            request.models,
            // Workspace model policy uses the resolved provider identity;
            // the subscription core's provider key is intentionally neutral,
            // and a provider may name a model under more than one identity,
            // every one of which must be allowed.
            (model) =>
              model.provider === providerId
                ? subscriptionCoreModelPolicyProviderIds(provider.adapter, model.id)
                : [model.provider],
            predecessors,
          );
    const input: PlacementInput = {
      now: request.now.getTime(),
      workspace: {
        id: request.workspaceId,
        kind: workspaceKind,
        ownerMembershipId: workspaceKind === "personal" ? session.owner_membership_id : null,
        allowedModelIds: workspaceAllowedModelIds,
      },
      session: {
        id: request.sessionId,
        workspaceId: request.workspaceId,
        visibility: session.visibility === "user_private" ? "private" : "shared",
        ownerMembershipId: session.owner_membership_id,
        preferredModelId: request.preferredModelId,
        reasoningLevel: request.reasoningLevel,
        binding: binding?.connectionId
          ? {
              connectionId: binding.connectionId,
              provider: binding.provider,
              modelId: binding.modelId,
              choice: binding.choice,
              lastModelCallAt: binding.lastModelCallAt?.getTime() ?? 0,
            }
          : null,
        onlyThisModel: binding?.onlyThisModel ?? false,
        reselectionPoints: request.reselectionPoints,
        personalAuthority:
          personalAuthorityAuthorized && personalAuthority
            ? [
                {
                  provider: personalAuthority.provider,
                  ownerMembershipId: personalAuthority.ownerMembershipId,
                  ...(personalAuthority.sharedSessionChoice
                    ? { sharedSessionChoice: personalAuthority.sharedSessionChoice }
                    : {}),
                },
              ]
            : [],
        compactionProviderLock: session.compaction_locked ? providerId : null,
      },
      settings: effectiveSettings.values,
      people,
      // Keep the complete catalog so a disallowed preferred model does not
      // erase provider metadata needed to evaluate same-provider fallback.
      models: request.models,
      // Credit consent counts only for a provider whose adapter declares
      // extra credits; any other provider's stored flag is ignored.
      connections: provider.adapter.capabilities.extraCredits
        ? connectionRows
        : connectionRows.map((row) => ({ ...row, extraCreditsEnabled: false })),
      cacheFacts: { [providerId]: provider.adapter.cacheFacts },
    };
    return await operation(tx, input);
  });
}

/**
 * Reusable exact-turn gate for provider-neutral placement and secret-bearing
 * operations. Call it inside the caller's already tenant/session-scoped RLS
 * transaction; a successful result proves both the DB capability and the
 * request's session-owner tuple match the immutable accepted turn.
 */
export async function assertSubscriptionCoreAcceptedTurn(
  tx: Database,
  request: SubscriptionCoreAcceptedTurnIdentity,
): Promise<boolean> {
  const [authorization] = await rawRows<{ authorized: boolean }>(
    tx,
    sql`select ${acceptedTurnAccess(request)} as authorized`,
  );
  if (authorization?.authorized !== true) return false;
  const [session] = await rawRows<AcceptedTurnAuthority>(tx, readAcceptedTurnAuthority(request));
  return acceptedTurnAuthorityMatches(request, session);
}

/**
 * The same check for `askThenWrite`, whose questions all leave before the first
 * is answered. `access` records its yes in a setting of the transaction, and
 * every question after it, here and in the caller, carries `granted`. PostgreSQL
 * decides that condition before it touches a table, so a turn without access
 * reads and locks nothing. `judge` answers as `assertSubscriptionCoreAcceptedTurn`.
 */
export function askSubscriptionCoreAcceptedTurn(request: SubscriptionCoreAcceptedTurnIdentity): {
  granted: SQL;
  ask: Record<"access" | "authority", SQL>;
  judge: (answers: Readonly<Record<"access" | "authority", Answer>>) => boolean;
} {
  const granted = sql`current_setting('opengeni.accepted_subscription_turn', true) = ${request.turnId}`;
  return {
    granted,
    ask: {
      access: sql`select set_config('opengeni.accepted_subscription_turn',
        case when ${acceptedTurnAccess(request)} then ${request.turnId}::text else '' end,
        true) <> '' as authorized`,
      authority: readAcceptedTurnAuthority(request, granted),
    },
    judge: ({ access, authority }) =>
      access<{ authorized: boolean }>()[0]?.authorized === true &&
      acceptedTurnAuthorityMatches(request, authority<AcceptedTurnAuthority>()[0]),
  };
}

function acceptedTurnAccess(request: SubscriptionCoreAcceptedTurnIdentity): SQL {
  // An ownerless session is shared-only whoever started the turn: a person's
  // turn there (for example a scheduled run that opens a new session) gets
  // the same shared-scope access as a service turn and no personal access.
  if (!request.sessionOwnerSubjectId) {
    return sql`opengeni_private.authorize_subscription_ownerless_session_access(
      ${request.accountId}::uuid, ${request.workspaceId}::uuid,
      ${request.sessionId}::uuid, ${request.turnId}::uuid)`;
  }
  return request.initiatingHumanSubjectId
    ? sql`opengeni_private.authorize_subscription_session_access(
        ${request.accountId}::uuid, ${request.workspaceId}::uuid,
        ${request.sessionId}::uuid, ${request.turnId}::uuid,
        ${request.sessionOwnerSubjectId}, ${request.initiatingHumanSubjectId})`
    : sql`opengeni_private.authorize_subscription_service_session_access(
        ${request.accountId}::uuid, ${request.workspaceId}::uuid,
        ${request.sessionId}::uuid, ${request.turnId}::uuid,
        ${request.sessionOwnerSubjectId})`;
}

type AcceptedTurnAuthority = {
  owner_subject_id: string | null;
  owner_membership_id: string | null;
  initiating_human_subject_id: string | null;
  visibility: string;
};

function readAcceptedTurnAuthority(
  request: SubscriptionCoreAcceptedTurnIdentity,
  onlyIf?: SQL,
): SQL {
  return sql`select session.owner_subject_id,
      session.owner_organization_membership_id::text as owner_membership_id,
      turn.initiating_human_subject_id, session.visibility
    from sessions session
    join session_turns turn on turn.account_id = session.account_id
      and turn.workspace_id = session.workspace_id and turn.session_id = session.id
    where session.account_id = ${request.accountId}::uuid
      and session.workspace_id = ${request.workspaceId}::uuid
      and session.id = ${request.sessionId}::uuid
      and turn.id = ${request.turnId}::uuid
      ${onlyIf ? sql`and ${onlyIf}` : sql``}
    limit 1`;
}

function acceptedTurnAuthorityMatches(
  request: SubscriptionCoreAcceptedTurnIdentity,
  session: AcceptedTurnAuthority | undefined,
): boolean {
  if (!session) return false;
  if (
    session.owner_subject_id !== request.sessionOwnerSubjectId ||
    session.owner_membership_id !== request.sessionOwnerMembershipId ||
    session.initiating_human_subject_id !== request.initiatingHumanSubjectId
  ) {
    throw new Error("Accepted subscription turn authority does not match its session");
  }
  if (session.owner_subject_id === null && session.visibility === "user_private") {
    throw new Error("An ownerless subscription session cannot be private");
  }
  return true;
}

/**
 * Establish the core service actor and exact tenant/session RLS transaction,
 * then run an operation only for the immutable accepted turn. Secret-bearing
 * consumers should use this wrapper rather than opening workspace-only RLS.
 */
export async function withSubscriptionCoreAcceptedTurn<T, Name extends string = never>(
  db: Database,
  request: SubscriptionCoreAcceptedTurnIdentity,
  operation: (tx: Database, answers: Answers<Name>) => Promise<T>,
  transactionConfig?: Omit<RlsTransactionConfig, "sendFirst">,
  /**
   * What the operation reads first. It leaves together with the access check,
   * so each question carries `granted` (see askSubscriptionCoreAcceptedTurn).
   */
  ask?: (granted: SQL) => Questions<Name>,
): Promise<SubscriptionCoreAcceptedTurnAccessResult<T>> {
  const turn = askSubscriptionCoreAcceptedTurn(request);
  const questions = { ...turn.ask, ...(ask?.(turn.granted) as Questions<Name>) };
  let asked: ReturnType<typeof askTogether<Name | keyof typeof turn.ask>> | undefined;
  const actorInitiatingHuman = request.sessionOwnerSubjectId
    ? (request.initiatingHumanSubjectId ?? request.sessionOwnerSubjectId)
    : null;
  return await withSessionRlsActorContext(
    {
      subjectId: CORE_SUBSCRIPTION_SUBJECT,
      initiatingHumanSubjectId: actorInitiatingHuman,
    },
    async () =>
      await withRlsContext(
        db,
        { accountId: request.accountId, workspaceId: request.workspaceId },
        async (tx) => {
          const answers = await (asked ?? askTogether(tx, questions));
          if (!turn.judge(answers)) return { status: "not_visible" } as const;
          throwUnanswered(answers);
          return { status: "completed", value: await operation(tx, answers) } as const;
        },
        {
          ...transactionConfig,
          sendFirst: (opening) => {
            asked = askTogether(opening, questions);
          },
        },
      ),
  );
}

/**
 * Serialize one connection's credential refresh under the canonical
 * per-connection lock, while requiring both exact accepted-turn access and
 * its live lease generation in the same RLS transaction.
 *
 * Authorization happens once, before the callback's provider call, through
 * begin_subscription_core_refresh. The callback receives the credential to
 * rotate and must call persistSubscriptionCoreRefresh as soon as the
 * provider returns, before any other fallible work: a rolled-back
 * transaction discards the rotated credential. Persistence no longer depends
 * on the lease or visibility surviving the provider call.
 */
export async function withSubscriptionCoreRefreshLock<T>(
  db: Database,
  provider: SubscriptionCoreProvider,
  request: SubscriptionCoreAcceptedTurnIdentity & {
    connectionId: string;
    holderId: string;
    generation: number;
  },
  operation: (tx: Database, credential: SubscriptionCoreRefreshCredential) => Promise<T>,
): Promise<SubscriptionCoreRefreshResult<T>> {
  const providerId = subscriptionCoreProviderId(provider);
  const access = await withSubscriptionCoreAcceptedTurn(db, request, async (tx) => {
    const leaseIsCurrent = await assertSubscriptionTurnLeaseCurrent(tx, {
      accountId: request.accountId,
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      provider: providerId,
      connectionId: request.connectionId,
      holderId: request.holderId,
      generation: request.generation,
    });
    if (!leaseIsCurrent) return { status: "lease_lost" } as const;
    await tx.execute(sql`set local lock_timeout = '30s'`);
    await tx.execute(
      sql`select pg_advisory_xact_lock(
        hashtextextended(${`subscription-refresh:${request.connectionId}`}, 0)
      )`,
    );
    const leaseStillCurrent = await assertSubscriptionTurnLeaseCurrent(tx, {
      accountId: request.accountId,
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      provider: providerId,
      connectionId: request.connectionId,
      holderId: request.holderId,
      generation: request.generation,
    });
    if (!leaseStillCurrent) return { status: "lease_lost" } as const;
    const [credential] = await rawRows<{
      refresh_generation: number | string;
      credential_encrypted: string;
      expires_at: Date | string | null;
    }>(
      tx,
      sql`select refresh_generation, credential_encrypted, expires_at
        from opengeni_private.begin_subscription_core_refresh(${providerId},
          ${request.accountId}::uuid, ${request.workspaceId}::uuid,
          ${request.sessionId}::uuid, ${request.turnId}::uuid,
          ${request.sessionOwnerSubjectId}, ${request.initiatingHumanSubjectId},
          ${request.connectionId}::uuid, ${request.holderId}, ${request.generation}::bigint
        )`,
    );
    if (!credential) return { status: "refused" } as const;
    return {
      status: "locked",
      value: await operation(tx, {
        refreshGeneration: Number(credential.refresh_generation),
        credentialEncrypted: credential.credential_encrypted,
        expiresAt: credential.expires_at === null ? null : new Date(credential.expires_at),
      }),
    } as const;
  });
  if (access.status === "not_visible") return access;
  if (access.value.status === "lease_lost") return access.value;
  if (access.value.status === "refused") return access.value;
  return { status: "completed", value: access.value.value };
}

type SessionModelAllowlistRow = Pick<
  SessionPlacementRow,
  | "workspace_allowed_models"
  | "workspace_include_newer_models"
  | "organization_allowed_models"
  | "organization_include_newer_models"
>;

/**
 * The model lists of the session's workspace policy layers, when one of them
 * includes newer models (`workspaceModelAllowlists`). Rows read by an older
 * query carry no layer columns and keep the narrowed exact list.
 */
export function sessionModelAllowlists(row: Partial<SessionModelAllowlistRow>): {
  modelAllowlists?: ModelAllowlist[];
} {
  if (row.workspace_include_newer_models !== true && row.organization_include_newer_models !== true)
    return {};
  const modelAllowlists = workspaceModelAllowlists(
    {
      allowedModels: row.organization_allowed_models ?? null,
      includeNewerModels: row.organization_include_newer_models === true,
    },
    {
      allowedModels: row.workspace_allowed_models ?? null,
      includeNewerModels: row.workspace_include_newer_models === true,
    },
  );
  return modelAllowlists ? { modelAllowlists } : {};
}

/**
 * The candidate models the workspace policy allows under every policy
 * provider identity each carries. Subscription models never spend Opengeni
 * credits. A model that a list including newer models doesn't name is allowed
 * through its catalog predecessors, resolved before the transaction opened
 * (`resolvePolicyPredecessors`); without them the lists match exact ids.
 */
export function modelIdsAllowedByWorkspacePolicy(
  workspacePolicy: WorkspaceModelPolicyContract,
  models: readonly { id: string; provider: string }[],
  policyProviderIds: (model: { id: string; provider: string }) => readonly string[],
  predecessors: PolicyPredecessorsByModel = new Map(),
): string[] {
  return models
    .filter((model) =>
      policyProviderIds(model).every(
        (providerId) =>
          evaluateWorkspaceModelPolicy(workspacePolicy, {
            providerId,
            modelId: model.id,
            chargesCredits: false,
            predecessorModelIds: predecessors.get(model.id) ?? [],
          }).allowed,
      ),
    )
    .map((model) => model.id);
}
