import type { Settings } from "@opengeni/config";
import {
  type RecordingDiarizer,
  type RecordingTranscriptionProviderRegistry,
  type RecordingWordAligner,
  type TranscriptionBilling,
  type TranscriptionService,
  createVoiceInputBilling,
} from "@opengeni/core";
import {
  type SpeechToTextDeployment,
  createSpeechToTextDeployment,
  createTranscriptionService,
} from "@opengeni/core/transcription-service";
import {
  type Database,
  type completeRecordingTranscriptVersion,
  loadOrganizationModelProviderApiKey,
  loadWorkspaceProviderApiKey,
} from "@opengeni/db";
import { Context } from "@temporalio/activity";
import {
  type SpeakerModelsWait,
  speakerModelsPending,
  waitForSpeakerModels,
} from "../../speaker-models/provision";
import { DICTATION_PIECES } from "../dictation-pieces";
import type { startMeetingSummary } from "../meeting-summary";
import {
  createLocalAligner,
  createLocalDiarizer,
  memoizeWhenAvailable,
  recordingAlignerConfig,
  recordingSpeakersConfig,
} from "../recording-speakers";
import type { ControlActivityServices } from "../types";

export type RecordingActivityOptions = {
  /** Providers to offer instead of the deployment's own, such as fakes in tests. */
  registry?: RecordingTranscriptionProviderRegistry;
  loadApiKey?: (
    db: Database,
    settings: Settings,
    scope: { accountId: string; workspaceId: string; providerId: string },
  ) => Promise<string | null>;
  heartbeat?: (details?: unknown) => void;
  cancellationSignal?: () => AbortSignal | undefined;
  /** Our own diarizer; defaults to the configured CPU speaker models, if any. */
  diarizer?: (settings: Settings) => RecordingDiarizer | null;
  /**
   * This worker's speaker models fetch, which meeting work waits for;
   * defaults to the control worker's own (../speaker-models/provision).
   */
  speakerModels?: {
    pending: () => boolean;
    wait: (signal: AbortSignal, timeoutMs: number) => Promise<SpeakerModelsWait>;
  };
  /** How long one attempt waits for a pending speaker models fetch; defaults to ten minutes. */
  speakerModelsWaitMilliseconds?: number;
  /** How often a speaker scan checks that its meeting is still recording; defaults to five seconds. */
  speakerScanStateCheckMilliseconds?: number;
  /**
   * Places a text-only model's words on the audio; defaults to the
   * configured CPU aligner when the deployment aligns words.
   */
  aligner?: (settings: Settings) => RecordingWordAligner | null;
  /**
   * The voice input service that transcribes dictations; defaults to the
   * deployment's configured voice input providers, with credit billing.
   */
  dictationTranscription?: (settings: Settings, db: Database) => TranscriptionService;
  /** Credit charges for meetings on deployment-funded models; defaults to voice input billing. */
  billing?: (settings: Settings, db: Database) => TranscriptionBilling;
  /** Starts the built-in meeting summary once a meeting's transcript is ready. */
  startMeetingSummary?: typeof startMeetingSummary;
  /** The clock a transcript's time budget is measured with; defaults to Date.now. */
  now?: () => number;
  /** Saves a made transcript; defaults to the database. Tests make it fail. */
  saveTranscript?: typeof completeRecordingTranscriptVersion;
  /**
   * The waits between attempts to save a transcript that is already
   * charged; defaults to one, two and four seconds.
   */
  saveRetryDelaysMilliseconds?: readonly number[];
  /**
   * How often a transcript in progress checks it still holds its version,
   * which a newer version takes over; defaults to every 15 seconds.
   */
  leaseCheckMilliseconds?: number;
};

/** The workspace's own key for the provider, else its organization's. */
async function loadRecordingProviderApiKey(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string; providerId: string },
): Promise<string | null> {
  if (scope.providerId !== "elevenlabs") return null;
  return (
    (await loadWorkspaceProviderApiKey(db, settings, scope.workspaceId, "elevenlabs")) ??
    (await loadOrganizationModelProviderApiKey(db, settings, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      providerKind: "elevenlabs",
    }))
  );
}

function activityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

/** What the recording activities work with, as this deployment has it: speech-to-text, billing, the speaker and alignment models, and the running activity's heartbeat and cancellation. */
export function createRecordingProviders({ options }: { options: RecordingActivityOptions }) {
  const loadApiKey = options.loadApiKey ?? loadRecordingProviderApiKey;
  let deploymentMemo: { settings: Settings; deployment: SpeechToTextDeployment } | null = null;
  /** The deployment's speech-to-text providers, the same ones the API offers. */
  const deploymentFor = (settings: Settings, db: Database): SpeechToTextDeployment => {
    if (deploymentMemo?.settings !== settings) {
      deploymentMemo = {
        settings,
        deployment: createSpeechToTextDeployment(
          { settings, db },
          {
            ...(options.registry ? { providers: [...options.registry.values()] } : {}),
            loadWorkspaceKey: (providerId, scope) =>
              loadApiKey(db, settings, { ...scope, providerId }),
          },
        ),
      };
    }
    return deploymentMemo.deployment;
  };
  let defaultBilling: { settings: Settings; billing: TranscriptionBilling } | null = null;
  const billingFor = (settings: Settings, db: Database): TranscriptionBilling => {
    if (options.billing) return options.billing(settings, db);
    if (defaultBilling?.settings !== settings) {
      defaultBilling = { settings, billing: createVoiceInputBilling({ db, settings }) };
    }
    return defaultBilling.billing;
  };
  const defaultDiarizer = memoizeWhenAvailable((settings: Settings) => {
    const config = recordingSpeakersConfig(settings);
    return config ? createLocalDiarizer(config) : null;
  });
  const diarizerFor = (settings: Settings): RecordingDiarizer | null =>
    options.diarizer ? options.diarizer(settings) : defaultDiarizer(settings);
  const defaultAligner = memoizeWhenAvailable((settings: Settings) => {
    const config = recordingAlignerConfig(settings);
    return config ? createLocalAligner(config) : null;
  });
  const alignerFor = (settings: Settings): RecordingWordAligner | null =>
    options.aligner ? options.aligner(settings) : defaultAligner(settings);
  const speakerModels = options.speakerModels ?? {
    pending: speakerModelsPending,
    wait: waitForSpeakerModels,
  };
  let defaultDictation: {
    settings: Settings;
    service: TranscriptionService;
  } | null = null;
  const dictationFor = (
    settings: Settings,
    db: Database,
    observability: ControlActivityServices["observability"],
  ) => {
    if (defaultDictation?.settings !== settings) {
      defaultDictation = {
        settings,
        service: options.dictationTranscription
          ? options.dictationTranscription(settings, db)
          : createTranscriptionService({
              settings,
              db,
              deployment: deploymentFor(settings, db),
              // A dictation's piece may be longer than a one-shot dictation.
              maxDurationSeconds: DICTATION_PIECES.maxMilliseconds / 1_000,
              warn: (message, attributes) => observability.warn(message, attributes),
            }),
      };
    }
    return defaultDictation;
  };
  const heartbeat = (details?: unknown) => {
    if (options.heartbeat) options.heartbeat(details);
    else activityContext()?.heartbeat(details);
  };
  const cancellation = () =>
    options.cancellationSignal
      ? options.cancellationSignal()
      : activityContext()?.cancellationSignal;
  return {
    deploymentFor,
    billingFor,
    diarizerFor,
    alignerFor,
    speakerModels,
    dictationFor,
    heartbeat,
    cancellation,
  };
}

export type RecordingProviders = ReturnType<typeof createRecordingProviders>;
