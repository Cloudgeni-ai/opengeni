import { describe, expect, spyOn, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import { INFERENCE_FEATURE_IDS } from "@opengeni/contracts";
import * as db from "@opengeni/db";
import type { Database } from "@opengeni/db";
import { InferenceRegionRestrictedError } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import {
  createRealtimeVoiceBilling,
  inferenceFeatureAvailability,
  prepareKnowledgeSave,
  realtimeVoiceRegionAllowed,
  realtimeVoiceRoute,
  sideFeatureAllowedForWorkspace,
  searchKnowledgeEntries,
  sideFeatureRouteUnavailableReason,
} from "../src";
import {
  createSpeechToTextDeployment,
  createTranscriptionService,
  speechToTextProcessingResidency,
} from "../src/transcription-service";

function declaration(
  deploymentType: "self_hosted" | "azure_data_zone" | "provider_default",
  region: string,
) {
  return {
    geography: "eu",
    deploymentType,
    regions: [region],
    evidence: {
      source: "operator_declaration",
      reference: "Operator-declared EU deployment",
      verifiedAt: "2026-10-26",
    },
  } as const;
}

/**
 * Operator declarations, each for the one endpoint (and, for an Azure
 * deployment route, the one deployment) a route sends to.
 */
const declare = (
  routes: Record<
    string,
    [endpoint: string, ReturnType<typeof declaration>, deployment?: string | undefined]
  >,
) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(routes).map(([route, [endpoint, residency, deployment]]) => [
        route,
        { endpoint, ...(deployment ? { deployment } : {}), residency },
      ]),
    ),
  );

const EMBEDDINGS = "https://embed.example.openai.azure.com";

const scope = { accountId: "account", workspaceId: "workspace" };
const database = {} as Database;

