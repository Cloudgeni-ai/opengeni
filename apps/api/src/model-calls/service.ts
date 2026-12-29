import {
  buildModelResolver,
  CODEX_CLIENT_VERSION,
  CodexReloginRequired,
  codexRequestStorage,
  type CodexFetch,
  type CodexRequestContext,
  type CodexUsagePayload,
} from "@opengeni/codex";
import {
  codexUpstreamModelSlugs,
  creditBillingActive,
  policyPredecessorIdsForModel,
  organizationDirectModelIdPrefix,
  organizationDirectModelProviderOf,
  resolveModelProvider,
  withOrganizationDirectEmbeddingProvider,
  type ConfiguredModel,
  type Settings,
} from "@opengeni/config";
import {
  API_CREDITS_REQUIRED_CODE,
  BYOK_PAID_CREDIT_REQUIRED_CODE,
  SUBSCRIPTION_PLAN_REQUIRED_CODE,
  evaluateWorkspaceModelPolicy,
  modelCallProcessingResidency,
  type ModelCallProcessingResidencyV1,
  type EntitlementsPort,
} from "@opengeni/contracts";
import {
  admissibleWorkspaceModel,
  admitModelCall,
  clampReasoningEffortForConfiguredModel,
  isWorkspaceModelAdmissible,
  ModelCallError,
  ownModelFunding,
  connectedSubscriptionsRefusedForOrigin,
  resolveCallerWorkspaceModelSelections,
  resolveDefaultSessionModelForSelections,
  resolveCatalogSettings,
  resolveWorkspaceCatalogSettings,
  recordSessionUsageLimitEvent,
  recordUnreportedModelCall,
  requireSessionUsageLimitAllows,
  type SessionUsageLimitMetricsSink,
  sessionUsageLimitRefusalFromError,
  settingsWithInferenceResidency,
  settingsWithModelProviderCredentials,
  settleModelUsage,
  type HeldSessionUsageReceipt,
  type ModelCallCaller,
  type ModelCallInput,
  type ModelCallModel,
  type ModelCallOutput,
  type ModelCallService,
  type ModelUsageSettlementInput,
  type WorkspaceModelSelection,
} from "@opengeni/core";
import {
  acquireSubscriptionCoreCodexOperationLease,
  buildSubscriptionCoreCodexConnectionTokenResolver,
  ClaudeSubscriptionReconnectRequired,
  connectionModelAllowed,
  fetchSubscriptionCoreCodexUsage,
  getOrganizationModelProviderCustomModelForExecution,
  getWorkspace,
  getWorkspaceModelPolicy,
  listSubscriptionCoreCodexOperationCandidates,
  loadOrganizationModelProviderCredential,
  releaseSubscriptionCoreCodexOperationLease,
  renewSubscriptionCoreCodexOperationLease,
  reserveSubscriptionCoreCodexOperationRequest,
  settleSubscriptionCoreCodexOperationRequest,
  withCreditDebitAttribution,
  fenceSessionUsageReceipt,
  releaseSessionUsageReceipt,
  settleSessionUsageReceipt,
  type Database,
  type SubscriptionCoreCodexOperationLeaseRef,
  type SubscriptionCoreCodexOperationScope,
} from "@opengeni/db";
import {
  EmbeddingsProviderError,
  findInferenceRegionRestrictedError,
  MultiProviderModelProvider,
  inferenceResidencyRequirement,
  withInferenceResidency,
  normalizeModelCallUsage,
  runEmbeddingsCall,
  runSingleModelCall,
  AnthropicSchemaEnforcementError,
  SingleModelCallFailedAnswerError,
  SingleModelCallProviderError,
  SingleModelCallUnsupportedError,
  type SingleModelCallResult,
} from "@opengeni/runtime/model-call";
import { withBedrockCaller } from "@opengeni/runtime/bedrock";
import { XaiSubscriptionReloginRequired } from "@opengeni/xai-subscription";
import { PendingUsageSettlements } from "./pending-usage-settlements";
import {
  recordMissingFinishReason,
  type ModelCallAnswerMetricsSink,
} from "./missing-finish-reason-metric";
import {
  bedrockCallerForGrant,
  billingOriginForAccessGrant,
  creditDebitAttributionForGrant,
  withAccessGrantSessionRlsContext,
} from "../access-grant-rls";

export type ModelCallServiceDeps = {
  db: Database;
  settings: Settings;
  /** Catalog source settings; defaults to `settings`. */
  catalogSourceSettings?: Settings;
  entitlements?: EntitlementsPort | null;
  codexFetch?: CodexFetch;
  log?: (message: string, attributes: Record<string, string | number | boolean>) => void;
  /** Content-free task usage-limit counters (closed-set labels). */
  usageLimitMetrics?: SessionUsageLimitMetricsSink | null;
  /** Content-free counter of answers without a finish reason (closed-set labels). */
  answerMetrics?: ModelCallAnswerMetricsSink | null;
  /** Retained task usage receipts awaiting DB-only recovery (tests inject one). */
  pendingUsageSettlements?: PendingUsageSettlements;
  /** The embeddings provider transport (tests inject one). */
  embeddingsFetch?: typeof fetch;
};

