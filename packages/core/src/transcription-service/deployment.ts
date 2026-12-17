import {
  deploymentAzureEntraCredential,
  isLegacyBillingAccount,
  resolveVoiceInputProviderRegistry,
  sideFeatureProcessingResidency,
  sideFeatureRouteAllowed,
  voiceInputCreditBillingActive,
  type Settings,
  type SideFeatureProcessingResidency,
  type SideFeatureTarget,
} from "@opengeni/config";
import type { InferenceFeatureId } from "@opengeni/contracts";
import { sideFeatureRegionRestrictedError, type AwsCredentialProvider } from "@opengeni/runtime";
import {
  getWorkspace,
  isWorkspaceEuOnly,
  getWorkspaceProviderApiKeyConnectionMetadata,
  loadOrganizationModelProviderApiKey,
  loadWorkspaceProviderApiKey,
  organizationModelProviderConnectionActiveForWorkspace,
  type Database,
} from "@opengeni/db";
import {
  AzureEntraTokenError,
  createAzureEntraAccessTokenSource,
  sharedAzureEntraAccessTokenSource,
} from "@opengeni/network/azure-entra";
import {
  AZURE_SPEECH_PROVIDER_ID,
  createAzureSpeechRecordingTranscriptionProvider,
} from "../recording-transcription-azure";
import {
  AWS_TRANSCRIBE_MODEL,
  AWS_TRANSCRIBE_PROVIDER_ID,
  AWS_TRANSCRIBE_STREAMING_MODEL,
  awsTranscribeRegionKnown,
  createAwsTranscribeRecordingTranscriptionProvider,
} from "../recording-transcription-aws";
import {
  createElevenLabsRecordingTranscriptionProvider,
  createRecordingTranscriptionProviderRegistry,
  DEFAULT_RECORDING_LIVE_TRANSCRIPTION,
  DEFAULT_RECORDING_TRANSCRIPTION,
  findRecordingTranscriptionModel,
  RecordingTranscriptionError,
  type RecordingTranscriptionCredentials,
  type RecordingTranscriptionModelSpec,
  type RecordingTranscriptionProvider,
  type RecordingTranscriptionProviderRegistry,
} from "../recording-transcription";
import { createAzureOpenAiTranscriptionProvider } from "./providers/azure-openai";
import { createCodexSubscriptionTranscriptionProvider } from "./providers/codex-subscription";
import { createOpenAiTranscriptionProvider } from "./providers/openai";
import { createXaiSubscriptionTranscriptionProvider } from "./providers/xai-subscription";
import { assertSubscriptionTranscriptionAllowed } from "./providers/subscription-core";
import { TranscriptionServiceError } from "../transcription";

/** What a transcription is for. Each use has its own default model. */
export type SpeechToTextUse = "meeting" | "dictation";

export type SpeechToTextModelRef = { providerId: string; model: string };

/**
 * Every speech-to-text provider a deployment offers, for every use: the
 * models, who pays for each, the defaults and where each call's credential
 * comes from. The API and the worker both build it from settings.
 */