describe("live voice under EU-only inference", () => {
  const azureLive = {
    azureLiveEndpoint: "https://voice.example.test",
    azureLiveApiKey: "key",
    vercelAiGatewayApiKey: "gateway-key",
  } satisfies Partial<Settings>;
  const gatewayModel = "opengeni-gateway/openai/gpt-realtime-mini";
  const azureModel = "opengeni-azure/gpt-live-1";

  test("each model's route comes from the deployment's own tables", () => {
    const settings = testSettings(azureLive);
    expect(realtimeVoiceRoute(azureModel, settings)).toEqual({
      route: "realtime_voice.azure_live",
      endpoint: azureLive.azureLiveEndpoint,
      deployment: "gpt-live-1",
    });
    expect(realtimeVoiceRoute(gatewayModel, settings)).toBe("realtime_voice.ai_gateway");
    expect(realtimeVoiceRoute("unknown/eu-voice", settings)).toBeNull();
    const eu = testSettings({ requiredModelGeography: "eu" });
    expect(realtimeVoiceRegionAllowed(eu, "unknown/eu-voice")).toBe(false);
    expect(realtimeVoiceRegionAllowed(testSettings(), gatewayModel)).toBe(true);
  });

  test("an Azure Live declaration for another endpoint does not admit this one", () => {
    const eu = testSettings({
      ...azureLive,
      requiredModelGeography: "eu",
      sideFeatureResidencyJson: declare({
        "realtime_voice.azure_live": [
          "https://other-voice.example.test",
          declaration("azure_data_zone", "swedencentral"),
          "gpt-live-1",
        ],
      }),
    });
    expect(realtimeVoiceRegionAllowed(eu, azureModel)).toBe(false);
  });

  test("an Azure Live declaration for another deployment on the same resource does not admit this one", () => {
    // One Azure resource can hold an EU Data Zone and a global deployment;
    // the declaration covers only the deployment the live session names.
    const declaredFor = (deployment: string) =>
      testSettings({
        ...azureLive,
        azureLiveDeployment: "gpt-live-global",
        requiredModelGeography: "eu",
        sideFeatureResidencyJson: declare({
          "realtime_voice.azure_live": [
            azureLive.azureLiveEndpoint,
            declaration("azure_data_zone", "swedencentral"),
            deployment,
          ],
        }),
      });
    expect(realtimeVoiceRegionAllowed(declaredFor("gpt-live-eu"), azureModel)).toBe(false);
    expect(
      inferenceFeatureAvailability(declaredFor("gpt-live-eu")).find(
        (f) => f.id === "realtime_voice",
      ),
    ).toEqual({ id: "realtime_voice", available: false, unavailableReason: "region_restricted" });
    expect(realtimeVoiceRegionAllowed(declaredFor("gpt-live-global"), azureModel)).toBe(true);
  });

  test("each version's Azure deployment has its own declaration", () => {
    const model12 = "opengeni-azure/gpt-live-1.2";
    const sideFeatureResidencyJson = declare({
      "realtime_voice.azure_live": [
        azureLive.azureLiveEndpoint,
        declaration("azure_data_zone", "swedencentral"),
        "live-1",
      ],
    });
    const settings = testSettings({
      ...azureLive,
      azureLiveDeployment: "live-1",
      azureLive12Deployment: "live-12",
      requiredModelGeography: "eu",
      sideFeatureResidencyJson,
    });
    expect(realtimeVoiceRoute(model12, settings)).toEqual({
      route: "realtime_voice.azure_live_1_2",
      endpoint: azureLive.azureLiveEndpoint,
      deployment: "live-12",
    });
    expect(realtimeVoiceRegionAllowed(settings, azureModel)).toBe(true);
    expect(realtimeVoiceRegionAllowed(settings, model12)).toBe(false);
    // A declaration naming the 1.2 deployment under version 1's route says
    // nothing about 1.2.
    const only12 = testSettings({
      ...azureLive,
      azureLive12Deployment: "live-1",
      requiredModelGeography: "eu",
      sideFeatureResidencyJson,
    });
    expect(realtimeVoiceRegionAllowed(only12, model12)).toBe(false);
    const declared12 = {
      ...only12,
      sideFeatureResidencyJson: declare({
        "realtime_voice.azure_live_1_2": [
          azureLive.azureLiveEndpoint,
          declaration("azure_data_zone", "swedencentral"),
          "live-1",
        ],
      }),
    };
    expect(realtimeVoiceRegionAllowed(declared12, model12)).toBe(true);
    const voice = (candidate: Settings) =>
      inferenceFeatureAvailability(candidate).find((feature) => feature.id === "realtime_voice");
    expect(voice(declared12)?.available).toBe(true);
    // Declared, but nothing to sign in with: not set up, so not available.
    expect(voice({ ...declared12, azureLiveApiKey: undefined })?.available).toBe(false);
  });

  test("admission refuses a non-EU model in an EU-only workspace before any connection", async () => {
    const settings = testSettings({
      ...azureLive,
      billingMode: "disabled",
      usageLimitsMode: "none",
    });
    const live = createRealtimeVoiceBilling({
      db: database,
      settings,
      isEuOnly: async () => true,
    });
    for (const model of [gatewayModel, azureModel]) {
      const admitted = live.admit({
        ...scope,
        model: model as never,
        attribution: { kind: "human", initiatingHumanSubjectId: "user:a" } as never,
      });
      await expect(admitted).rejects.toBeInstanceOf(InferenceRegionRestrictedError);
      await expect(admitted).rejects.toMatchObject({ code: "region_restricted" });
    }
  });

  test("a declared-EU Azure Live deployment is admitted; outside EU nothing changes", async () => {
    const declared = testSettings({
      ...azureLive,
      billingMode: "disabled",
      usageLimitsMode: "none",
      sideFeatureResidencyJson: declare({
        "realtime_voice.azure_live": [
          azureLive.azureLiveEndpoint,
          declaration("azure_data_zone", "swedencentral"),
          "gpt-live-1",
        ],
      }),
    });
    const attribution = { kind: "human", initiatingHumanSubjectId: "user:a" } as never;
    const eu = createRealtimeVoiceBilling({
      db: database,
      settings: declared,
      isEuOnly: async () => true,
    });
    await eu.admit({ ...scope, model: azureModel as never, attribution });
    await expect(
      eu.admit({ ...scope, model: gatewayModel as never, attribution }),
    ).rejects.toBeInstanceOf(InferenceRegionRestrictedError);
    const open = createRealtimeVoiceBilling({
      db: database,
      settings: declared,
      isEuOnly: async () => false,
    });
    await open.admit({ ...scope, model: gatewayModel as never, attribution });
  });
});