const PROVIDER_MESSAGE_MAX_LENGTH = 512;

export function createModelCallService(deps: ModelCallServiceDeps): ModelCallService {
  const catalogSource = deps.catalogSourceSettings ?? deps.settings;
  const pendingSettlements = deps.pendingUsageSettlements ?? new PendingUsageSettlements();

  async function selections(caller: ModelCallCaller): Promise<{
    catalogSettings: Settings;
    selections: WorkspaceModelSelection[];
  }> {
    return await withAccessGrantSessionRlsContext(deps, caller.grant, async () => {
      const catalogSettings = (
        await resolveWorkspaceCatalogSettings(deps.db, catalogSource, {
          accountId: caller.accountId,
          workspaceId: caller.workspaceId,
        })
      ).settings;
      return {
        catalogSettings,
        selections: await resolveCallerWorkspaceModelSelections(deps.db, catalogSettings, {
          accountId: caller.accountId,
          workspaceId: caller.workspaceId,
          subjectId: caller.subjectId,
        }),
      };
    });
  }

  async function resolveModel(
    caller: ModelCallCaller,
    requested: string | null,
  ): Promise<{ selection: WorkspaceModelSelection; catalogSettings: Settings }> {
    const resolved = await selections(caller);
    let modelId = requested;
    if (!modelId) {
      const workspace = await getWorkspace(deps.db, caller.workspaceId);
      modelId = (
        await resolveDefaultSessionModelForSelections(deps.db, {
          settings: resolved.catalogSettings,
          billingOrigin: await billingOriginForAccessGrant(deps, caller.grant),
          accountId: caller.accountId,
          workspaceSettings: workspace?.settings ?? {},
          selections: resolved.selections,
        })
      ).model;
    }
    const selection = admissibleWorkspaceModel(resolved.selections, modelId);
    if (!selection || !servedBySingleModelCalls(selection)) {
      throw new ModelCallError({
        status: 404,
        type: "not_found_error",
        code: "model_not_found",
        param: "model",
        message: `The model '${modelId}' does not exist or is not available in this workspace.`,
      });
    }
    return { selection, catalogSettings: resolved.catalogSettings };
  }

  /** The public error of a failed provider request, logged when it is not the caller's. */
  function failedCall(
    error: unknown,
    mapError: (error: unknown) => unknown,
    input: { requestId: string },
    model: ConfiguredModel,
  ): unknown {
    const mapped = mapError(error);
    if (mapped instanceof ModelCallError && mapped.status >= 500) {
      // Names and statuses only: provider messages can echo prompt content.
      deps.log?.("Model call failed", {
        requestId: input.requestId,
        model: model.id,
        code: mapped.code ?? "unknown",
        errorName: error instanceof Error ? error.name : typeof error,
        providerStatus: providerStatus(error) ?? 0,
      });
    }
    return mapped;
  }

  /**
   * One metered provider request, the same for every endpoint: admission
   * against the caller's funding, a live agent attempt's task usage limit
   * custody, then settlement of the usage the provider reported. `prepare`
   * builds the execution settings once admission allows the call; `dispatch`
   * sends the request. Settlement failure never discards a completed answer.
   */
  async function metered<T>(
    input: ModelCallCaller & { requestId: string },
    model: ConfiguredModel,
    hooks: {
      prepare: () => Promise<Settings>;
      dispatch: (settings: Settings) => Promise<{
        value: T;
        residency: ModelCallProcessingResidencyV1 | undefined;
        usage: {
          normalizedUsage: ReturnType<typeof normalizeModelCallUsage>;
          gatewayBilling?: NonNullable<SingleModelCallResult["usage"]>["gatewayBilling"];
        } | null;
      }>;
      mapError: (error: unknown) => unknown;
      kind: "chat" | "embedding";
      tenantLabel: string | undefined;
    },
  ): Promise<{ value: T; creditsChargedMicros: number | null }> {
    const chargesOpenGeniCredits = model.billing.metering === "opengeni_credits";
    const countsTowardTokenCap = model.billing.upstreamPayer === "deployment";
    // The person's own API key pays the platform fee; their own
    // subscription pays none but needs a paid plan.
    const ownFunding = chargesOpenGeniCredits ? null : ownModelFunding(model);
    const byok = ownFunding === "api_key";
    const ownSubscription = ownFunding === "subscription";
    // a call made by a live agent attempt (its grant was verified
    // by the attempt boundary) counts against that task's usage limit and is
    // refused once the limit is reached. Other callers have no task.
    const usageLimitSessionId = attemptSessionId(input.grant);
    const sourceId = `model_call:${input.requestId}`;
    // Who pays: API work spends credits only, never plan credit. Decided
    // before custody opens, so a failed read leaves no marker behind.
    const billingOrigin = await billingOriginForAccessGrant(deps, input.grant);
    if (usageLimitSessionId) {
      if (pendingSettlements.full) {
        // Never drop a retained receipt to make room for another call.
        recordSessionUsageLimitEvent(deps.usageLimitMetrics, "single_call", "unavailable");
        throw sessionUsageUnavailable();
      }
      try {
        await pendingSettlements.flush(usageLimitSessionId);
      } catch {
        recordSessionUsageLimitEvent(deps.usageLimitMetrics, "single_call", "unavailable");
        throw sessionUsageUnavailable();
      }
      // Admission opens this call's durable custody marker in the same
      // statement, so its usage is owed by the task on every replica until
      // settlement fills it (or maintenance discloses it as unpriced).
      await requireSingleCallSessionUsageLimit(deps, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: usageLimitSessionId,
        runtime: true,
        openSourceId: sourceId,
      });
    }
    const releaseMarker = async (): Promise<void> => {
      if (!usageLimitSessionId) return;
      await releaseSessionUsageReceipt(deps.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: usageLimitSessionId,
        sourceId,
      }).catch(() => {
        // An unreleased marker only blocks after the overdue window and is
        // then disclosed as unpriced by maintenance; never fails the call.
      });
    };
    // Everything between opening the marker and dispatching the request can
    // refuse the call. No request was sent on those exits, so the marker is
    // released; once dispatch starts, custody stays until settlement.
    const prepareDispatch = async () => {
      const admission = await admitModelCall(deps, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        model: model.id,
        chargesOpenGeniCredits,
        countsTowardTokenCap,
        subjectId: input.subjectId,
        billingOrigin,
        byok,
        ownSubscription,
      });
      if (!admission.allowed) {
        throw new ModelCallError({
          status:
            admission.denial === "subscription_api_unavailable" ||
            admission.denial === "account_denied"
              ? 403
              : admission.denial === "insufficient_credits"
                ? 402
                : 429,
          type:
            admission.denial === "subscription_api_unavailable" ||
            admission.denial === "account_denied"
              ? "invalid_request_error"
              : "insufficient_quota",
          code: admission.apiCreditsRequired
            ? API_CREDITS_REQUIRED_CODE
            : admission.byokPaidCreditRequired
              ? BYOK_PAID_CREDIT_REQUIRED_CODE
              : admission.subscriptionPlanRequired
                ? SUBSCRIPTION_PLAN_REQUIRED_CODE
                : admission.denial,
          message: admission.apiCreditsRequired
            ? `${admission.message} Add credits to use the API.`
            : admission.message,
        });
      }
      return { admission, settings: await hooks.prepare() };
    };
    let prepared: Awaited<ReturnType<typeof prepareDispatch>>;
    try {
      prepared = await prepareDispatch();
    } catch (error) {
      await releaseMarker();
      throw error;
    }
    const { admission, settings } = prepared;
    let dispatched: Awaited<ReturnType<typeof hooks.dispatch>>;
    try {
      // A call a person started is signed as them on Amazon Bedrock.
      dispatched = await withBedrockCaller(bedrockCallerForGrant(input.grant), () =>
        hooks.dispatch(settings),
      );
    } catch (error) {
      // No response, so no reported usage to record for this call.
      await releaseMarker();
      throw failedCall(error, hooks.mapError, input, model);
    }
    const { usage, residency: servedResidency } = dispatched;
    // Settlement failure must not discard a completed answer. Every write
    // below is idempotent on the request's source identity.
    let owedReceipt: HeldSessionUsageReceipt | null = null;
    const logSettlementFailure = (error: unknown) => {
      deps.log?.("Model call usage settlement failed", {
        requestId: input.requestId,
        model: model.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    };
    // The Opengeni credits this call charged, once settled: its model debit
    // plus any bring-your-own-key platform fee. Unknown (null) without a
    // usage report or when settlement failed, never a false 0.
    let creditsChargedMicros: number | null = null;
    const attribution = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      model: model.id,
      sourceId,
      statelessKind: hooks.kind,
      initiator: {
        kind:
          input.grant.principalKind === "api_key" || input.grant.principalKind === "service"
            ? ("service" as const)
            : ("subject" as const),
        subjectId: input.subjectId,
      },
      initiatorContext: {
        modelCallId: input.requestId,
        model: model.id,
        ...(hooks.tenantLabel !== undefined ? { tenantLabel: hooks.tenantLabel } : {}),
      },
      ...(servedResidency ? { processingResidency: servedResidency } : {}),
    } satisfies Partial<ModelUsageSettlementInput>;
    if (usage) {
      await withCreditDebitAttribution(creditDebitAttributionForGrant(input.grant), () =>
        // Execution settings carry the workspace catalog the price resolves from.
        settleModelUsage(settings, deps.db, {
          ...attribution,
          chargesOpenGeniCredits,
          countsTowardTokenCap,
          creditPolicyRevision: admission.creditPolicyRevision,
          ...(usage.gatewayBilling ? { gatewayBilling: usage.gatewayBilling } : {}),
          normalizedUsage: usage.normalizedUsage,
          ...(usageLimitSessionId ? { usageLimitSessionId } : {}),
          usageLimitMetrics: deps.usageLimitMetrics ?? null,
          // A failed task-usage receipt never suppresses the credit
          // settlement that follows it; the receipt is owed below.
          receiptCustody: (held, error) => {
            owedReceipt = held;
            logSettlementFailure(error);
          },
          // The calling agent's chat and turn, so the debit's spend source is
          // that turn's origin. Their own keys: usage attribution (sessionId)
          // and allowance attribution (turnId) are unchanged.
          debitMetadata: {
            modelCallId: input.requestId,
            ...(usageLimitSessionId ? { agentSessionId: usageLimitSessionId } : {}),
            ...(usageLimitSessionId && attemptTurnId(input.grant)
              ? { agentTurnId: attemptTurnId(input.grant) }
              : {}),
          },
          billingOrigin,
          byok,
        }),
      )
        .then((settled) => {
          const priced = settled?.pricedCostMicros;
          creditsChargedMicros =
            typeof priced === "number" ? priced + (settled.byokPlatformFeeMicros ?? 0) : null;
        })
        .catch(async (error: unknown) => {
          logSettlementFailure(error);
          if (!usageLimitSessionId || owedReceipt) return;
          // Settlement failed before or after the task receipt; the amount
          // is unknown here. An unpriced receipt fills a still-open marker
          // (disclosed, never free); a receipt already recorded for this
          // source is kept and this write is a no-op conflict.
          const unknownAmount: HeldSessionUsageReceipt = {
            sessionId: usageLimitSessionId,
            sourceId,
            turnId: null,
            amountMicros: null,
            pricingSource: null,
            model: model.id,
          };
          await writeOwedReceipt(deps.db, input, unknownAmount).catch(() => {
            owedReceipt = unknownAmount;
          });
        });
    } else if (usageLimitSessionId) {
      // A response without a usage report is an unknown amount for the
      // task: disclosed as unpriced, never counted as free.
      const unreported: HeldSessionUsageReceipt = {
        sessionId: usageLimitSessionId,
        sourceId,
        turnId: null,
        amountMicros: null,
        pricingSource: null,
        model: model.id,
      };
      await writeOwedReceipt(deps.db, input, unreported).catch((error: unknown) => {
        owedReceipt = unreported;
        logSettlementFailure(error);
      });
    }
    if (!usage) {
      // Count a completed response even if it had no usage frame. Never run
      // pricing, a fallback platform fee or a second task receipt for it.
      await recordUnreportedModelCall(deps.db, attribution).catch(logSettlementFailure);
    }
    const owed = owedReceipt as HeldSessionUsageReceipt | null;
    if (owed) {
      // Whatever the failure class, this task's known usage is still owed.
      // Retain the exact receipt for DB-only retry and fence the durable
      // marker so every replica stops admitting this task's model requests
      // until it lands. The provider is never called again.
      const retained = pendingSettlements.retain(owed.sessionId, sourceId, () =>
        writeOwedReceipt(deps.db, input, owed),
      );
      if (!retained) {
        recordSessionUsageLimitEvent(deps.usageLimitMetrics, "single_call", "accounting_failure");
      }
      await fenceSessionUsageReceipt(deps.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: owed.sessionId,
        sourceId,
      }).catch(() => {
        // The unfilled marker still blocks once overdue.
      });
    }
    return { value: dispatched.value, creditsChargedMicros };
  }

  return {
    async listModels(caller) {
      const { selections: all } = await selections(caller);
      const origin = await billingOriginForAccessGrant(deps, caller.grant);
      return all
        .filter(
          (entry) =>
            isWorkspaceModelAdmissible(entry) &&
            servedBySingleModelCalls(entry) &&
            !(
              connectedSubscriptionsRefusedForOrigin(deps.settings, origin) &&
              ownModelFunding(entry.model) === "subscription"
            ),
        )
        .map(({ model }) => ({
          id: model.id,
          label: model.label,
          providerLabel: model.providerLabel,
          ...singleModelCallCapabilities(model),
        }));
    },

    async call(input) {
      const { selection, catalogSettings } = await resolveModel(input, input.model);
      const model = selection.model;
      assertModelSupportsRequest(model, input.request);
      const source = model.credentialSource;
      const subscription = source.kind === "connected_subscription" ? source.provider : null;
      const request = {
        ...input.request,
        ...reasoningEffortFor(model, input.request.reasoningEffort),
        ...(input.signal ? { signal: input.signal } : {}),
      };
      const { value: result, creditsChargedMicros } = await metered(input, model, {
        kind: "chat",
        tenantLabel: input.tenantLabel,
        prepare: async () => {
          const settings = await settingsWithModelProviderCredentials(deps.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            settings: catalogSettings,
            productModelId: model.id,
            codexSubscriptionActive: subscription === "codex",
          });
          // A single Claude subscription call has no shared-core operation path
          // yet and the legacy Claude pool is deleted (C4): fail closed.
          if (subscription === "claude") throw subscriptionCapacityUnavailable("Claude");
          return settings;
        },
        dispatch: async (settings) => {
          // EU-only inference: resolution refuses a non-EU route, and the
          // transport refuses any request that is not on one.
          let residency: ModelCallProcessingResidencyV1 | undefined;
          const execute = async (): Promise<SingleModelCallResult> =>
            await withInferenceResidency(settings, async () => {
              const binding = new MultiProviderModelProvider(settings).resolveBinding(model.id);
              // Where the call ran: the served route's residency claim; a missing
              // or invalid record is unknown (the model-call fact's projection).
              residency = modelCallProcessingResidency(binding.residency);
              return await runSingleModelCall(
                {
                  client: binding.client,
                  provider: binding.provider,
                  modelId: binding.modelId,
                  residency: inferenceResidencyRequirement(settings),
                  ...(binding.claudeProfile ? { claudeProfile: binding.claudeProfile } : {}),
                },
                request,
                input.onTextDelta ? { onTextDelta: input.onTextDelta } : {},
              );
            });
          // An answer that says it failed is still metered: the usage the
          // provider reported with it settles like any other answer's.
          const value = await (
            subscription === "codex"
              ? withCodexOperation(deps, settings, input, model, execute)
              : execute()
          ).catch((error: unknown) => {
            if (error instanceof SingleModelCallFailedAnswerError) return error;
            throw error;
          });
          const usage = value.usage;
          return {
            value,
            residency,
            usage: usage
              ? {
                  normalizedUsage: normalizeModelCallUsage(usage.usage),
                  ...(usage.gatewayBilling ? { gatewayBilling: usage.gatewayBilling } : {}),
                }
              : null,
          };
        },
        mapError: publicModelCallError,
      });
      if (result instanceof SingleModelCallFailedAnswerError) {
        throw failedCall(result, publicModelCallError, input, model);
      }
      if (result.finishReasonMissing) {
        recordMissingFinishReason(deps.answerMetrics, {
          stream: input.onTextDelta !== undefined,
          text: result.text.length > 0,
        });
      }
      return { model: model.id, result, creditsChargedMicros } satisfies ModelCallOutput;
    },

    async embed(input) {
      const modelId = input.request.model;
      const providerKind = organizationDirectModelProviderOf(modelId);
      if (!providerKind) throw notAnEmbeddingModel(modelId);
      const upstreamModelId = modelId.slice(organizationDirectModelIdPrefix(providerKind).length);
      const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
      // Five reads, no workspace catalog build: the model row, the workspace's
      // model policy, the deployment catalog, its EU setting and the
      // connection's credential. The route is added to the deployment
      // catalog, never to the process environment: with a database catalog
      // the environment's model registry only supplies host transports and
      // doesn't read as a catalog.
      const { row, policy, residencySettings, credential } = await withAccessGrantSessionRlsContext(
        deps,
        input.grant,
        async () => {
          const [found, workspacePolicy, withResidency] = await Promise.all([
            getOrganizationModelProviderCustomModelForExecution(deps.db, {
              ...scope,
              providerKind,
              upstreamModelId,
            }),
            getWorkspaceModelPolicy(deps.db, input.workspaceId),
            resolveCatalogSettings(deps.db, catalogSource).then(({ settings }) =>
              settingsWithInferenceResidency(deps.db, { ...scope, settings }),
            ),
          ]);
          const active = found && found.retiredAt === null ? found : null;
          return {
            row: active,
            policy: workspacePolicy,
            residencySettings: withResidency,
            credential:
              active?.kind === "embedding"
                ? await loadOrganizationModelProviderCredential(deps.db, deps.settings, {
                    ...scope,
                    providerKind,
                  })
                : null,
          };
        },
      );
      if (!row) throw modelNotFound(modelId);
      if (row.kind !== "embedding") throw notAnEmbeddingModel(modelId);
      // Without an active connection the route keeps no credential and the
      // call fails closed with the connection's reconnect guidance.
      const settings = withOrganizationDirectEmbeddingProvider(residencySettings, providerKind, {
        endpoint: credential?.endpoint ?? null,
        models: [row],
        ...(credential && "azureEntra" in credential
          ? { azureEntra: credential.azureEntra }
          : credential
            ? { apiKey: credential.apiKey }
            : {}),
      });
      const resolved = resolveModelProvider(settings, modelId);
      if (!resolved) throw modelNotFound(modelId);
      const { provider, model } = resolved;
      if (
        !evaluateWorkspaceModelPolicy(policy, {
          providerId: model.providerId,
          modelId: model.id,
          chargesCredits:
            creditBillingActive(settings) && model.billing.metering === "opengeni_credits",
          predecessorModelIds: () => policyPredecessorIdsForModel(settings, model.id),
        }).allowed
      )
        throw modelNotFound(modelId);
      const { value: result } = await metered(input, model, {
        kind: "embedding",
        tenantLabel: input.request.tenantLabel,
        prepare: async () => settings,
        dispatch: async (prepared) => {
          const value = await withInferenceResidency(prepared, () =>
            runEmbeddingsCall(
              { provider, modelId: model.upstreamModelId, settings: prepared },
              {
                input: input.request.input,
                ...(input.request.dimensions !== undefined
                  ? { dimensions: input.request.dimensions }
                  : {}),
                ...(input.request.encoding_format !== undefined
                  ? { encodingFormat: input.request.encoding_format }
                  : {}),
                ...(input.signal ? { signal: input.signal } : {}),
              },
              deps.embeddingsFetch ? { fetch: deps.embeddingsFetch } : {},
            ),
          );
          return {
            value,
            residency: modelCallProcessingResidency(model.residency),
            usage:
              value.inputTokens === null && value.totalTokens === null
                ? null
                : {
                    normalizedUsage: normalizeModelCallUsage({
                      ...(value.inputTokens !== null ? { inputTokens: value.inputTokens } : {}),
                      outputTokens: 0,
                      ...(value.totalTokens !== null ? { totalTokens: value.totalTokens } : {}),
                    }),
                  },
          };
        },
        mapError: publicEmbeddingsError,
      });
      return { model: model.id, body: result.body };
    },
  };
}

