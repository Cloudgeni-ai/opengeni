import type {
  ListRecordingModelsResponse,
  Recording,
  RecordingTranscriptVersion,
} from "@opengeni/contracts";
import { createMeetingsFixture } from "../src/testing/meetings-fixture";

/** A made-up provider and models, whose names and ids can come from nowhere else. */
export const MODEL_NAMES = {
  providerId: "northwind-speech",
  providerName: "Northwind Audio",
  model: "zephyr-stt-9",
  name: "Zephyr Nine",
  liveModel: "zephyr-stt-9-live",
  liveName: "Zephyr Nine Live",
} as const;

/** What a server or provider might answer, naming both. */
export const RAW_MODEL_ERROR = `${MODEL_NAMES.providerName} refused ${MODEL_NAMES.name} (${MODEL_NAMES.providerId}/${MODEL_NAMES.model})`;

/** Every name and id above, whatever its case. */
export const NAMES_A_MODEL = /northwind|zephyr/iu;

/** Every code a failed transcript can carry, an unknown one, and none. */
export const TRANSCRIPT_ERROR_CODES = [
  "subscription_plan_required",
  "subscription_api_unavailable",
  "missing_provider_key",
  "provider_unauthorized",
  "provider_quota_exceeded",
  "provider_too_large",
  "provider_not_supported",
  "model_unavailable",
  "invalid_audio",
  "provider_invalid_audio",
  "ffmpeg_failed",
  "storage_unavailable",
  "region_restricted",
  "insufficient_credits",
  "allowance_exhausted",
  "monthly_model_cost_limit",
  "policy_blocked",
  "timed_out",
  "worker_stopped",
  "speaker_models_unavailable",
  "superseded",
  "capture_interrupted",
  "no_audio_received",
  "something_new",
  null,
] as const;

type Funding = ListRecordingModelsResponse["models"][number]["funding"];

/**
 * The shared meetings fixture with every transcript, model and refusal naming
 * the made-up provider. `newer` adds a version after the current one, and
 * `refuse` answers starting a transcript or switching versions with
 * {@link RAW_MODEL_ERROR}.
 */
export function createNamedModelsFixture(
  options: Parameters<typeof createMeetingsFixture>[0] & {
    funding?: Funding;
    available?: boolean;
    unavailableReason?: ListRecordingModelsResponse["models"][number]["unavailableReason"];
    modelsPinned?: boolean;
    /** The list of models hasn't loaded, or no longer has the version's model. */
    unlisted?: boolean;
    errorCode?: string | null;
    newer?: Partial<RecordingTranscriptVersion>;
    refuse?: boolean;
  } = {},
) {
  const fixture = createMeetingsFixture(options);
  const requested: unknown[] = [];
  const { providerId, providerName, model, name, liveModel, liveName } = MODEL_NAMES;
  const named = (version: RecordingTranscriptVersion): RecordingTranscriptVersion =>
    version.providerId === "import"
      ? version
      : {
          ...version,
          providerId,
          model,
          ...(version.state === "failed" && options.errorCode !== undefined
            ? { errorCode: options.errorCode }
            : {}),
        };
  const meeting = (entry: Recording): Recording => ({
    ...entry,
    transcription: { providerId, model },
    transcript: entry.transcript ? named(entry.transcript) : null,
  });
  const client = fixture.client;
  return {
    ...fixture,
    requested,
    client: {
      ...client,
      listRecordings: async (...args: Parameters<typeof client.listRecordings>) => {
        const page = await client.listRecordings(...args);
        return { ...page, recordings: page.recordings.map(meeting) };
      },
      getRecording: async (...args: Parameters<typeof client.getRecording>) =>
        meeting(await client.getRecording(...args)),
      listRecordingTranscriptVersions: async (
        ...args: Parameters<typeof client.listRecordingTranscriptVersions>
      ) => {
        const versions = (await client.listRecordingTranscriptVersions(...args)).map(named);
        const last = versions[0];
        if (!options.newer || !last) return versions;
        const newer = named({
          ...last,
          id: `${last.id}-newer`,
          versionNumber: last.versionNumber + 1,
          isCurrent: false,
          ...options.newer,
        });
        return [newer, ...versions];
      },
      createRecordingTranscript: async (
        workspaceId: string,
        recordingId: string,
        request: Parameters<typeof client.createRecordingTranscript>[2],
      ) => {
        requested.push(request);
        if (options.refuse) throw new Error(RAW_MODEL_ERROR);
        return named(await client.createRecordingTranscript(workspaceId, recordingId, request));
      },
      setCurrentRecordingTranscript: async (
        ...args: Parameters<typeof client.setCurrentRecordingTranscript>
      ) => {
        if (options.refuse) throw new Error(RAW_MODEL_ERROR);
        return named(await client.setCurrentRecordingTranscript(...args));
      },
      listRecordingModels: async (...args: Parameters<typeof client.listRecordingModels>) => {
        const offered = await client.listRecordingModels(...args);
        return {
          ...offered,
          models: options.unlisted
            ? []
            : offered.models.map((entry) => ({
                ...entry,
                providerId,
                providerName,
                model: entry.capabilities.batch ? model : liveModel,
                name: entry.capabilities.batch ? name : liveName,
                funding: options.funding ?? entry.funding,
                available: options.available ?? entry.available,
                ...(options.unavailableReason
                  ? { unavailableReason: options.unavailableReason }
                  : {}),
              })),
          default: { providerId, model },
          pinned: options.modelsPinned ?? offered.pinned,
        };
      },
    } as typeof client,
  };
}