describe("speech to text under EU-only inference", () => {
  const azureSpeech = {
    recordingAzureSpeechEndpoint: "https://speech.example.cognitiveservices.azure.com",
    recordingAzureSpeechApiKey: "key",
    voiceInputProviderOrder: "openai,azure-speech",
  } satisfies Partial<Settings>;
  const request = {
    ...scope,
    subjectId: "subject",
    requestId: "request",
    audio: new Uint8Array([1, 2, 3]),
    mimeType: "audio/webm",
  };

  function recordingFetch() {
    const calls: string[] = [];
    const impl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    return { calls, impl };
  }

  test("only a provider whose route is declared EU serves an EU-only workspace", async () => {
    const settings = testSettings({
      ...azureSpeech,
      sideFeatureResidencyJson: declare({
        "transcription.azure-speech": [
          azureSpeech.recordingAzureSpeechEndpoint,
          declaration("azure_data_zone", "swedencentral"),
        ],
      }),
    });
    const deployment = createSpeechToTextDeployment({ settings }, { isEuOnly: async () => true });
    expect(deployment.route("openai")).toBe("transcription.openai");
    expect(deployment.route("azure-speech")).toEqual({
      route: "transcription.azure-speech",
      endpoint: azureSpeech.recordingAzureSpeechEndpoint,
    });
    expect(await deployment.regionAllowed("openai", scope)).toBe(false);
    expect(await deployment.regionAllowed("azure-speech", scope)).toBe(true);
    expect(await deployment.available("openai", scope)).toBe(false);
    expect(await deployment.available("azure-speech", scope)).toBe(true);
    await expect(deployment.assertRegion("openai", scope, "voice_input")).rejects.toBeInstanceOf(
      InferenceRegionRestrictedError,
    );
    const service = createTranscriptionService({ settings, db: {} as never, deployment });
    // The fallback order never reaches the non-EU provider.
    expect(await service.selectProvider?.({ ...scope, preferredProvider: "openai" })).toBe(
      "azure-speech",
    );
    expect(speechToTextProcessingResidency(settings, deployment.route("azure-speech"))).toEqual({
      geography: "eu",
      deploymentType: "azure_data_zone",
      regions: ["swedencentral"],
    });
  });

  test("Amazon Transcribe serves an EU-only workspace where its regional endpoints are declared EU", async () => {
    const awsTranscribe = { awsTranscribeRegion: "eu-west-1" } satisfies Partial<Settings>;
    const undeclared = createSpeechToTextDeployment(
      { settings: testSettings(awsTranscribe) },
      { isEuOnly: async () => true },
    );
    expect(undeclared.route("aws-transcribe")).toEqual({
      route: "transcription.aws-transcribe",
      endpoint: "https://transcribe.eu-west-1.amazonaws.com",
    });
    expect(undeclared.liveRoute("aws-transcribe")).toEqual({
      route: "transcription.aws-transcribe-streaming",
      endpoint: "https://transcribestreaming.eu-west-1.amazonaws.com",
    });
    expect(await undeclared.regionAllowed("aws-transcribe", scope)).toBe(false);
    // Batch and streaming are declared one by one.
    const settings = testSettings({
      ...awsTranscribe,
      sideFeatureResidencyJson: declare({
        "transcription.aws-transcribe": [
          "https://transcribe.eu-west-1.amazonaws.com",
          declaration("provider_default", "eu-west-1"),
        ],
      }),
    });
    const deployment = createSpeechToTextDeployment({ settings }, { isEuOnly: async () => true });
    expect(await deployment.regionAllowed("aws-transcribe", scope)).toBe(true);
    expect(await deployment.regionAllowed("aws-transcribe", scope, "live_transcription")).toBe(
      false,
    );
    expect(speechToTextProcessingResidency(settings, deployment.route("aws-transcribe"))).toEqual({
      geography: "eu",
      deploymentType: "provider_default",
      regions: ["eu-west-1"],
    });
  });

  test("with no EU provider dictation is refused and no audio is sent", async () => {
    const settings = testSettings(azureSpeech);
    const fake = recordingFetch();
    const deployment = createSpeechToTextDeployment(
      { settings },
      { isEuOnly: async () => true, fetch: fake.impl },
    );
    const service = createTranscriptionService({ settings, db: {} as never, deployment });
    await expect(service.transcribe(request)).rejects.toBeInstanceOf(
      InferenceRegionRestrictedError,
    );
    await expect(service.transcribe({ ...request, providerId: "openai" })).rejects.toBeInstanceOf(
      InferenceRegionRestrictedError,
    );
    expect(fake.calls).toEqual([]);
  });

  test("outside EU every provider stays available", async () => {
    const deployment = createSpeechToTextDeployment(
      { settings: testSettings(azureSpeech) },
      { isEuOnly: async () => false },
    );
    expect(await deployment.regionAllowed("openai", scope)).toBe(true);
    expect(await deployment.available("openai", scope)).toBe(true);
  });

  test("a declaration for another Azure Speech resource does not admit this one", async () => {
    const settings = testSettings({
      ...azureSpeech,
      sideFeatureResidencyJson: declare({
        "transcription.azure-speech": [
          "https://other.cognitiveservices.azure.com",
          declaration("azure_data_zone", "swedencentral"),
        ],
      }),
    });
    const deployment = createSpeechToTextDeployment({ settings }, { isEuOnly: async () => true });
    expect(await deployment.regionAllowed("azure-speech", scope)).toBe(false);
  });

  test("without a database the EU-only setting cannot be read, so every route is held to EU", async () => {
    const deployment = createSpeechToTextDeployment({ settings: testSettings(azureSpeech) });
    expect(await deployment.regionAllowed("openai", scope)).toBe(false);
  });

  describe("live transcripts, whose clients connect to the provider directly", () => {
    const AZURE_OPENAI = "https://ai.example.cognitiveservices.azure.com/";
    const azureOpenAi = {
      voiceInputProviderOrder: "openai,azure-openai",
      voiceInputOpenaiApiKey: "sk-test",
      voiceInputAzureEndpoint: AZURE_OPENAI,
      voiceInputAzureDeployment: "gpt-4o-transcribe",
      voiceInputAzureApiKey: "az-key",
    } satisfies Partial<Settings>;
    const batchOnly = declare({
      "transcription.azure-openai": [
        AZURE_OPENAI,
        declaration("azure_data_zone", "swedencentral"),
        "gpt-4o-transcribe",
      ],
    });

    test("a batch declaration never admits the live secret; OpenAI's and ElevenLabs' are refused", async () => {
      const settings = testSettings({ ...azureOpenAi, sideFeatureResidencyJson: batchOnly });
      const deployment = createSpeechToTextDeployment({ settings }, { isEuOnly: async () => true });
      expect(await deployment.regionAllowed("azure-openai", scope)).toBe(true);
      for (const providerId of ["azure-openai", "openai", "elevenlabs"]) {
        expect(await deployment.regionAllowed(providerId, scope, "live_transcription")).toBe(false);
        expect(await deployment.available(providerId, scope, "live_transcription")).toBe(false);
        await expect(
          deployment.assertRegion(providerId, scope, "live_transcription"),
        ).rejects.toMatchObject({ code: "region_restricted" });
      }
      expect(
        inferenceFeatureAvailability({ ...settings, requiredModelGeography: "eu" }).find(
          (f) => f.id === "live_transcription",
        ),
      ).toEqual({
        id: "live_transcription",
        available: false,
        unavailableReason: "region_restricted",
      });
    });

    test("a Realtime declaration for another deployment on the resource never admits the secret", async () => {
      // The secret is minted for the configured deployment; a declaration
      // naming a different one (say an EU deployment beside a global one) is
      // not about the deployment the client will connect to.
      const settings = testSettings({
        ...azureOpenAi,
        sideFeatureResidencyJson: declare({
          "transcription.azure-openai-realtime": [
            AZURE_OPENAI,
            declaration("azure_data_zone", "swedencentral"),
            "gpt-4o-transcribe-eu",
          ],
          "transcription.azure-openai": [
            AZURE_OPENAI,
            declaration("azure_data_zone", "swedencentral"),
            "gpt-4o-transcribe-eu",
          ],
        }),
      });
      const eu = createSpeechToTextDeployment({ settings }, { isEuOnly: async () => true });
      for (const feature of ["live_transcription", "voice_input"] as const) {
        expect(await eu.regionAllowed("azure-openai", scope, feature)).toBe(false);
        await expect(eu.assertRegion("azure-openai", scope, feature)).rejects.toMatchObject({
          code: "region_restricted",
        });
      }
    });

    test("a declared-EU Realtime endpoint is admitted; outside EU nothing changes", async () => {
      const settings = testSettings({
        ...azureOpenAi,
        sideFeatureResidencyJson: declare({
          "transcription.azure-openai-realtime": [
            AZURE_OPENAI,
            declaration("azure_data_zone", "swedencentral"),
            "gpt-4o-transcribe",
          ],
        }),
      });
      const eu = createSpeechToTextDeployment({ settings }, { isEuOnly: async () => true });
      expect(await eu.regionAllowed("azure-openai", scope, "live_transcription")).toBe(true);
      expect(await eu.regionAllowed("openai", scope, "live_transcription")).toBe(false);
      // The batch route still needs its own declaration.
      expect(await eu.regionAllowed("azure-openai", scope)).toBe(false);
      expect(
        inferenceFeatureAvailability({ ...settings, requiredModelGeography: "eu" }).find(
          (f) => f.id === "live_transcription",
        ),
      ).toEqual({ id: "live_transcription", available: true, unavailableReason: null });
      const open = createSpeechToTextDeployment(
        { settings: testSettings(azureOpenAi) },
        { isEuOnly: async () => false },
      );
      for (const providerId of ["azure-openai", "openai", "elevenlabs"]) {
        expect(await open.regionAllowed(providerId, scope, "live_transcription")).toBe(true);
      }
    });
  });
});