async function writeOwedReceipt(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  receipt: HeldSessionUsageReceipt,
): Promise<void> {
  await settleSessionUsageReceipt(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: receipt.sessionId,
    sourceId: receipt.sourceId,
    turnId: receipt.turnId,
    amountMicros: receipt.amountMicros,
    pricingSource: receipt.amountMicros === null ? null : receipt.pricingSource,
    model: receipt.model,
  });
}

function sessionUsageUnavailable(): ModelCallError {
  return new ModelCallError({
    status: 503,
    type: "service_unavailable",
    code: "session_usage_limit_unavailable",
    message: "Usage for this task is temporarily unavailable. Try again shortly.",
  });
}

/** The turn of a verified live agent attempt, when its credential names one. */
function attemptTurnId(grant: ModelCallInput["grant"]): string | null {
  if (grant?.principalKind !== "agent_attempt") return null;
  const turnId = grant.metadata?.turnId;
  return typeof turnId === "string" && turnId.length > 0 ? turnId : null;
}

/** The session of a verified live agent attempt, or null for every other caller. */
function attemptSessionId(grant: ModelCallInput["grant"]): string | null {
  if (grant?.principalKind !== "agent_attempt") return null;
  const sessionId = grant.metadata?.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

async function requireSingleCallSessionUsageLimit(
  deps: {
    db: Parameters<typeof requireSessionUsageLimitAllows>[0];
    usageLimitMetrics?: SessionUsageLimitMetricsSink | null;
  },
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    runtime?: boolean;
    openSourceId?: string;
  },
): Promise<void> {
  try {
    await requireSessionUsageLimitAllows(deps.db, input, {
      sink: deps.usageLimitMetrics,
      boundary: "single_call",
    });
  } catch (error) {
    const refusal = sessionUsageLimitRefusalFromError(error);
    if (refusal) {
      throw new ModelCallError({
        status: 402,
        type: "insufficient_quota",
        code: "session_usage_limit_reached",
        message: refusal.message,
      });
    }
    // Unreadable usage state is never treated as unlimited.
    throw sessionUsageUnavailable();
  }
}