export type SpeechToTextDeployment = {
  /** Admission preserves subscription policy denials; readiness probes remain boolean. */
  assertEligible?(
    providerId: string,
    scope: { accountId?: string; workspaceId: string },
  ): Promise<void>;
  registry: RecordingTranscriptionProviderRegistry;
  /**
   * The provider ids in the deployment's order, which dictation tries in
   * turn when the workspace names none (OPENGENI_VOICE_INPUT_PROVIDER_ORDER,
   * then the recording providers).
   */
  order: readonly string[];
  /** One model for every use; workspaces cannot pick another. */
  pinned: SpeechToTextModelRef | null;
  /** The model new meeting transcripts use when a workspace names none. */
  meetingDefault: SpeechToTextModelRef;
  /**
   * The model a recorder streams to for the live transcript when a request
   * names none: the one OPENGENI_RECORDING_LIVE_TRANSCRIPTION names, else the
   * pinned provider's live model, else Amazon Transcribe streaming where the
   * deployment configured it, else ElevenLabs Scribe v2 Realtime. Null when
   * a pinned deployment offers none. With a pinned model, the live
   * transcript goes only to the pinned provider or this model.
   */
  liveDefault: SpeechToTextModelRef | null;
  /**
   * Whether the deployment places a text-only model's words on the audio
   * itself, so every model can serve meetings, not only those that time
   * their words.
   */
  wordAlignment: boolean;
  /**
   * The credential a call to this provider carries: the workspace's or its
   * organization's key for key providers, null for providers that hold or
   * resolve their own (deployment accounts, subscriptions). `missing` when a
   * key provider has no key for this workspace.
   */
  credentials(
    providerId: string,
    scope: { accountId: string; workspaceId: string },
  ): Promise<{ credentials: RecordingTranscriptionCredentials | null } | "missing">;
  /**
   * Whether the provider can serve this workspace now. Without a workspace,
   * whether the deployment offers it at all. The region check is for
   * `feature`'s route (meetings and dictation by default).
   */
  available(
    providerId: string,
    scope?: { accountId?: string; workspaceId: string; subjectId?: string },
    feature?: SpeechToTextRegionFeature,
  ): Promise<boolean>;
  /**
   * The side-feature route the provider sends audio over, by how the
   * deployment configured it; null for a provider it cannot place (never EU).
   */
  route(providerId: string): SideFeatureTarget | null;
  /** Where the provider's live-transcript clients connect; null when it has no live route (never EU). */
  liveRoute(providerId: string): SideFeatureTarget | null;
  /**
   * EU-only inference: whether this workspace may send audio to the provider.
   * Always true outside EU-only workspaces; under EU only for a provider whose
   * route has an EU residency record. `available` already includes this.
   * For `live_transcription` the route is the provider's live one: its client
   * connects to the provider directly, so the server never sees that audio.
   */
  regionAllowed(
    providerId: string,
    scope: { accountId?: string; workspaceId: string },
    feature?: SpeechToTextRegionFeature,
  ): Promise<boolean>;
  /** Throw `region_restricted` before any audio is sent when `regionAllowed` is false. */
  assertRegion(
    providerId: string,
    scope: { accountId?: string; workspaceId: string },
    feature: SpeechToTextRegionFeature,
  ): Promise<void>;
  /**
   * A model the deployment pays for that has no credit price while credits
   * are billed: it would run free, so it isn't served to this account.
   * Accounts on legacy billing (CloudGeni) keep it, as before credits.
   */
  unpriced(providerId: string, model: string, accountId: string | undefined): boolean;
};

export type SpeechToTextRegionFeature = Extract<
  InferenceFeatureId,
  "voice_input" | "meeting_transcription" | "live_transcription"
>;

export type SpeechToTextDeploymentOptions = {
  fetch?: typeof fetch;
  codexFetch?: typeof fetch;
  readTokenFile?: (path: string) => Promise<string>;
  /** Test seam for the Codex subscription's readiness probe. */
  probeCodex?: (scope?: {
    accountId?: string;
    workspaceId?: string;
    subjectId?: string;
  }) => boolean | Promise<boolean>;
  /** Extra or replacement providers, such as fakes in tests. */
  providers?: readonly RecordingTranscriptionProvider[];
  /** Test seam: the workspace's EU-only setting. */
  isEuOnly?: (scope: { accountId?: string; workspaceId: string }) => Promise<boolean>;
  /** Test seam: a workspace key lookup that needs no database. */
  loadWorkspaceKey?: (
    providerId: string,
    scope: { accountId: string; workspaceId: string },
  ) => Promise<string | null>;
  /** Test seam: the AWS identity Amazon Transcribe signs with. */
  awsCredentials?: AwsCredentialProvider;
};

/** Providers that run on the workspace's or organization's own key, by connection kind. */
const KEY_PROVIDER_CONNECTIONS: Record<string, "elevenlabs"> = { elevenlabs: "elevenlabs" };

