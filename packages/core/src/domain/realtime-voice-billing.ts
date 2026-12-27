import { API_CREDITS_REQUIRED_MESSAGE } from "@opengeni/contracts";
import {
  AI_GATEWAY_REALTIME_MODELS,
  azureLiveModelConfigured,
  azureLiveRoute,
  configuredStaticUsageLimits,
  isAzureLiveRealtimeModel,
  parseRealtimeVoicePricingJson,
  parseRealtimeVoicePricingTableJson,
  realtimeVoiceMinuteCreditMicros,
  realtimeVoiceStartedMinutes,
  voiceInputCreditBillingActive,
  CODEX_REALTIME_MODEL_ID,
  ELEVENLABS_REALTIME_MODELS,
  openAiLiveOrigin,
  realtimeModelCapabilities,
  realtimeVoiceVideoUpliftPricing,
  resolveOpenAiLiveModel,
  SUPERGROK_REALTIME_MODEL_ID,
  sideFeatureProcessingResidency,
  sideFeatureRouteAllowed,
  type OpenAiLiveRegion,
  type RealtimeVoicePricing,
  type Settings,
  type SideFeatureTarget,
} from "@opengeni/config";
import type { SessionRealtimeModel } from "@opengeni/contracts";
import {
  chargeBillingOrigin,
  applyCreditDebitAfterUse,
  checkWorkspaceAllowance,
  creditDebitAttributionMetadata,
  existingUsageEventIdempotencyKeys,
  getSpendableCreditBalance,
  getWorkspaceOpenAiLiveConnection,
  isWorkspaceEuOnly,
  loadSessionRealtimeBillingFacts,
  recordSessionRealtimeProviderCosts,
  recordSessionRealtimeUnbilledCosts,
  recordUsageEvent,
  sumUsageQuantity,
  VOICE_CREDIT_USAGE,
  withRlsContext,
  type CreditDebitAttribution,
  type Database,
  type SessionRealtimeBillingFacts,
} from "@opengeni/db";
import {
  ACCOUNT_DENIED_CODE,
  ACCOUNT_DENIED_MESSAGE,
  isAccountDenied,
} from "@opengeni/db/account-denial";
import { sideFeatureRegionRestrictedError } from "@opengeni/runtime";
import { TranscriptionBillingRefusedError } from "../transcription";
import { workspaceCreditsDisabled } from "./workspace-credits";
import { errorMessage } from "@opengeni/contracts/values";
import { HTTPException } from "hono/http-exception";
import { checkOwnSubscriptionPlan } from "../billing/limits";

/** Credit debit type and usage source for deployment-funded live voice. */
export const REALTIME_VOICE_DEBIT_TYPE = "voice_realtime_debit";
export const REALTIME_VOICE_SOURCE_TYPE = "voice_realtime";

export type DeploymentRealtimeVoice = {
  provider: "azure-live" | "ai-gateway" | "openai-live";
  /** Credentials exist and this deployment offers the model. */
  configured: boolean;
  pricing: RealtimeVoicePricing | null;
};

/**
 * Live-voice models the deployment pays the provider for. Connected Codex,
 * SuperGrok, and a workspace's own Gateway key are paid by the workspace and
 * return null. (The catalog lists hosted GPT Live instead of the managed
 * Gateway choices when both are configured; both remain priced and gated.)
 */
const reportedPricingErrors = new Set<string>();

/**
 * Malformed pricing withholds the model (like voice input) instead of failing
 * API/worker boot; each distinct error is logged once.
 */
function tolerantPricing<T>(parse: () => T, fallback: T): T {
  try {
    return parse();
  } catch (error) {
    const message = errorMessage(error);
    if (!reportedPricingErrors.has(message)) {
      reportedPricingErrors.add(message);
      console.error(`Live voice pricing ignored: ${message}`);
    }
    return fallback;
  }
}