/** Refuses image parts or JSON-schema output the model's declared capabilities do not cover. */
export function assertModelSupportsRequest(
  model: ConfiguredModel,
  request: ModelCallInput["request"],
) {
  const hasImage = request.messages.some(
    (message) =>
      typeof message.content !== "string" && message.content.some((part) => part.type === "image"),
  );
  if (hasImage && !singleModelCallCapabilities(model).inputModalities.includes("image")) {
    throw new ModelCallError({
      status: 400,
      type: "invalid_request_error",
      code: "unsupported_content",
      param: "messages",
      message: `The model '${model.id}' does not accept image input.`,
    });
  }
  if (
    request.outputFormat?.type === "json_schema" &&
    !singleModelCallCapabilities(model).structuredOutput
  ) {
    throw new ModelCallError({
      status: 400,
      type: "invalid_request_error",
      code: "unsupported_parameter",
      param: "response_format",
      message: `The model '${model.id}' does not support structured output.`,
    });
  }
}

/**
 * What a single call may use on this model: the models list reports it and
 * `assertModelSupportsRequest` enforces it, so the two never disagree.
 */
export function singleModelCallCapabilities(
  model: ConfiguredModel,
): Pick<ModelCallModel, "inputModalities" | "structuredOutput"> {
  return {
    inputModalities: [...model.capabilities.inputModalities],
    structuredOutput: model.capabilities.structuredOutput.runnable,
  };
}