export function createSpeechToTextDeployment(
  input: { settings: Settings; db?: Database | undefined },
  options: SpeechToTextDeploymentOptions = {},
): SpeechToTextDeployment {
  const { settings, db } = input;
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  const providers: RecordingTranscriptionProvider[] = [];
  const order: string[] = [];
  // Each provider's route, from the kind of account the deployment set up
  // for it (never from its id or name).
  const routes = new Map<string, SideFeatureTarget>();
  // Where a provider's live-transcript clients connect, for providers that
  // offer one; a provider without an entry never runs a live transcript under EU.
  const liveRoutes = new Map<string, SideFeatureTarget>();
  const add = (
    provider: RecordingTranscriptionProvider,
    route: SideFeatureTarget,
    liveRoute?: SideFeatureTarget,
  ) => {
    if (providers.some((existing) => existing.id === provider.id)) return;
    providers.push(provider);
    order.push(provider.id);
    routes.set(provider.id, route);
    if (liveRoute) liveRoutes.set(provider.id, liveRoute);
  };
  const azure = azureSpeechAccount(settings, options);
  const entraToken = deploymentEntraAccessToken(settings, options);
  const azureSpeechTarget: SideFeatureTarget = {
    route: "transcription.azure-speech",
    endpoint: settings.recordingAzureSpeechEndpoint,
  };
  const elevenLabs = createElevenLabsRecordingTranscriptionProvider(fetchOption);
  const awsRegion = settings.awsTranscribeRegion;
  const aws = awsRegion
    ? createAwsTranscribeRecordingTranscriptionProvider({
        region: awsRegion,
        ...(settings.awsTranscribeLanguageOptions
          ? {
              languageOptions: settings.awsTranscribeLanguageOptions
                .split(",")
                .map((locale) => locale.trim()),
            }
          : {}),
        ...(options.awsCredentials ? { credentials: options.awsCredentials } : {}),
        ...fetchOption,
      })
    : null;
  const awsTarget: SideFeatureTarget = {
    route: "transcription.aws-transcribe",
    endpoint: awsRegion ? `https://transcribe.${awsRegion}.amazonaws.com` : null,
  };
  // Its clients stream to the region's own streaming endpoint.
  const awsLiveTarget: SideFeatureTarget = {
    route: "transcription.aws-transcribe-streaming",
    endpoint: awsRegion ? `https://transcribestreaming.${awsRegion}.amazonaws.com` : null,
  };
  const voiceConfigs = resolveVoiceInputProviderRegistry(settings);
  // The order may name the recording providers too; they keep that place.
  const named = settings.voiceInputProviderOrder.split(",").map((part) => part.trim());
  const position = (id: string) => {
    const index = named.indexOf(id);
    return index < 0 ? Number.POSITIVE_INFINITY : index;
  };
  const azurePosition = Math.min(position("azure-speech"), position("azure-mai"));
  const awsPosition = position(AWS_TRANSCRIBE_PROVIDER_ID);
  const elevenLabsPosition = position("elevenlabs");
  const placeNamedRecordingProviders = (before: number) => {
    if (azure && azurePosition < before) add(azure, azureSpeechTarget);
    if (aws && awsPosition < before) add(aws, awsTarget, awsLiveTarget);
    if (elevenLabsPosition < before) add(elevenLabs, "transcription.elevenlabs");
  };
  for (const config of voiceConfigs) {
    placeNamedRecordingProviders(config.kind === "azure-mai" ? azurePosition : position(config.id));
    switch (config.kind) {
      case "openai":
        add(
          createOpenAiTranscriptionProvider({ ...config, ...fetchOption }),
          "transcription.openai",
        );
        liveRoutes.set(config.id, "transcription.openai-realtime");
        break;
      case "azure-openai":
        add(
          createAzureOpenAiTranscriptionProvider({
            ...config,
            accessToken: config.apiKey || config.adToken ? null : entraToken,
            ...fetchOption,
          }),
          {
            route: "transcription.azure-openai",
            endpoint: config.endpoint,
            deployment: config.deployment,
          },
        );
        liveRoutes.set(config.id, {
          route: "transcription.azure-openai-realtime",
          endpoint: config.endpoint,
          deployment: config.deployment,
        });
        break;
      case "azure-mai":
        // The voice input's MAI account and the recordings' Speech account
        // are one provider; the recordings' account wins when both are set.
        add(
          azure ??
            createAzureSpeechRecordingTranscriptionProvider({
              endpoint: config.endpoint,
              apiVersion: config.apiVersion,
              creditPricing: config.pricing ?? null,
              credentials: async () => ({ apiKey: config.apiKey }),
              ...fetchOption,
            }),
          azure
            ? azureSpeechTarget
            : { route: "transcription.azure-speech", endpoint: config.endpoint },
        );
        break;
      case "codex-subscription":
        if (!db) break;
        add(
          createCodexSubscriptionTranscriptionProvider({
            settings,
            db,
            ...(options.codexFetch ? { fetch: options.codexFetch } : {}),
            ...(options.probeCodex ? { probe: options.probeCodex } : {}),
          }),
          "transcription.codex-subscription",
        );
        break;
      case "supergrok-subscription":
        if (!db) break;
        add(
          createXaiSubscriptionTranscriptionProvider({ settings, db, ...fetchOption }),
          "transcription.supergrok-subscription",
        );
        break;
    }
  }
  const recordingProviders: [
    number,
    RecordingTranscriptionProvider | null,
    SideFeatureTarget,
    SideFeatureTarget?,
  ][] = [
    [azurePosition, azure, azureSpeechTarget],
    [awsPosition, aws, awsTarget, awsLiveTarget],
    [elevenLabsPosition, elevenLabs, "transcription.elevenlabs"],
  ];
  for (const [, provider, route, liveRoute] of recordingProviders.sort((a, b) =>
    a[0] === b[0] ? 0 : a[0] - b[0],
  )) {
    if (provider) add(provider, route, liveRoute);
  }
  for (const provider of options.providers ?? []) {
    const index = providers.findIndex((existing) => existing.id === provider.id);
    // A replacement keeps no route: it is not the account configured here.
    routes.delete(provider.id);
    liveRoutes.delete(provider.id);
    if (index >= 0) providers[index] = provider;
    else {
      providers.push(provider);
      order.push(provider.id);
    }
  }
  const registry = createRecordingTranscriptionProviderRegistry(providers);
  const pinned = modelRef(settings.speechToTextPinned);
  const configuredDefault = modelRef(settings.recordingTranscriptionDefault);
  // The deployment's own speech accounts, in a fixed order, supply the
  // defaults: the first offering a recording model, and the first offering
  // a live one. Amazon Transcribe counts only where its APIs are known to
  // be offered; elsewhere it stays selectable and pinnable. While credits
  // are billed, a live model with no credit price isn't served, so it isn't
  // the default either.
  const deploymentDefaults: {
    offered: boolean;
    meeting: SpeechToTextModelRef | null;
    live: SpeechToTextModelRef | null;
  }[] = [
    {
      offered: registry.has(AZURE_SPEECH_PROVIDER_ID),
      meeting: { providerId: AZURE_SPEECH_PROVIDER_ID, model: "MAI-Transcribe-2" },
      live: null,
    },
    {
      offered: Boolean(
        aws &&
        awsRegion &&
        awsTranscribeRegionKnown(awsRegion) &&
        registry.has(AWS_TRANSCRIBE_PROVIDER_ID),
      ),
      meeting: { providerId: AWS_TRANSCRIBE_PROVIDER_ID, model: AWS_TRANSCRIBE_MODEL },
      live: { providerId: AWS_TRANSCRIBE_PROVIDER_ID, model: AWS_TRANSCRIBE_STREAMING_MODEL },
    },
  ];
  const servedLive = (ref: SpeechToTextModelRef) =>
    !voiceInputCreditBillingActive(settings) ||
    Boolean(
      findRecordingTranscriptionModel(registry, ref.providerId, ref.model, "live")?.spec
        .creditPricing,
    );
  const meetingDefault =
    pinned ??
    configuredDefault ??
    deploymentDefaults.find((entry) => entry.offered && entry.meeting)?.meeting ??
    DEFAULT_RECORDING_TRANSCRIPTION;
  if (pinned && !findRecordingTranscriptionModel(registry, pinned.providerId, pinned.model)) {
    throw new Error(
      `OPENGENI_SPEECH_TO_TEXT_PINNED names ${pinned.providerId}/${pinned.model}, which this deployment does not offer`,
    );
  }
  const configuredLive = modelRef(settings.recordingLiveTranscription);
  if (
    configuredLive &&
    !findRecordingTranscriptionModel(
      registry,
      configuredLive.providerId,
      configuredLive.model,
      "live",
    )
  ) {
    throw new Error(
      `OPENGENI_RECORDING_LIVE_TRANSCRIPTION names ${configuredLive.providerId}/${configuredLive.model}, which this deployment does not offer for the live transcript`,
    );
  }
  const pinnedLive = pinned
    ? registry.get(pinned.providerId)?.models.find((spec) => spec.capabilities.live)
    : undefined;
  const liveDefault =
    configuredLive ??
    (pinned
      ? pinnedLive
        ? { providerId: pinned.providerId, model: pinnedLive.model }
        : null
      : (deploymentDefaults.find((entry) => entry.offered && entry.live && servedLive(entry.live))
          ?.live ?? DEFAULT_RECORDING_LIVE_TRANSCRIPTION));
  const loadWorkspaceKey =
    options.loadWorkspaceKey ??
    (async (providerId: string, scope: { accountId: string; workspaceId: string }) => {
      const kind = KEY_PROVIDER_CONNECTIONS[providerId];
      if (!kind || !db) return null;
      return (
        (await loadWorkspaceProviderApiKey(db, settings, scope.workspaceId, kind)) ??
        (await loadOrganizationModelProviderApiKey(db, settings, {
          ...scope,
          providerKind: kind,
        }))
      );
    });
  const readWorkspaceEuOnly =
    options.isEuOnly ??
    (async (scope: { accountId?: string; workspaceId: string }) => {
      // Without a database the setting cannot be read: fail closed.
      if (!db) return true;
      const accountId = scope.accountId ?? (await getWorkspace(db, scope.workspaceId))?.accountId;
      // A workspace that cannot be placed is treated as EU-only: fail closed.
      if (!accountId) return true;
      return await isWorkspaceEuOnly(db, { accountId, workspaceId: scope.workspaceId });
    });
  // Concurrent checks for one workspace (every provider of a picker) share
  // one read; nothing is kept once it settles, so a changed setting applies
  // to the next call.
  const inFlightEuOnly = new Map<string, Promise<boolean>>();
  const workspaceEuOnly = (scope: { accountId?: string; workspaceId: string }) => {
    const key = `${scope.accountId ?? ""}:${scope.workspaceId}`;
    const pending = inFlightEuOnly.get(key);
    if (pending) return pending;
    const read = readWorkspaceEuOnly(scope).finally(() => inFlightEuOnly.delete(key));
    inFlightEuOnly.set(key, read);
    return read;
  };
  const regionAllowed = async (
    providerId: string,
    scope: { accountId?: string; workspaceId: string },
    feature?: SpeechToTextRegionFeature,
  ): Promise<boolean> => {
    if (settings.requiredModelGeography !== "eu" && !(await workspaceEuOnly(scope))) return true;
    const route =
      feature === "live_transcription" ? liveRoutes.get(providerId) : routes.get(providerId);
    return (
      route !== undefined &&
      sideFeatureRouteAllowed({ ...settings, requiredModelGeography: "eu" }, route)
    );
  };
  const assertEligible = async (
    providerId: string,
    scope: { accountId?: string; workspaceId: string },
  ) => {
    if (registry.get(providerId)?.funding !== "workspace_subscription" || !db) return;
    const accountId = scope.accountId ?? (await getWorkspace(db, scope.workspaceId))?.accountId;
    if (accountId) await assertSubscriptionTranscriptionAllowed({ db, settings, accountId });
  };
  return {
    registry,
    assertEligible,
    order,
    pinned,
    meetingDefault,
    liveDefault,
    wordAlignment: settings.recordingWordAlignment,
    unpriced(providerId, model, accountId) {
      const provider = registry.get(providerId);
      if (provider?.funding !== "deployment" || !voiceInputCreditBillingActive(settings)) {
        return false;
      }
      if (accountId !== undefined && isLegacyBillingAccount(settings, accountId)) return false;
      return !provider.models.find((spec) => spec.model === model)?.creditPricing;
    },
    async credentials(providerId, scope) {
      const provider = registry.get(providerId);
      if (!provider) return "missing";
      if (provider.funding !== "workspace_key") return { credentials: null };
      const apiKey = await loadWorkspaceKey(providerId, scope);
      return apiKey ? { credentials: { apiKey } } : "missing";
    },
    route: (providerId) => routes.get(providerId) ?? null,
    liveRoute: (providerId) => liveRoutes.get(providerId) ?? null,
    regionAllowed,
    async assertRegion(providerId, scope, feature) {
      if (!(await regionAllowed(providerId, scope, feature))) {
        throw sideFeatureRegionRestrictedError(feature);
      }
    },
    async available(providerId, scope, feature) {
      const provider = registry.get(providerId);
      if (!provider) return false;
      try {
        if (scope && !(await regionAllowed(providerId, scope, feature))) return false;
        let providerScope = scope;
        if (provider.funding === "workspace_subscription" && scope && !scope.accountId && db) {
          const accountId = (await getWorkspace(db, scope.workspaceId))?.accountId;
          if (!accountId) return false;
          providerScope = { ...scope, accountId };
        }
        if (providerScope) await assertEligible(providerId, providerScope);
        if (provider.funding === "workspace_key") {
          if (!scope) return true;
          const kind = KEY_PROVIDER_CONNECTIONS[providerId];
          if (options.loadWorkspaceKey || !kind || !db) {
            const accountId = scope.accountId;
            return accountId
              ? (await loadWorkspaceKey(providerId, {
                  accountId,
                  workspaceId: scope.workspaceId,
                })) !== null
              : false;
          }
          // A caller without the account still finds the organization's key.
          const accountId =
            scope.accountId ?? (await getWorkspace(db, scope.workspaceId))?.accountId;
          const [own, organization] = await Promise.all([
            getWorkspaceProviderApiKeyConnectionMetadata(db, scope.workspaceId, kind),
            accountId
              ? organizationModelProviderConnectionActiveForWorkspace(db, {
                  accountId,
                  workspaceId: scope.workspaceId,
                  providerKind: kind,
                })
              : Promise.resolve(false),
          ]);
          return own !== null || organization;
        }
        return provider.available ? await provider.available(providerScope) : true;
      } catch {
        // A failing readiness probe means the provider is not ready; it
        // never fails the caller.
        return false;
      }
    },
  };
}