export function deploymentRealtimeVoice(
  settings: Settings,
  model: SessionRealtimeModel | string,
): DeploymentRealtimeVoice | null {
  if (isAzureLiveRealtimeModel(model)) {
    return {
      provider: "azure-live",
      configured: azureLiveModelConfigured(settings, model),
      pricing: tolerantPricing(
        () =>
          parseRealtimeVoicePricingJson(
            settings.azureLivePricingJson,
            "OPENGENI_AZURE_LIVE_PRICING_JSON",
          ),
        null,
      ),
    };
  }
  const openAiLive = resolveOpenAiLiveModel(model);
  if (openAiLive) {
    // A workspace's own OpenAI key is paid by the workspace.
    if (openAiLive.funding === "workspace") return null;
    return {
      provider: "openai-live",
      configured: Boolean(settings.openaiLiveApiKey?.trim()),
      pricing:
        tolerantPricing(
          () =>
            parseRealtimeVoicePricingTableJson(
              settings.openaiLivePricingJson,
              "OPENGENI_OPENAI_LIVE_PRICING_JSON",
            ),
          {} as Record<string, RealtimeVoicePricing>,
        )[openAiLive.upstreamModelId] ?? null,
    };
  }
  for (const gateway of Object.values(AI_GATEWAY_REALTIME_MODELS)) {
    if (gateway.managedModelId !== model) continue;
    return {
      provider: "ai-gateway",
      configured: Boolean(settings.vercelAiGatewayApiKey),
      pricing:
        tolerantPricing(
          () =>
            parseRealtimeVoicePricingTableJson(
              settings.aiGatewayRealtimePricingJson,
              "OPENGENI_AI_GATEWAY_REALTIME_PRICING_JSON",
            ),
          {} as Record<string, RealtimeVoicePricing>,
        )[gateway.upstreamModelId] ?? null,
    };
  }
  return null;
}

/** Whether any voice the deployment pays for has a configured price. */
function realtimeVoicePriced(settings: Settings): boolean {
  return Boolean(
    settings.azureLivePricingJson?.trim() ||
    settings.openaiLivePricingJson?.trim() ||
    settings.aiGatewayRealtimePricingJson?.trim(),
  );
}

/**
 * Whether the caller may share video on a call with this model: the model
 * takes video, and a deployment-funded call has a video price whenever
 * credits are enforced (video minutes cost more upstream).
 */
export function realtimeVoiceVideoOffered(
  settings: Settings,
  model: SessionRealtimeModel | string,
): boolean {
  if (!realtimeModelCapabilities(model).videoInput) return false;
  const voice = deploymentRealtimeVoice(settings, model);
  if (!voice || !voiceInputCreditBillingActive(settings)) return true;
  return voice.pricing?.videoMicrosPerMinute !== undefined;
}

/** Where a live-voice call is sent, beyond what the settings say. */
export type RealtimeVoiceRouteContext = {
  /** The region of the workspace's own GPT-Live key, for `workspace-openai/` models. */
  workspaceOpenAiLiveRegion?: OpenAiLiveRegion | undefined;
};

/**
 * The side-feature route a live-voice model runs on, or null for a model this
 * deployment does not know (never EU).
 */
export function realtimeVoiceRoute(
  model: SessionRealtimeModel | string,
  settings: Pick<
    Settings,
    "azureLiveEndpoint" | "azureLiveDeployment" | "azureLive12Deployment" | "openaiLiveRegion"
  >,
  context: RealtimeVoiceRouteContext = {},
): SideFeatureTarget | null {
  // The deployment's own Azure resource, at the endpoint it connects to.
  if (isAzureLiveRealtimeModel(model)) return azureLiveRoute(settings, model);
  if (model === CODEX_REALTIME_MODEL_ID) return "realtime_voice.codex_subscription";
  const openAiLive = resolveOpenAiLiveModel(model);
  if (openAiLive) {
    // The OpenAI host the session is created on, and the model it names.
    const region =
      openAiLive.funding === "deployment"
        ? (settings.openaiLiveRegion ?? "us")
        : (context.workspaceOpenAiLiveRegion ?? "us");
    return {
      route: "realtime_voice.openai_live",
      endpoint: openAiLiveOrigin(region),
      deployment: openAiLive.upstreamModelId,
    };
  }
  if (model === SUPERGROK_REALTIME_MODEL_ID) return "realtime_voice.supergrok_subscription";
  for (const gateway of Object.values(AI_GATEWAY_REALTIME_MODELS)) {
    if (gateway.managedModelId === model || gateway.workspaceModelId === model) {
      return "realtime_voice.ai_gateway";
    }
  }
  for (const elevenLabs of Object.values(ELEVENLABS_REALTIME_MODELS)) {
    if (elevenLabs.modelId === model) return "realtime_voice.elevenlabs";
  }
  return null;
}