/** A requested effort clamps to the model's nearest supported effort, or is dropped. */
function reasoningEffortFor(
  model: ConfiguredModel,
  requested: ModelCallInput["request"]["reasoningEffort"],
): Pick<ModelCallInput["request"], "reasoningEffort"> {
  if (!requested || !model.capabilities.reasoning.runnable) return {};
  if (model.capabilities.reasoning.efforts.length === 0) return {};
  return { reasoningEffort: clampReasoningEffortForConfiguredModel(model, requested, requested) };
}

/**
 * SuperGrok runs only on the shared subscription core, whose single-call
 * `completion` operation stays Codex-only (design 5.3): this API neither
 * lists nor serves a SuperGrok subscription model, so a request for one is
 * `model_not_found` before admission, never a misleading capacity error.
 */
export function servedBySingleModelCalls(selection: WorkspaceModelSelection): boolean {
  const source = selection.model.credentialSource;
  return !(
    source.kind === "connected_subscription" &&
    (source.provider === "xai" || source.provider === "antigravity")
  );
}

/**
 * Whether the account still has included plan usage. A single call never
 * spends a ChatGPT account's paid extra credits: an exhausted or unverifiable
 * account is skipped before anything reaches the provider.
 */
export function codexIncludedUsageAvailable(usage: CodexUsagePayload, now = Date.now()): boolean {
  if (usage.status !== "ok" || usage.limitReached) return false;
  const windows = [usage.fiveHour, usage.weekly].filter((window) => window !== null);
  if (windows.length === 0) return false;
  return windows.every(
    (window) =>
      Number.isFinite(window.percent) &&
      (window.percent < 100 || (window.resetAt !== null && Date.parse(window.resetAt) <= now)),
  );
}