/** The recordings' Azure Speech account, signed in with its key or Microsoft Entra ID. */
function azureSpeechAccount(
  settings: Settings,
  options: SpeechToTextDeploymentOptions,
): RecordingTranscriptionProvider | null {
  const endpoint = settings.recordingAzureSpeechEndpoint;
  if (!endpoint) return null;
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  const apiKey = settings.recordingAzureSpeechApiKey;
  let credentials: (() => Promise<RecordingTranscriptionCredentials>) | null = null;
  if (apiKey) {
    credentials = async () => ({ apiKey });
  } else {
    const token = deploymentEntraAccessToken(settings, options);
    if (token) credentials = async () => ({ accessToken: await token() });
  }
  if (!credentials) return null;
  // A voice input MAI price, where set, prices this account's calls in
  // credits. Without one, meetings on it aren't admitted while credits are
  // billed (recording routes), except for legacy billing accounts.
  const voiceMai = resolveVoiceInputProviderRegistry(settings).find(
    (config) => config.kind === "azure-mai",
  );
  return createAzureSpeechRecordingTranscriptionProvider({
    endpoint,
    credentials,
    creditPricing: voiceMai?.kind === "azure-mai" ? (voiceMai.pricing ?? null) : null,
    ...fetchOption,
  });
}

/**
 * A Microsoft Entra ID token from the deployment's one identity, for the Azure
 * AI accounts it calls without a key. Every caller shares its tokens; tests
 * inject their own fetch or token file.
 */