/** Whether a live-voice model may run under these (residency-narrowed) settings. */
export function realtimeVoiceRegionAllowed(
  settings: Pick<
    Settings,
    | "sideFeatureResidencyJson"
    | "gptLiveResidencyJson"
    | "requiredModelGeography"
    | "azureLiveEndpoint"
    | "azureLiveDeployment"
    | "azureLive12Deployment"
    | "openaiLiveRegion"
  >,
  model: SessionRealtimeModel | string,
  context: RealtimeVoiceRouteContext = {},
): boolean {
  if (settings.requiredModelGeography !== "eu") return true;
  const route = realtimeVoiceRoute(model, settings, context);
  return route !== null && sideFeatureRouteAllowed(settings, route);
}

export type RealtimeVoiceUnavailableCode =
  | "not_configured"
  | "pricing_unconfigured"
  | "credits_disabled";

/** Copy for deployment-funded voice in a workspace that turned Opengeni credits off. */
export const WORKSPACE_CREDITS_DISABLED_VOICE_MESSAGE = "Credits are turned off in this workspace.";

export { workspaceCreditsDisabled } from "./workspace-credits";

/** The deployment cannot offer this live-voice model at all (not a credit refusal). */
export class RealtimeVoiceUnavailableError extends Error {
  readonly name = "RealtimeVoiceUnavailableError";
  constructor(
    readonly code: RealtimeVoiceUnavailableCode,
    message: string,
  ) {
    super(message);
  }
}

/** Static offer check: configured, and priced whenever credits are enforced. */
export function realtimeVoiceOfferProblem(
  settings: Settings,
  voice: DeploymentRealtimeVoice,
): RealtimeVoiceUnavailableError | null {
  if (!voice.configured) {
    return new RealtimeVoiceUnavailableError(
      "not_configured",
      "Live voice is not configured on this deployment.",
    );
  }
  if (voiceInputCreditBillingActive(settings) && !voice.pricing) {
    return new RealtimeVoiceUnavailableError(
      "pricing_unconfigured",
      "Live voice is not available on this deployment yet.",
    );
  }
  return null;
}

/**
 * Credits voice can spend (general and signup credits), only model-scoped
 * promotional credits, or neither.
 */
export type VoiceCreditStanding = "spendable" | "promotional_only" | "none";

/** `balance` must be the voice-spendable balance (see {@link VOICE_CREDIT_USAGE}). */
export function voiceCreditStanding(balance: {
  balanceMicros: number;
  promotionalCredits?: readonly { remainingMicros: number }[] | undefined;
}): VoiceCreditStanding {
  if (balance.balanceMicros > 0) return "spendable";
  return (balance.promotionalCredits ?? []).some((grant) => grant.remainingMicros > 0)
    ? "promotional_only"
    : "none";
}

/**
 * Insufficient-credit copy for voice. Signup credits pay for voice like
 * general credits; other promotional credits are scoped to chat models, so an
 * account holding only those must not be told it has nothing.
 */
export function voiceInsufficientCreditsMessage(
  feature: "Live voice" | "Voice input" | "Live transcript",
  standing: VoiceCreditStanding,
): string {
  return standing === "promotional_only"
    ? `Promotional credits don't cover ${feature.toLowerCase()}. Add credits to use it.`
    : `${feature} needs credits. Add credits to continue.`;
}

function startOfUtcMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * Whether video was shared during a started minute of a connection: any
 * reported sharing interval overlaps it (bounded by the connection itself).
 */