/**
 * A Codex single call is a sessionless operation on the shared subscription
 * core, like transcription: it holds its own operation lease on a shared
 * organization- or workspace-scoped connection, and every physical request is
 * reserved and settled against that lease. Accounts are tried in allocation
 * order only before dispatch; a dispatched request is never replayed.
 */
async function withCodexOperation<T>(
  deps: ModelCallServiceDeps,
  settings: Settings,
  input: ModelCallInput,
  model: ConfiguredModel,
  run: () => Promise<T>,
): Promise<T> {
  const scope: SubscriptionCoreCodexOperationScope = {
    kind: "workspace",
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
  };
  const candidates = (await listSubscriptionCoreCodexOperationCandidates(deps.db, scope)).filter(
    (candidate) => connectionModelAllowed(candidate.allowedModelIds, model.id),
  );
  if (candidates.length === 0) throw subscriptionCapacityUnavailable("Codex");
  const operationId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const resolveModel = buildModelResolver(codexUpstreamModelSlugs(settings));
  for (const candidate of candidates) {
    const ref: SubscriptionCoreCodexOperationLeaseRef = {
      operationId,
      attemptId,
      operationKind: "completion",
      connectionId: candidate.connectionId,
      holderId: `completion:${input.requestId}`.slice(0, 256),
      generation: 1,
    };
    const lease = await acquireSubscriptionCoreCodexOperationLease(deps.db, scope, ref);
    if (lease.kind !== "acquired") continue;
    try {
      const { usage } = await fetchSubscriptionCoreCodexUsage(
        deps.db,
        deps.settings,
        scope,
        candidate.connectionId,
        deps.codexFetch,
      );
      if (!codexIncludedUsageAvailable(usage)) continue;
      const resolver = buildSubscriptionCoreCodexConnectionTokenResolver(
        deps.db,
        deps.settings,
        scope,
        candidate.connectionId,
        ref,
      );
      let pending: { operationId: string } | null = null;
      let sequence = 0;
      const context: CodexRequestContext = {
        clientVersion: CODEX_CLIENT_VERSION,
        getToken: () => resolver.getToken(),
        refresh: () => resolver.refresh(),
        resolveModel,
        beforeProviderDispatch: async (request) => {
          if (!(await renewSubscriptionCoreCodexOperationLease(deps.db, scope, ref))) {
            throw subscriptionCapacityUnavailable("Codex");
          }
          if (request) {
            pending = await reserveSubscriptionCoreCodexOperationRequest(
              deps.db,
              scope,
              ref,
              candidate.connectionId,
              request,
            );
          }
        },
        onProviderRequestSettled: async ({ outcome }) => {
          const reserved = pending;
          pending = null;
          if (!reserved) return;
          await settleSubscriptionCoreCodexOperationRequest(deps.db, scope, {
            operationId: reserved.operationId,
            outcome,
          });
        },
        nextRequestId: () => `completion:${input.requestId}:${++sequence}`,
      };
      return await codexRequestStorage.run(context, run);
    } finally {
      await releaseSubscriptionCoreCodexOperationLease(deps.db, scope, ref).catch(() => false);
    }
  }
  throw new ModelCallError({
    status: 429,
    type: "rate_limit_error",
    code: "subscription_usage_exhausted",
    message: "No Codex subscription account has included usage available right now.",
  });
}