function deploymentEntraAccessToken(
  settings: Settings,
  options: SpeechToTextDeploymentOptions,
): (() => Promise<string>) | null {
  const identity = deploymentAzureEntraCredential(settings);
  if (!identity) return null;
  const token =
    options.fetch || options.readTokenFile
      ? createAzureEntraAccessTokenSource(identity, {
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.readTokenFile ? { readTokenFile: options.readTokenFile } : {}),
        })
      : sharedAzureEntraAccessTokenSource(identity);
  return async () => {
    try {
      return await token();
    } catch (error) {
      if (!(error instanceof AzureEntraTokenError)) throw error;
      throw new RecordingTranscriptionError(
        error.message,
        error.reason === "network"
          ? "network"
          : error.reason === "unavailable"
            ? "unavailable"
            : "unauthorized",
        error.retryable,
      );
    }
  };
}

/**
 * Whether a model can transcribe meetings here: a meeting places every word
 * in time, which the model does itself or, when the deployment aligns words,
 * the worker does from the model's text.
 */
export function speechToTextServesMeetings(
  deployment: Pick<SpeechToTextDeployment, "wordAlignment">,
  spec: Pick<RecordingTranscriptionModelSpec, "capabilities">,
): boolean {
  return spec.capabilities.wordTimestamps || deployment.wordAlignment;
}