export function realtimeVoiceMinuteSharedVideo(
  minute: { connectionId: string; startsAt: Date },
  connections: readonly { id: string; observedUntil: Date }[],
  intervals: readonly { from: Date; to: Date }[],
): boolean {
  const connection = connections.find((candidate) => candidate.id === minute.connectionId);
  if (!connection) return false;
  const start = minute.startsAt.getTime();
  const end = Math.min(start + 60_000, connection.observedUntil.getTime());
  return intervals.some(
    (interval) => interval.from.getTime() < end && interval.to.getTime() > start,
  );
}

type RealtimeVoiceMinuteFacts = Pick<SessionRealtimeBillingFacts, "connections" | "videoIntervals">;

/**
 * The started minutes the caller pays for: time in which connections of the
 * call overlap counts once.
 *
 * A connection claimed while an earlier one was still open (by the stored
 * claim and close times, never by what the client says) adds only the minutes
 * that start after those already counted. So a replacement that is dropped
 * costs nothing, and a switch carries the running minute on. A connection
 * claimed when none was open counts every started minute of its own.
 */
export function realtimeVoiceChargedMinutes(facts: RealtimeVoiceMinuteFacts) {
  // Connections that overlap one another form one stretch of the call.
  const stretches: Array<{ openUntil: number; connections: typeof facts.connections }> = [];
  for (const connection of facts.connections) {
    const openUntil = connection.closedAt?.getTime() ?? Infinity;
    const stretch = stretches.at(-1);
    if (stretch && connection.startedAt.getTime() < stretch.openUntil) {
      stretch.openUntil = Math.max(stretch.openUntil, openUntil);
      stretch.connections.push(connection);
    } else {
      stretches.push({ openUntil, connections: [connection] });
    }
  }
  return stretches.flatMap(({ connections }) => {
    // A minute that began on one connection may go on in the next.
    const observedUntil = new Date(
      Math.max(...connections.map((connection) => connection.observedUntil.getTime())),
    );
    let countedUntil: Date | null = null;
    return connections.flatMap((connection) => {
      const from: Date = countedUntil ?? connection.startedAt;
      // After an expired lease the earlier connection is observed only until
      // the last heartbeat, which can be before this one was even claimed.
      const unseen =
        countedUntil !== null &&
        (connection.observedUntil <= countedUntil ||
          connection.observedUntil <= connection.startedAt);
      const length = unseen ? 0 : realtimeVoiceStartedMinutes(from, connection.observedUntil);
      countedUntil = new Date(from.getTime() + length * 60_000);
      return startedMinutes({ id: connection.id, observedUntil }, from, length, facts);
    });
  });
}

/** Every started minute of each connection, as the provider bills them, overlaps included. */
export function realtimeVoiceProviderMinutes(facts: RealtimeVoiceMinuteFacts) {
  return facts.connections.flatMap((connection) =>
    startedMinutes(
      connection,
      connection.startedAt,
      realtimeVoiceStartedMinutes(connection.startedAt, connection.observedUntil),
      facts,
    ),
  );
}

function startedMinutes(
  connection: { id: string; observedUntil: Date },
  from: Date,
  length: number,
  facts: RealtimeVoiceMinuteFacts,
) {
  return Array.from({ length }, (_, index) => {
    const minute = {
      connectionId: connection.id,
      minute: index + 1,
      startsAt: new Date(from.getTime() + index * 60_000),
    };
    return {
      ...minute,
      sharedVideo: realtimeVoiceMinuteSharedVideo(minute, [connection], facts.videoIntervals),
    };
  });
}

/** List price of these minutes for each connection that has any. */
function listCosts(
  minutes: ReturnType<typeof realtimeVoiceProviderMinutes>,
  model: SessionRealtimeModel,
  pricing: RealtimeVoicePricing,
): Map<string, number> {
  const videoMicros = videoUpliftPricing(model, pricing)?.microsPerMinute ?? 0;
  const costs = new Map<string, number>();
  for (const minute of minutes) {
    costs.set(
      minute.connectionId,
      (costs.get(minute.connectionId) ?? 0) +
        pricing.microsPerMinute +
        (minute.sharedVideo ? videoMicros : 0),
    );
  }
  return costs;
}