function subscriptionCapacityUnavailable(provider: string): ModelCallError {
  return new ModelCallError({
    status: 503,
    type: "service_unavailable",
    code: "subscription_unavailable",
    message: `No ${provider} subscription account is available for this call.`,
  });
}

function subscriptionReconnectRequired(provider: string): ModelCallError {
  return new ModelCallError({
    status: 503,
    type: "service_unavailable",
    code: "subscription_reconnect_required",
    message: `Reconnect the ${provider} subscription to use this model.`,
  });
}

export function isModelCallAbort(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError")
  );
}

function providerMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return message.length > PROVIDER_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, PROVIDER_MESSAGE_MAX_LENGTH)}…`
    : message;
}

/** Map a provider or runtime failure to a public error; aborts pass through. */
export function publicModelCallError(error: unknown): unknown {
  if (error instanceof ModelCallError || isModelCallAbort(error)) return error;
  if (error instanceof SingleModelCallUnsupportedError) {
    return new ModelCallError({
      status: 400,
      type: "invalid_request_error",
      code: "unsupported_parameter",
      param: error.parameter,
      message: error.message,
    });
  }
  const regionRestricted = findInferenceRegionRestrictedError(error);
  if (regionRestricted) {
    return new ModelCallError({
      status: 422,
      type: "invalid_request_error",
      code: "region_restricted",
      param: "model",
      message: regionRestricted.message,
    });
  }
  if (error instanceof CodexReloginRequired) return subscriptionReconnectRequired("Codex");
  if (error instanceof XaiSubscriptionReloginRequired) {
    return subscriptionReconnectRequired("SuperGrok");
  }
  if (error instanceof ClaudeSubscriptionReconnectRequired) {
    return subscriptionReconnectRequired("Claude");
  }
  // A failed answer that names a status maps like the same HTTP failure below.
  if (
    error instanceof SingleModelCallProviderError &&
    !(error instanceof SingleModelCallFailedAnswerError)
  ) {
    return new ModelCallError({
      status: 502,
      type: "api_error",
      code: "provider_error",
      message: providerMessage(error) || "The model request failed.",
    });
  }
  if (error instanceof AnthropicSchemaEnforcementError) {
    return new ModelCallError({
      status: 502,
      type: "api_error",
      code: "schema_enforcement_failed",
      message: "The model could not produce output that matches the requested schema.",
    });
  }
  const status = providerStatus(error);
  if (status === 429) {
    return new ModelCallError({
      status: 429,
      type: "rate_limit_error",
      code: "provider_rate_limited",
      message: "The model provider is rate limiting requests. Retry later.",
    });
  }
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return new ModelCallError({
      status: 400,
      type: "invalid_request_error",
      code: "provider_rejected_request",
      message: providerMessage(error) || "The model provider rejected the request.",
    });
  }
  return new ModelCallError({
    status: 502,
    type: "api_error",
    code: "provider_error",
    message: "The model request failed.",
  });
}

function providerStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

function modelNotFound(modelId: string): ModelCallError {
  return new ModelCallError({
    status: 404,
    type: "not_found_error",
    code: "model_not_found",
    param: "model",
    message: `The model '${modelId}' does not exist or is not available in this workspace.`,
  });
}

function notAnEmbeddingModel(modelId: string): ModelCallError {
  return new ModelCallError({
    status: 400,
    type: "invalid_request_error",
    code: "model_not_embedding",
    param: "model",
    message: `The model '${modelId}' is not an embedding model. Use an organization OpenAI or Azure OpenAI model added as an embedding model.`,
  });
}

/**
 * {@link publicModelCallError} for the embeddings endpoint, which also passes
 * on the provider's `retry-after-ms` and `retry-after` headers when it is
 * rate limited or failing, so a caller's retry budget can honour them.
 */
export function publicEmbeddingsError(error: unknown): unknown {
  const mapped = publicModelCallError(error);
  if (!(error instanceof EmbeddingsProviderError) || !(mapped instanceof ModelCallError))
    return mapped;
  const headers: Record<string, string> = {};
  if (error.retryAfter.retryAfterMs !== null)
    headers["retry-after-ms"] = error.retryAfter.retryAfterMs;
  if (error.retryAfter.retryAfter !== null) headers["retry-after"] = error.retryAfter.retryAfter;
  if (Object.keys(headers).length === 0 || (mapped.status !== 429 && mapped.status < 500))
    return mapped;
  return new ModelCallError({
    status: mapped.status,
    type: mapped.type,
    code: mapped.code,
    param: mapped.param,
    message: mapped.message,
    headers,
  });
}
