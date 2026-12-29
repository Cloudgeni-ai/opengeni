import { z } from "zod";
import { DEFAULT_RECORDING_SPEAKER_MODELS_ARTIFACT } from "./default-values";
import { EnvBoolean } from "./env-values";

export const voiceFields = {
  // Native composer voice input (browser MediaRecorder → API transcription).
  // Provider credentials stay server-side; ClientConfig only projects availability
  // and hard ceilings. Selection happens once before audio is sent — never retry
  // the same clip across vendors after an upstream request may have started.
  voiceInputMaxDurationSeconds: z.coerce.number().int().positive().max(600).default(60),
  voiceInputMaxSizeBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(25 * 1024 * 1024)
    .default(25 * 1024 * 1024),
  // Durable long-form capture uploads bounded chunks to object storage, then
  // normalizes them into provider-safe segments. It is advertised only when
  // object storage and the configured ffmpeg executable are both available.
  voiceInputResumableMaxDurationSeconds: z.coerce
    .number()
    .int()
    .positive()
    .max(8 * 60 * 60)
    .default(2 * 60 * 60),
  voiceInputResumableMaxSizeBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(512 * 1024 * 1024)
    .default(512 * 1024 * 1024),
  voiceInputResumableMaxChunkSizeBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(25 * 1024 * 1024)
    .default(8 * 1024 * 1024),
  /**
   * Move idle sessions' bulky content to object storage (docs/session-storage-lifecycle.md).
   * On by default; without object storage the worker skips archiving.
   */
  sessionArchiveEnabled: EnvBoolean.default(true),
  /**
   * Days without a new turn before a session becomes eligible for the archive,
   * for every workspace that has not chosen its own time.
   */
  sessionArchiveIdleDays: z.coerce.number().int().min(1).max(3650).default(30),
  /**
   * The longest idle time a workspace may choose. Unset: sessionArchiveIdleDays,
   * so workspaces can only shorten it. Read it through sessionArchiveMaxIdleDays().
   */
  sessionArchiveMaxIdleDays: z.coerce.number().int().min(1).max(3650).optional(),
  /**
   * What happens to old technical events of live chats
   * (docs/session-storage-lifecycle.md, "Old technical events"): "off",
   * "compare" and "move", as for the answers of code calls below.
   */
  technicalEventStorage: z.enum(["off", "compare", "move"]).default("off"),
  /** Days before a technical event may be written. */
  technicalEventAfterDays: z.coerce.number().int().min(1).max(3650).default(14),
  /**
   * What happens to model history that a live chat no longer sends
   * (docs/session-storage-lifecycle.md, "Old model history"): "off", "compare"
   * and "move", as above.
   */
  modelHistoryStorage: z.enum(["off", "compare", "move"]).default("off"),
  /** Days before such an item may be written. */
  modelHistoryAfterDays: z.coerce.number().int().min(1).max(3650).default(14),
  /**
   * What happens to large arguments and results of old tool calls
   * (docs/session-storage-lifecycle.md, "Old tool calls"): "off", "compare" and
   * "move", as above.
   */
  toolCallStorage: z.enum(["off", "compare", "move"]).default("off"),
  /** Days before such a call may be written. */
  toolCallAfterDays: z.coerce.number().int().min(1).max(3650).default(14),
  /**
   * What happens to what old commands in live chats printed
   * (docs/session-storage-lifecycle.md, "Old command output"): "off", "compare"
   * and "move", as above.
   */
  commandOutputStorage: z.enum(["off", "compare", "move"]).default("off"),
  /** Days before a piece of output may be written. */
  commandOutputAfterDays: z.coerce.number().int().min(1).max(3650).default(14),
  /**
   * What happens to the answers of code calls once their turn has ended
   * (docs/session-storage-lifecycle.md, "Answers of finished code calls").
   * "off" leaves them in PostgreSQL, "compare" also writes them to object
   * storage and compares the two, and "move" then empties the rows.
   */
  codeCallAnswerStorage: z.enum(["off", "compare", "move"]).default("off"),
  /** Hours after a turn has ended before its answers may be written. */
  codeCallAnswerAfterHours: z.coerce.number().int().min(1).max(8760).default(24),
  /** Days a file with answers is kept before it is deleted. */
  codeCallAnswerRetentionDays: z.coerce.number().int().min(1).max(3650).default(60),
  /**
   * Remove agents' browsers on Connected Machines that nobody has used for a
   * while (docs/connected-machines.md). Off by default.
   */
  browserCleanupEnabled: EnvBoolean.default(false),
  /** Days without use before such a browser may be removed. */
  browserCleanupIdleDays: z.coerce.number().int().min(1).max(3650).default(30),
  voiceInputFfmpegPath: z.string().trim().min(1).max(1024).default("ffmpeg"),
  /**
   * Our own CPU speaker models for meeting recordings (apps/worker/speakers):
   * the `opengeni-speakers` executable and the directory holding its
   * `sortformer.onnx` and `embedding.onnx`. Without both, transcripts use
   * the transcription model's own diarization only.
   */
  recordingSpeakersBinaryPath: z.string().trim().min(1).max(1024).optional(),
  recordingSpeakerModelsDir: z.string().trim().min(1).max(1024).optional(),
  /**
   * The pinned speaker models as an OCI artifact, by digest. A control
   * worker whose models directory lacks them fetches this in the background,
   * checks every file against its pinned sha256 and uses the copy once
   * complete; the image's baked copy is preferred. `none` turns fetching off;
   * the worker skips, and warns once about, a value that is not a digest
   * reference (kept lenient so a typo never stops other services booting).
   * Defaults to the artifact the release workflows publish; equal to
   * SPEAKER_MODELS_ARTIFACT_REFERENCE in apps/worker/src/speaker-models/artifact.ts.
   */
  recordingSpeakerModelsArtifact: z
    .string()
    .trim()
    .max(512)
    .default(DEFAULT_RECORDING_SPEAKER_MODELS_ARTIFACT),
  /** Where fetched copies are kept; defaults to `<tmpdir>/opengeni-speaker-models`. */
  recordingSpeakerModelsCacheDir: z.string().trim().min(1).max(1024).optional(),
  /**
   * Place a text-only model's words on the audio ourselves (forced alignment
   * with `alignment.onnx` from the speaker models directory), so models
   * that return only text can serve meetings. The API and the worker both
   * read it; the worker also needs the model.
   */
  recordingWordAlignment: EnvBoolean.default(false),
  /**
   * The deployment's own Azure Speech account for meeting transcripts
   * (MAI-Transcribe), as its HTTPS origin. Audio is processed in the
   * account's region. It authenticates with the account key when one is set,
   * otherwise with Microsoft Entra ID through the standard AZURE_TENANT_ID and
   * AZURE_CLIENT_ID plus AZURE_FEDERATED_TOKEN_FILE (a workload identity) or
   * AZURE_CLIENT_SECRET.
   */
  recordingAzureSpeechEndpoint: z
    .string()
    .trim()
    .url()
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && (url.pathname === "/" || url.pathname === "");
    }, "OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT must be the HTTPS origin of an Azure Speech account")
    .optional(),
  recordingAzureSpeechApiKey: z.string().trim().min(1).optional(),
  /**
   * Amazon Transcribe in the deployment's own AWS account
   * (docs/amazon-transcribe.md): setting the region turns it on, for
   * meetings, dictation and the live transcript. Requests are signed with
   * the AWS SDK default credential chain (IRSA, EKS Pod Identity, instance
   * role), as Amazon Bedrock's are, never with keys from settings.
   */
  awsTranscribeRegion: z
    .string()
    .trim()
    .regex(
      /^(?!cn-)[a-z]{2}(-[a-z]+)+-\d+$/u,
      "must be an AWS region such as eu-west-1 (China regions are not supported)",
    )
    .optional(),
  /**
   * The languages Amazon Transcribe chooses between when a recording names
   * none, as comma-separated Amazon Transcribe locales, one per language,
   * such as en-GB,no-NO. Unset means en-US, es-US, fr-FR, de-DE and it-IT.
   */
  awsTranscribeLanguageOptions: z
    .string()
    .trim()
    .refine((value) => {
      const locales = value.split(",").map((part) => part.trim());
      const bases = locales.map((locale) => locale.split("-")[0]);
      return (
        locales.length >= 2 &&
        locales.every((locale) => /^[a-z]{2,3}-[A-Z]{2}$/u.test(locale)) &&
        new Set(bases).size === bases.length
      );
    }, "OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS must list two or more locales such as en-US,de-DE, one per language")
    .optional(),
  /**
   * The transcription model recordings use unless a workspace or request
   * picks one, as `provider/model`. Defaults to Azure Speech when its
   * account is configured, else Amazon Transcribe when its region offers it, else
   * ElevenLabs Scribe v2.
   */
  recordingTranscriptionDefault: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]+\/[A-Za-z0-9._-]+$/u, "Use provider/model, such as elevenlabs/scribe_v2")
    .optional(),
  /**
   * The model a recorder streams to for the live transcript, as
   * `provider/model`. Defaults to Amazon Transcribe streaming when its
   * region offers it, else ElevenLabs Scribe v2 Realtime. With
   * OPENGENI_SPEECH_TO_TEXT_PINNED, the live transcript goes only to the
   * pinned provider or this model.
   */
  recordingLiveTranscription: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/u,
      "Use provider/model, such as azure-openai/gpt-4o-transcribe",
    )
    .optional(),
  /**
   * One speech-to-text model for every use (meetings, dictation), as
   * `provider/model`. Workspaces then cannot pick another, and nothing else
   * hears the audio. Unset lets each workspace choose.
   */
  speechToTextPinned: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/u,
      "Use provider/model, such as azure-speech/MAI-Transcribe-2",
    )
    .optional(),
  // Preferred provider order (comma-separated ids). First configured+ready wins.
  // Connected subscription STT is preferred by default; operators can put
  // openai/azure-openai first explicitly.
  // Supported: supergrok-subscription, codex-subscription, openai, azure-openai,
  // azure-speech (also azure-mai), aws-transcribe and elevenlabs.
  // Speech-to-text providers not named here follow in the deployment's own
  // order.
  voiceInputProviderOrder: z
    .string()
    .default("supergrok-subscription,codex-subscription,openai,azure-openai"),
  // OpenAI public /v1/audio/transcriptions path. Reuses OPENGENI_OPENAI_API_KEY
  // when voiceInputOpenaiApiKey is unset. Default model is gpt-transcribe.
  voiceInputOpenaiEnabled: EnvBoolean.default(true),
  voiceInputOpenaiApiKey: z.string().optional(),
  voiceInputOpenaiBaseUrl: z.string().optional(),
  voiceInputOpenaiModel: z.string().default("gpt-transcribe"),
  // Azure OpenAI deployment-scoped audio transcriptions. Reuses the turn-model
  // Azure endpoint/key/AD token when voice-specific overrides are unset.
  voiceInputAzureEnabled: EnvBoolean.default(true),
  voiceInputAzureEndpoint: z.string().optional(),
  voiceInputAzureDeployment: z.string().optional(),
  voiceInputAzureApiVersion: z.string().optional(),
  voiceInputAzureApiKey: z.string().optional(),
  voiceInputAzureAdToken: z.string().optional(),
  // Hosted realtime voice is configured independently of dictation. Without an
  // API key it signs in as the deployment's own Microsoft Entra identity (see
  // azureLiveAuth), and azureLiveDeployment is left unset here because the
  // model list depends on whether the operator named it (see azure-live.ts).
  azureLiveEndpoint: z.string().url().optional(),
  azureLiveApiKey: z.string().optional(),
  azureLiveDeployment: z.string().optional(),
  // The Azure deployment that serves GPT Live 1.2; unset does not offer it.
  azureLive12Deployment: z.string().optional(),
  azureLiveVoice: z.string().default("marin"),
  // Credit price of deployment-funded live voice (RealtimeVoicePricing JSON).
  // Required while credit billing is active, otherwise the model is withheld.
  azureLivePricingJson: z.string().optional(),
  // GPT-Live on the OpenAI API with the deployment's own key, billed in
  // credits. `eu` sends to OpenAI's EU data residency host, which needs a key
  // from a project with EU data residency.
  openaiLiveApiKey: z.string().optional(),
  openaiLiveRegion: z.enum(["us", "eu"]).default("us"),
  // Credit prices keyed by GPT-Live model id (RealtimeVoicePricing JSON per
  // model). Required while credit billing is active; a model with video also
  // needs `videoMicrosPerMinute` before the caller can share video.
  openaiLivePricingJson: z.string().optional(),
  // Opt-in standby for GPT-Live on the OpenAI API: after this many quiet
  // seconds (5-60) the provider pauses inference at its lower rate and wakes
  // only on the caller's speech. Off by default: while paused, results from
  // the session agent wait until the caller speaks, and the call cannot open
  // by speaking first. Credits still bill paused time at the active rate.
  openaiLiveStandbyIdleSeconds: z.coerce.number().int().min(5).max(60).optional(),
  // Managed AI Gateway live voice prices keyed by upstream model id.
  aiGatewayRealtimePricingJson: z.string().optional(),
  // Azure Speech credentials are explicit: a different resource can host MAI.
  voiceInputMaiEndpoint: z.string().url().optional(),
  voiceInputMaiApiKey: z.string().optional(),
  voiceInputMaiApiVersion: z.string().default("2025-10-15"),
  voiceInputMaiPricingJson: z.string().optional(),
  voiceInputMaiModel: z.string().default("MAI-Transcribe-2"),
  // Underlying model of the Azure deployment (for example gpt-4o-transcribe or
  // whisper). Azure routes by deployment name, so this only selects built-in
  // pricing and the provider-reported usage shape (Whisper requests
  // verbose_json so Azure reports the billed audio duration). Defaults to the
  // deployment name.
  voiceInputAzureModel: z.string().trim().min(1).max(256).optional(),
  // Opengeni credit pricing for deployment-funded voice input (`openai`,
  // `azure-openai`). JSON VoiceInputPricing; overrides the built-in list price
  // for the configured model. Validated at boot. When credit billing is active
  // (OPENGENI_BILLING_MODE=stripe or OPENGENI_USAGE_LIMITS_MODE=managed) a
  // deployment-funded provider without any pricing is not offered at all.
  voiceInputOpenaiPricingJson: z.string().optional(),
  voiceInputAzurePricingJson: z.string().optional(),
};