function modelRef(value: string | undefined | null): SpeechToTextModelRef | null {
  const [providerId, model] = value?.split("/") ?? [];
  return providerId && model ? { providerId, model } : null;
}

/**
 * The model a use runs: the deployment's pin, else what the request or the
 * workspace names, else the use's default (null for dictation, which then
 * tries the deployment's providers in order).
 */
export function speechToTextModelFor(
  deployment: SpeechToTextDeployment,
  use: SpeechToTextUse,
  named: SpeechToTextModelRef | null | undefined,
): SpeechToTextModelRef | null {
  if (deployment.pinned) return deployment.pinned;
  if (named) return named;
  return use === "meeting" ? deployment.meetingDefault : null;
}

/**
 * The model a workspace's meeting runs: the deployment's pin, else what the
 * request or the workspace names, else the deployment's meeting default when
 * this workspace can use it, else the first model in the deployment's order
 * that serves meetings and that this workspace can use. A workspace signed in
 * to a subscription, or holding its own key, transcribes with it without
 * picking it first. A deployment-paid model with no credit price isn't usable
 * while credits are billed (`unpriced`), so the choice moves on to one that
 * can run, priced deployment models included. Past the default, a usable model
 * that places its own words in time comes before one that returns only text,
 * when both are paid the same way (by the deployment, or by the workspace
 * through its subscription or key), so the payer never moves onto credits for
 * speed: placing a text-only model's words runs on the worker's CPU at about
 * half the audio's length, so an hour-long meeting took over half an hour
 * where a timed model takes minutes. When none is usable it is still the
 * default, so the failure names the provider to connect.
 */