describe("feature availability", () => {
  test("outside EU every feature is available", () => {
    const availability = inferenceFeatureAvailability(testSettings());
    expect(availability.map((feature) => feature.id)).toEqual([...INFERENCE_FEATURE_IDS]);
    expect(availability.every((feature) => feature.available)).toBe(true);
    expect(availability.every((feature) => feature.unavailableReason === null)).toBe(true);
  });

  test("under EU a feature with no EU route reports region_restricted", () => {
    const availability = inferenceFeatureAvailability(
      testSettings({
        requiredModelGeography: "eu",
        webSearchEnabled: true,
        webSearchProvider: "searxng",
        webSearchProviderCredentials: { searxng: { baseUrl: "https://search.example.test" } },
        // Code search runs on OpenAI's own API: a route, but not an EU one.
        codeSearchMode: "opt_in",
        decisionModelProvider: "openai",
        decisionModelId: "gpt-decision",
        decisionModelApiKey: "decision-key",
        sideFeatureResidencyJson: declare({
          "web_search.searxng": ["https://search.example.test", declaration("self_hosted", "fsn1")],
        }),
      }),
    );
    const byId = new Map(availability.map((feature) => [feature.id, feature]));
    expect(byId.get("web_search")).toEqual({
      id: "web_search",
      available: true,
      unavailableReason: null,
    });
    for (const id of ["image_generation", "video_generation", "realtime_voice", "code_search"]) {
      expect(byId.get(id as never)).toEqual({
        id,
        available: false,
        unavailableReason: "region_restricted",
      });
    }
    expect(
      sideFeatureRouteUnavailableReason(
        testSettings({ requiredModelGeography: "eu" }),
        "video_generation.ai_gateway",
      ),
    ).toBe("Not supported in EU");
  });

  test("under EU a feature the deployment has no route for is unavailable without the region reason", () => {
    const availability = inferenceFeatureAvailability(
      testSettings({
        requiredModelGeography: "eu",
        webSearchEnabled: false,
        codeSearchMode: "opt_in",
      }),
    );
    const byId = new Map(availability.map((feature) => [feature.id, feature]));
    // No search, no embedder, no decision model.
    for (const id of ["web_search", "knowledge_embeddings", "code_search"] as const) {
      expect(byId.get(id)).toEqual({ id, available: false, unavailableReason: null });
    }
    // Media and live voice can always run on a connected subscription, never in the EU.
    for (const id of ["image_generation", "video_generation", "realtime_voice"] as const) {
      expect(byId.get(id)?.unavailableReason).toBe("region_restricted");
    }
    // A configured route that isn't EU still says so.
    expect(byId.get("meeting_transcription")?.unavailableReason).toBe("region_restricted");
    // ElevenLabs is always registered and streams live without a live route
    // of its own: a live transcript exists here, just not in the EU, as the
    // recording model list says too.
    expect(byId.get("live_transcription")).toEqual({
      id: "live_transcription",
      available: false,
      unavailableReason: "region_restricted",
    });
  });

  test("availability follows the route the deployment is configured to use", () => {
    // An EU declaration for a provider the deployment does not use changes nothing.
    const tavily = testSettings({
      requiredModelGeography: "eu",
      webSearchEnabled: true,
      webSearchProvider: "tavily",
      webSearchProviderCredentials: { tavily: { apiKey: "key" } },
      sideFeatureResidencyJson: declare({
        "web_search.firecrawl": ["https://crawl.example.test", declaration("self_hosted", "fsn1")],
        "knowledge.embeddings": [EMBEDDINGS, declaration("azure_data_zone", "swedencentral")],
      }),
    });
    const byId = (sources: Parameters<typeof inferenceFeatureAvailability>[1]) =>
      new Map(inferenceFeatureAvailability(tavily, sources).map((f) => [f.id, f.available]));
    expect(byId({}).get("web_search")).toBe(false);
    // Knowledge follows the configured embedder's endpoint; a local one sends nothing.
    expect(byId({}).get("knowledge_embeddings")).toBe(false);
    expect(byId({ embedder: { endpoint: EMBEDDINGS } }).get("knowledge_embeddings")).toBe(true);
    expect(
      byId({ embedder: { endpoint: "https://api.openai.com/v1" } }).get("knowledge_embeddings"),
    ).toBe(false);
    expect(byId({ embedder: { local: true } }).get("knowledge_embeddings")).toBe(true);
  });

  test("transcription availability follows the provider that wins: the recording Azure Speech account over voice input MAI", () => {
    const MAI = "https://voice.example.test";
    const SPEECH = "https://speech.example.cognitiveservices.azure.com";
    const transcription = (declared: string) =>
      new Map(
        inferenceFeatureAvailability(
          testSettings({
            requiredModelGeography: "eu",
            voiceInputProviderOrder: "azure-mai",
            voiceInputMaiEndpoint: MAI,
            voiceInputMaiApiKey: "voice-key",
            recordingAzureSpeechEndpoint: SPEECH,
            recordingAzureSpeechApiKey: "key",
            sideFeatureResidencyJson: declare({
              "transcription.azure-speech": [
                declared,
                declaration("azure_data_zone", "swedencentral"),
              ],
            }),
          }),
        ).map((feature) => [feature.id, feature.available]),
      );
    // The MAI endpoint is declared, but the recording account is the one that sends audio.
    expect(transcription(MAI).get("voice_input")).toBe(false);
    expect(transcription(MAI).get("meeting_transcription")).toBe(false);
    expect(transcription(SPEECH).get("voice_input")).toBe(true);
    expect(transcription(SPEECH).get("meeting_transcription")).toBe(true);
  });

  test("outside a turn the workspace setting decides, and only EU records pass", async () => {
    const settings = testSettings({
      sideFeatureResidencyJson: declare({
        "knowledge.embeddings": [EMBEDDINGS, declaration("azure_data_zone", "swedencentral")],
      }),
    });
    const target = { route: "knowledge.embeddings", endpoint: EMBEDDINGS } as const;
    const euOnly = async () => true;
    const notEuOnly = async () => false;
    expect(
      await sideFeatureAllowedForWorkspace(database, testSettings(), scope, target, euOnly),
    ).toBe(false);
    expect(await sideFeatureAllowedForWorkspace(database, settings, scope, target, euOnly)).toBe(
      true,
    );
    // The same declaration does not cover the vendor default host.
    expect(
      await sideFeatureAllowedForWorkspace(
        database,
        settings,
        scope,
        { ...target, endpoint: "https://api.openai.com/v1" },
        euOnly,
      ),
    ).toBe(false);
    expect(
      await sideFeatureAllowedForWorkspace(database, testSettings(), scope, target, notEuOnly),
    ).toBe(true);
    // A failed read of the setting never lets the call through.
    await expect(
      sideFeatureAllowedForWorkspace(database, testSettings(), scope, target, async () => {
        throw new Error("database unavailable");
      }),
    ).rejects.toThrow("database unavailable");
  });
});