/** The video price on top of a voice minute, for a model that takes video. */
function videoUpliftPricing(
  model: SessionRealtimeModel,
  pricing: RealtimeVoicePricing,
): RealtimeVoicePricing | null {
  return realtimeModelCapabilities(model).videoInput
    ? realtimeVoiceVideoUpliftPricing(pricing)
    : null;
}

function initiatingHuman(attribution: CreditDebitAttribution): string | null {
  return attribution.kind === "human" || attribution.kind === "turn"
    ? attribution.initiatingHumanSubjectId
    : null;
}

export type RealtimeVoiceSettlement = {
  /** Credits debited by this settlement call (0 on replay). */
  debitedMicros: number;
  /** Why the live call must stop now, when it must. */
  stop: TranscriptionBillingRefusedError | RealtimeVoiceUnavailableError | null;
};

/**
 * Credit admission and time metering for deployment-funded live voice.
 *
 * Admission mirrors voice-input admission (same refusal codes and HTTP
 * shape): voice-spendable credits (general plus signup) must be positive, the workspace/member
 * allowance must not be exhausted, and the static monthly cost cap applies.
 * Metering bills every started minute of the call's provider connections, with
 * overlapping time counted once ({@link realtimeVoiceChargedMinutes}),
 * measured only from server-observed facts (connection claim time, owner
 * heartbeats, owner-proven end). Each (connection, minute) is one idempotent
 * usage receipt plus one post-use debit.
 *
 * Without credit billing nothing is charged, but the same minutes of a priced
 * voice count toward usage allowances that count unbilled usage, at the
 * configured price without margin: a used-up allowance refuses a new call and
 * stops a running one.
 */