export async function meetingModelFor(
  deployment: SpeechToTextDeployment,
  named: SpeechToTextModelRef | null | undefined,
  scope: { accountId?: string; workspaceId: string; subjectId?: string },
  namedIsSavedDefault = false,
): Promise<SpeechToTextModelRef> {
  if (deployment.pinned) {
    await deployment.assertEligible?.(deployment.pinned.providerId, scope);
    return deployment.pinned;
  }
  if (named) {
    try {
      await deployment.assertEligible?.(named.providerId, scope);
      return named;
    } catch (error) {
      if (
        !namedIsSavedDefault ||
        !(error instanceof TranscriptionServiceError) ||
        !error.subscriptionCode
      )
        throw error;
      // A saved subscription preference is not an explicit request to use it.
    }
  }
  const fallback = deployment.meetingDefault;
  const candidates: SpeechToTextModelRef[] = [fallback];
  for (const providerId of deployment.order) {
    const provider = deployment.registry.get(providerId);
    const spec = provider?.models.find(
      (candidate) =>
        candidate.capabilities.batch && speechToTextServesMeetings(deployment, candidate),
    );
    if (spec) candidates.push({ providerId, model: spec.model });
  }
  const checked = new Map<string, Promise<boolean>>();
  const usable = async (candidate: SpeechToTextModelRef) => {
    const found = findRecordingTranscriptionModel(
      deployment.registry,
      candidate.providerId,
      candidate.model,
    );
    if (!found) return null;
    if (deployment.unpriced(candidate.providerId, candidate.model, scope.accountId)) return null;
    let available = checked.get(candidate.providerId);
    if (!available) {
      available = deployment.available(candidate.providerId, scope).catch(() => false);
      checked.set(candidate.providerId, available);
    }
    return (await available) ? found : null;
  };
  // The deployment's default first, as its operator set it.
  if (await usable(fallback)) return fallback;
  // Then the first usable one in order, unless it returns only text and a
  // model paid the same way (by the deployment, or not) times its words.
  const rest = candidates.slice(1);
  for (const [index, candidate] of rest.entries()) {
    const found = await usable(candidate);
    if (!found) continue;
    if (found.spec.capabilities.wordTimestamps) return candidate;
    const deploymentPaid = found.provider.funding === "deployment";
    for (const other of rest.slice(index + 1)) {
      const timed = await usable(other);
      if (
        timed?.spec.capabilities.wordTimestamps &&
        (timed.provider.funding === "deployment") === deploymentPaid
      ) {
        return other;
      }
    }
    return candidate;
  }
  await deployment.assertEligible?.(fallback.providerId, scope);
  return fallback;
}