describe("Knowledge semantic search under EU-only inference", () => {
  const context = { ...scope, actor: { kind: "human", subjectId: "user:a" } } as const;
  function fakeEmbedder(endpoint: string = "https://api.openai.com/v1") {
    const queries: string[] = [];
    let resolved = 0;
    return {
      queries,
      resolved: () => resolved,
      embedder: () => {
        resolved += 1;
        return {
          model: "embedding",
          dimensions: 3,
          endpoint,
          embedQuery: async (query: string) => {
            queries.push(query);
            return [1, 0, 0];
          },
          embedMany: async () => [[1, 0, 0]],
        } as never;
      },
    };
  }

  test("an EU-only workspace without an EU embedding route falls back to keyword, sending nothing", async () => {
    const euOnly = spyOn(db, "isWorkspaceEuOnly").mockResolvedValue(true);
    const list = spyOn(db, "listKnowledgeEntries").mockResolvedValue({
      entries: [],
      nextCursor: null,
    } as never);
    try {
      const fake = fakeEmbedder();
      const result = await searchKnowledgeEntries(
        database,
        context as never,
        { query: "where does it run", mode: "hybrid" },
        fake.embedder,
        testSettings(),
      );
      expect(result).toMatchObject({ searchMode: "keyword", fallbackReason: "region_restricted" });
      expect(fake.queries).toEqual([]);
      // Vector-only search has no keyword answer: it is refused.
      await expect(
        searchKnowledgeEntries(
          database,
          context as never,
          { query: "where does it run", mode: "vector" },
          fake.embedder,
          testSettings(),
        ),
      ).rejects.toBeInstanceOf(InferenceRegionRestrictedError);
      expect(fake.queries).toEqual([]);
    } finally {
      euOnly.mockRestore();
      list.mockRestore();
    }
  });

  test("the embedder is resolved once, so the region check covers the call that runs", async () => {
    const euOnly = spyOn(db, "isWorkspaceEuOnly").mockResolvedValue(true);
    const list = spyOn(db, "listKnowledgeEntries").mockResolvedValue({
      entries: [],
      nextCursor: null,
    } as never);
    try {
      // Declared EU for another endpoint than the one the embedder calls.
      const fake = fakeEmbedder("https://api.openai.com/v1");
      const result = await searchKnowledgeEntries(
        database,
        context as never,
        { query: "where does it run", mode: "hybrid" },
        fake.embedder,
        testSettings({
          sideFeatureResidencyJson: declare({
            "knowledge.embeddings": [EMBEDDINGS, declaration("azure_data_zone", "swedencentral")],
          }),
        }),
      );
      expect(result).toMatchObject({ searchMode: "keyword", fallbackReason: "region_restricted" });
      expect(fake.queries).toEqual([]);
      expect(fake.resolved()).toBe(1);
    } finally {
      euOnly.mockRestore();
      list.mockRestore();
    }
  });

  test("Knowledge preparation keeps the embedder's placement and residency settings for both views", async () => {
    const settings = testSettings();
    const seen: Array<{
      local: unknown;
      endpoint: unknown;
      metering: unknown;
      residency: unknown;
    }> = [];
    const search = (async (
      _db: unknown,
      _context: unknown,
      _request: unknown,
      embedder: () => { local?: boolean; endpoint?: string },
      metering?: unknown,
      ...rest: unknown[]
    ) => {
      const provider = embedder();
      // Like the real search, residency defaults to the metering settings.
      const residency = rest.length > 0 ? rest[0] : metering;
      seen.push({ local: provider.local, endpoint: provider.endpoint, metering, residency });
      return { entries: [], searchMode: "hybrid" };
    }) as never;
    await prepareKnowledgeSave(
      database,
      { ...context, actor: { kind: "agent", subjectId: "agent:a" } } as never,
      { query: "where does it run", collectionCursors: { published: null, needs_review: null } },
      () =>
        ({
          model: "local",
          dimensions: 3,
          local: true,
          endpoint: EMBEDDINGS,
          embedQuery: async () => [1, 0, 0],
          embedMany: async () => [[1, 0, 0]],
        }) as never,
      { get: (async () => null) as never, list: (async () => ({ entries: [] })) as never, search },
      settings,
    );
    expect(seen).toEqual([
      { local: true, endpoint: EMBEDDINGS, metering: settings, residency: settings },
      // The second view reuses the query embedding: it meters nothing, but its
      // region check still reads the residency declarations.
      { local: true, endpoint: EMBEDDINGS, metering: undefined, residency: settings },
    ]);
  });

  test("a deployment whose embedder cannot be resolved still falls back to keyword search", async () => {
    const euOnly = spyOn(db, "isWorkspaceEuOnly").mockResolvedValue(false);
    const list = spyOn(db, "listKnowledgeEntries").mockResolvedValue({
      entries: [],
      nextCursor: null,
    } as never);
    try {
      const result = await searchKnowledgeEntries(
        database,
        context as never,
        { query: "where does it run", mode: "hybrid" },
        () => {
          throw new Error("no embedding provider configured");
        },
        testSettings(),
      );
      expect(result).toMatchObject({
        searchMode: "keyword",
        fallbackReason: "provider_unavailable",
      });
    } finally {
      euOnly.mockRestore();
      list.mockRestore();
    }
  });
});