export function createRealtimeVoiceBilling(deps: {
  db: Database;
  settings: Settings;
  /** The workspace's EU-only setting (tests inject it). */
  isEuOnly?: typeof isWorkspaceEuOnly;
}) {
  const billingActive = () => voiceInputCreditBillingActive(deps.settings);

  async function allowanceRefusal(input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    fundedWithoutCredits?: boolean;
  }): Promise<TranscriptionBillingRefusedError | null> {
    const allowance = await checkWorkspaceAllowance(deps.db, input);
    if (!allowance) return null;
    return new TranscriptionBillingRefusedError({
      code: allowance.code,
      message: allowance.message,
      details: {
        scope: allowance.scope,
        resetsAt: allowance.resetsAt,
        ...(allowance.subjectId ? { subjectId: allowance.subjectId } : {}),
      },
    });
  }

  /**
   * What the provider bills for the call, both sessions of a replacement
   * included. Kept apart from what the caller pays, which counts overlaps once.
   */
  async function recordProviderCosts(
    facts: SessionRealtimeBillingFacts,
    pricing: RealtimeVoicePricing,
  ): Promise<void> {
    const costs = listCosts(realtimeVoiceProviderMinutes(facts), facts.model, pricing);
    await recordSessionRealtimeProviderCosts(deps.db, {
      workspaceId: facts.workspaceId,
      realtimeId: facts.realtimeId,
      costs: facts.connections.flatMap((connection) => {
        const costMicros = costs.get(connection.id) ?? 0;
        return costMicros > connection.providerCostMicros
          ? [{ connectionId: connection.id, costMicros }]
          : [];
      }),
    });
  }

  /**
   * Settlement without credit billing: the list price of every charged minute
   * so far, stored per connection. The stored price only grows, and only its
   * growth counts, so a minute counts once however settlements overlap.
   */
  async function settleUnbilled(
    facts: SessionRealtimeBillingFacts,
    pricing: RealtimeVoicePricing,
  ): Promise<RealtimeVoiceSettlement> {
    const costs = listCosts(realtimeVoiceChargedMinutes(facts), facts.model, pricing);
    const grown = facts.connections.flatMap((connection) => {
      const costMicros = costs.get(connection.id) ?? 0;
      return costMicros > connection.unbilledCostMicros
        ? [{ connectionId: connection.id, costMicros }]
        : [];
    });
    if (grown.length > 0) {
      await recordSessionRealtimeUnbilledCosts(deps.db, {
        workspaceId: facts.workspaceId,
        realtimeId: facts.realtimeId,
        costs: grown,
      });
    }
    const stop =
      facts.state === "active"
        ? await allowanceRefusal({
            accountId: facts.accountId,
            workspaceId: facts.workspaceId,
            subjectId: facts.ownerSubjectId,
            fundedWithoutCredits: true,
          })
        : null;
    return { debitedMicros: 0, stop };
  }

  async function refusal(input: {
    accountId: string;
    workspaceId: string;
    attribution: CreditDebitAttribution;
    now: Date;
  }): Promise<TranscriptionBillingRefusedError | RealtimeVoiceUnavailableError | null> {
    if (await workspaceCreditsDisabled(deps.db, input.workspaceId)) {
      return new RealtimeVoiceUnavailableError(
        "credits_disabled",
        WORKSPACE_CREDITS_DISABLED_VOICE_MESSAGE,
      );
    }
    // API callers spend credits only, as their debit will.
    const origin = chargeBillingOrigin(
      input.attribution.kind === "unknown" ? undefined : input.attribution.billingOrigin,
    );
    const balance = await getSpendableCreditBalance(
      deps.db,
      input.accountId,
      VOICE_CREDIT_USAGE,
      undefined,
      undefined,
      origin,
    );
    if (balance.balanceMicros <= 0) {
      return new TranscriptionBillingRefusedError({
        code: "insufficient_credits",
        message:
          origin === "api"
            ? API_CREDITS_REQUIRED_MESSAGE
            : voiceInsufficientCreditsMessage("Live voice", voiceCreditStanding(balance)),
      });
    }
    const allowance = await allowanceRefusal({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: initiatingHuman(input.attribution),
    });
    if (allowance) return allowance;
    if (deps.settings.usageLimitsMode === "static" || deps.settings.usageLimitsMode === "managed") {
      const cap = configuredStaticUsageLimits(deps.settings).maxMonthlyCostMicrosPerAccount;
      if (cap) {
        const used = await sumUsageQuantity(deps.db, {
          accountId: input.accountId,
          eventType: "model.cost",
          since: startOfUtcMonth(input.now),
        });
        if (used >= cap) {
          return new TranscriptionBillingRefusedError({
            code: "monthly_model_cost_limit",
            message: "The monthly model cost limit has been reached.",
          });
        }
      }
    }
    return null;
  }

  return {
    /**
     * Throws RealtimeVoiceUnavailableError when the deployment cannot offer
     * the model and TranscriptionBillingRefusedError for a credit refusal.
     * Connected subscriptions require a paid app plan, but never fee credit.
     */
    async admit(input: {
      accountId: string;
      workspaceId: string;
      model: SessionRealtimeModel;
      attribution: CreditDebitAttribution;
      now?: Date;
    }): Promise<void> {
      // A denied organization runs no agent work, live voice included.
      if (await isAccountDenied(deps.db, input.accountId)) {
        throw new HTTPException(403, {
          message: ACCOUNT_DENIED_MESSAGE,
          cause: { allowed: false, code: ACCOUNT_DENIED_CODE, message: ACCOUNT_DENIED_MESSAGE },
        });
      }
      // EU-only first, for every live-voice model (workspace-funded too),
      // before any connection to a provider is made.
      const euOnly =
        deps.settings.requiredModelGeography === "eu" ||
        (await (deps.isEuOnly ?? isWorkspaceEuOnly)(deps.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
        }));
      if (euOnly) {
        const workspaceOpenAiLive =
          resolveOpenAiLiveModel(input.model)?.funding === "workspace"
            ? await getWorkspaceOpenAiLiveConnection(deps.db, input.workspaceId)
            : null;
        if (
          !realtimeVoiceRegionAllowed(
            { ...deps.settings, requiredModelGeography: "eu" },
            input.model,
            { workspaceOpenAiLiveRegion: workspaceOpenAiLive?.region },
          )
        ) {
          throw sideFeatureRegionRestrictedError("realtime_voice");
        }
      }
      if (input.model === CODEX_REALTIME_MODEL_ID || input.model === SUPERGROK_REALTIME_MODEL_ID) {
        const decision = await checkOwnSubscriptionPlan(
          deps,
          input.accountId,
          input.attribution.kind === "unknown" ? undefined : input.attribution.billingOrigin,
        );
        if (!decision.allowed) {
          throw new HTTPException(decision.code === "subscription_api_unavailable" ? 403 : 402, {
            message: decision.message,
            cause: decision,
          });
        }
      }
      const voice = deploymentRealtimeVoice(deps.settings, input.model);
      if (!voice) return;
      const problem = realtimeVoiceOfferProblem(deps.settings, voice);
      if (problem) throw problem;
      if (!billingActive()) {
        // Unpriced minutes never count, so no allowance can refuse them.
        if (!voice.pricing) return;
        const exhausted = await allowanceRefusal({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: initiatingHuman(input.attribution),
          fundedWithoutCredits: true,
        });
        if (exhausted) throw exhausted;
        return;
      }
      const refused = await refusal({ ...input, now: input.now ?? new Date() });
      if (refused) throw refused;
    },

    /**
     * The workspace turned Opengeni credits off while credits are enforced:
     * deployment-funded live voice is unavailable there.
     */
    async creditsDisabled(workspaceId: string): Promise<boolean> {
      if (!billingActive()) return false;
      return await workspaceCreditsDisabled(deps.db, workspaceId);
    },

    /** Spendable credits are positive (always true when credits are not enforced). */
    async hasSpendableCredits(accountId: string): Promise<boolean> {
      return (await this.creditStanding(accountId)) === "spendable";
    },

    /** Credit standing for live voice ("spendable" when credits are not enforced). */
    async creditStanding(accountId: string): Promise<VoiceCreditStanding> {
      if (!billingActive()) return "spendable";
      return voiceCreditStanding(
        await getSpendableCreditBalance(deps.db, accountId, VOICE_CREDIT_USAGE),
      );
    },

    /**
     * Settle every started minute observed so far for one live-voice mode and
     * report whether the call must stop. Safe to call repeatedly and
     * concurrently: receipts and debits are idempotent per (connection, minute).
     * Without credit billing the minutes only count toward usage allowances.
     */
    async settle(input: {
      workspaceId: string;
      sessionId: string;
      realtimeId: string;
      /** Authenticated caller; its attribution applies only when it owns the call. */
      callerSubjectId: string;
      attribution: CreditDebitAttribution;
      now?: Date;
    }): Promise<RealtimeVoiceSettlement> {
      const now = input.now ?? new Date();
      // Without credit billing or any priced voice there is nothing to count.
      if (!billingActive() && !realtimeVoicePriced(deps.settings)) {
        return { debitedMicros: 0, stop: null };
      }
      const facts = await loadSessionRealtimeBillingFacts(deps.db, { ...input, now });
      if (!facts) return { debitedMicros: 0, stop: null };
      const voice = deploymentRealtimeVoice(deps.settings, facts.model);
      if (!voice) return { debitedMicros: 0, stop: null };
      if (voice.pricing) await recordProviderCosts(facts, voice.pricing);
      if (!billingActive()) {
        return voice.pricing
          ? await settleUnbilled(facts, voice.pricing)
          : { debitedMicros: 0, stop: null };
      }
      if (!voice.pricing) {
        // Pricing was removed after admission: nothing to bill against, so the
        // call must end rather than continue unpriced.
        return {
          debitedMicros: 0,
          stop: new RealtimeVoiceUnavailableError(
            "pricing_unconfigured",
            "Live voice is no longer available on this deployment.",
          ),
        };
      }
      const attribution: CreditDebitAttribution =
        input.callerSubjectId === facts.ownerSubjectId ? input.attribution : { kind: "unknown" };
      const cost = realtimeVoiceMinuteCreditMicros(
        voice.pricing,
        deps.settings.creditMarginBpsOverride,
      );
      const minutes = realtimeVoiceChargedMinutes(facts).map((minute) => ({
        ...minute,
        key: `voice.realtime_cost:${minute.connectionId}:${minute.minute}`,
      }));
      // Started minutes in which the caller shared video add the video
      // uplift as their own receipts, so voice minutes keep their keys.
      const videoPricing = videoUpliftPricing(facts.model, voice.pricing);
      const videoCost = videoPricing
        ? realtimeVoiceMinuteCreditMicros(videoPricing, deps.settings.creditMarginBpsOverride)
        : null;
      const videoMinutes = videoCost
        ? minutes
            .filter((minute) => minute.sharedVideo)
            .map((minute) => ({
              ...minute,
              key: `voice.realtime_video:${minute.connectionId}:${minute.minute}`,
            }))
        : [];
      const recorded = await existingUsageEventIdempotencyKeys(deps.db, {
        accountId: facts.accountId,
        workspaceId: facts.workspaceId,
        keys: [...minutes, ...videoMinutes].map((minute) => minute.key),
      });
      // Where the voice call ran, recorded on each minute's receipt.
      const processingRoute = realtimeVoiceRoute(facts.model, deps.settings);
      let debitedMicros = 0;
      const receipts = [
        ...minutes.map((minute) => ({
          ...minute,
          sourceId: `${minute.connectionId}:${minute.minute}`,
          cost,
          basis: "server_observed_started_minute",
        })),
        ...(videoCost
          ? videoMinutes.map((minute) => ({
              ...minute,
              sourceId: `${minute.connectionId}:${minute.minute}:video`,
              cost: videoCost,
              basis: "client_reported_video_started_minute",
            }))
          : []),
      ];
      for (const minute of receipts) {
        if (recorded.has(minute.key)) continue;
        debitedMicros += await withRlsContext(
          deps.db,
          { accountId: facts.accountId, workspaceId: facts.workspaceId },
          async (tx) => {
            const sourceId = minute.sourceId;
            const receipt = await recordUsageEvent(tx, {
              accountId: facts.accountId,
              workspaceId: facts.workspaceId,
              sessionId: facts.sessionId,
              eventType: "model.cost",
              quantity: minute.cost.creditCostMicros,
              unit: "usd_micros",
              sourceResourceType: REALTIME_VOICE_SOURCE_TYPE,
              sourceResourceId: sourceId,
              idempotencyKey: minute.key,
              occurredAt: minute.startsAt,
              initiator: { kind: "service", subjectId: "api:voice-realtime" },
              initiatorContext: { creditDebitAttribution: attribution },
              ...(processingRoute
                ? {
                    processingResidency: sideFeatureProcessingResidency(
                      deps.settings,
                      processingRoute,
                    ),
                  }
                : {}),
            });
            const amount = Number(receipt.quantity);
            if (amount <= 0) return 0;
            const debit = await applyCreditDebitAfterUse(tx, {
              accountId: facts.accountId,
              workspaceId: facts.workspaceId,
              type: REALTIME_VOICE_DEBIT_TYPE,
              amountMicros: amount,
              sourceType: REALTIME_VOICE_SOURCE_TYPE,
              sourceId,
              idempotencyKey: `credit:${REALTIME_VOICE_DEBIT_TYPE}:${sourceId}`,
              occurredAt: minute.startsAt,
              usage: VOICE_CREDIT_USAGE,
              metadata: {
                provider: voice.provider,
                model: facts.model,
                realtimeId: facts.realtimeId,
                connectionId: minute.connectionId,
                minute: minute.minute,
                basis: minute.basis,
                providerCostMicros: minute.cost.providerCostMicros,
                ...(attribution.kind === "unknown"
                  ? {}
                  : creditDebitAttributionMetadata(attribution)),
              },
            });
            return debit.debitedMicros;
          },
        );
      }
      const stop =
        facts.state === "active"
          ? await refusal({
              accountId: facts.accountId,
              workspaceId: facts.workspaceId,
              attribution,
              now,
            })
          : null;
      return { debitedMicros, stop };
    },
  };
}