/** Where a speech-to-text call ran: its route's claim, unknown without a route. */
export function speechToTextProcessingResidency(
  settings: Settings,
  route: SideFeatureTarget | null,
): SideFeatureProcessingResidency {
  return route
    ? sideFeatureProcessingResidency(settings, route)
    : { geography: "unknown", deploymentType: "provider_default", regions: [] };
}

/**
 * The first meeting model this workspace can use that the deployment doesn't
 * pay for (a connected subscription or the workspace's own key), in provider
 * order, one that places its own words in time first (meetingModelFor). A
 * meeting whose automatic model is refused for credits runs this one instead,
 * since it costs the payer nothing. Null on a pinned deployment, which sends
 * audio to no other model, and when none is usable.
 */
export async function meetingModelWithoutCreditsFor(
  deployment: SpeechToTextDeployment,
  scope: { accountId?: string; workspaceId: string; subjectId?: string },
): Promise<SpeechToTextModelRef | null> {
  if (deployment.pinned) return null;
  const checked = new Map<string, Promise<boolean>>();
  for (const timedOnly of [true, false]) {
    for (const providerId of deployment.order) {
      const provider = deployment.registry.get(providerId);
      if (!provider || provider.funding === "deployment") continue;
      const spec = provider.models.find(
        (candidate) =>
          candidate.capabilities.batch && speechToTextServesMeetings(deployment, candidate),
      );
      if (!spec || (timedOnly && !spec.capabilities.wordTimestamps)) continue;
      let available = checked.get(providerId);
      if (!available) {
        available = deployment.available(providerId, scope).catch(() => false);
        checked.set(providerId, available);
      }
      if (await available) return { providerId, model: spec.model };
    }
  }
  return null;
}
