/**
 * Local-first meeting recording for any JavaScript host.
 *
 * {@link OpenGeniRecordingsClient} is the typed client for the recordings API.
 * Capture never waits on the network: every chunk is written to a local
 * {@link RecordingChunkStore} first, then a {@link RecordingUploader} pushes
 * it straight to object storage through presigned URLs and confirms it.
 * A reload, a crash or an hour offline loses nothing; {@link RecordingUploader.resume}
 * finishes whatever an earlier page left behind.
 *
 * - {@link createBrowserRecorder} captures the microphone and, where the
 *   browser can share it, a tab's or the system's audio, as separate tracks.
 * - Other hosts (React Native, desktop shells) implement {@link Recorder} on
 *   their own capture and feed its encoded chunks to a {@link RecordingUploader}
 *   with {@link RecordingUploader.addChunk}; a {@link RecorderPlatform} hands
 *   such a recorder to the React hooks.
 */
import type {
  AppendRecordingLiveSegmentsRequest,
  CompleteRecordingChunksRequest,
  CompleteRecordingChunksResponse,
  CreateRecordingLiveSessionRequest,
  CreateRecordingImageRequest,
  CreateRecordingImageResponse,
  CreateRecordingPersonRequest,
  CreateRecordingRequest,
  UpcomingMeetingsResponse,
  RecordingCreateTitleSource,
  CreateRecordingTranscriptRequest,
  CreateRecordingUploadsRequest,
  CreateRecordingUploadsResponse,
  RecordingStorageFailure,
  FinalizeRecordingRequest,
  CreateCallRecordingRequest,
  CreateCallRecordingResponse,
  TakeDictationRequest,
  FinalizeRecordingResponse,
  ImportRecordingTranscriptRequest,
  ListRecordingImagesResponse,
  ListRecordingModelsResponse,
  ListRecordingLiveSegmentsResponse,
  ListRecordingNotesResponse,
  ListRecordingPeopleResponse,
  ListRecordingsResponse,
  ListRecordingTranscriptVersionsResponse,
  Recording,
  RecordingLiveSession,
  RecordingLiveProtocol,
  RecordingNote,
  RecordingNoteKind,
  RecordingPerson,
  RecordingCapturePurpose,
  RecordingClientTimings,
  RecordingCaptureSource,
  RecordingImage,
  RecordingImageContext,
  RecordingImageMimeType,
  RecordingImageResponse,
  RecordingImageSource,
  RecordingTrackAudio,
  RecordingTranscriptPage,
  RecordingTranscriptionRequest,
  RecordingTranscriptVersion,
  RecordingVisibility,
  RememberRecordingPersonVoiceRequest,
  SaveRecordingNoteRequest,
  UpdateRecordingRequest,
  UpdateRecordingSegmentsRequest,
  UpdateRecordingSegmentsResponse,
  UpdateRecordingSpeakersRequest,
  UpdateRecordingSpeakersResponse,
} from "@opengeni/contracts";
import type { OpenGeniClient } from "./client";
import {
  type DesktopBridge,
  type DesktopSystemAudioErrorCode,
  getDesktopBridge,
  getDesktopSystemAudio,
} from "./desktop-bridge";
import {
  createLiveTranscriber,
  type LiveTranscriber,
  type LiveTranscriptTrackSnapshot,
  type LiveTranscriptTransport,
  type LiveWebSocketConstructor,
} from "./recording-live";
import { errorMessage } from "@opengeni/contracts/values";
import { OpenGeniApiError } from "./errors";
import { ownerNameField } from "./recording-owner";
import {
  SILENT_MICROPHONE_AFTER_MS,
  SILENT_MICROPHONE_LEVEL,
  SILENT_MICROPHONE_REOPENS,
} from "./recording-silence";

export {
  microphoneSilenceWatch,
  SILENT_MICROPHONE_AFTER_MS,
  SILENT_MICROPHONE_LEVEL,
  SILENT_MICROPHONE_REOPENS,
  type MicrophoneSilence,
} from "./recording-silence";
import { audioFileCreatedAt, audioFileDurationMilliseconds } from "./recording-audio-duration";

export * from "./recording-live";
export { audioFileCreatedAt, audioFileDurationMilliseconds } from "./recording-audio-duration";

/** What {@link OpenGeniRecordingsClient} needs from the core client. */
export type OpenGeniRecordingsTransport = Pick<OpenGeniClient, "requestJson">;

/**
 * A recordings list, checked only for the shape callers rely on: an array of
 * recordings with ids. A success answer of any other shape (another route's
 * body, `{ items }`, `{}`) is a typed `invalid_response` error, never a
 * resolved value without `recordings`.
 */
function recordingsListOf(answer: unknown): ListRecordingsResponse {
  const body =
    answer && typeof answer === "object" && !Array.isArray(answer)
      ? (answer as Record<string, unknown>)
      : null;
  const recordings = body?.recordings;
  const listed =
    Array.isArray(recordings) &&
    recordings.every(
      (recording: unknown) =>
        recording !== null &&
        typeof recording === "object" &&
        typeof (recording as { id?: unknown }).id === "string",
    );
  if (!body || !listed) {
    throw new OpenGeniApiError(200, "Invalid recordings list response.", {
      code: "invalid_response",
      retryable: false,
      displayMessage: "The recordings list could not be read.",
    });
  }
  const nextBefore = body.nextBefore;
  return {
    recordings: recordings as ListRecordingsResponse["recordings"],
    nextBefore:
      nextBefore &&
      typeof nextBefore === "object" &&
      typeof (nextBefore as { startedAt?: unknown }).startedAt === "string" &&
      typeof (nextBefore as { id?: unknown }).id === "string"
        ? (nextBefore as NonNullable<ListRecordingsResponse["nextBefore"]>)
        : null,
  };
}

/**
 * Typed client for the recordings API:
 * `new OpenGeniRecordingsClient(client).listRecordings(workspaceId)`.
 */
export class OpenGeniRecordingsClient {
  constructor(private readonly client: OpenGeniRecordingsTransport) {}

  // A recording is one or more audio tracks captured on the client. Record
  // locally, reserve chunks to get presigned PUT URLs, upload the bytes
  // straight to storage, confirm them, then finalize. Every step is
  // idempotent, so a client resumes after a lost connection or a reload.
  // RecordingUploader below does all of that from a local-first store.

  /**
   * Recordings the caller can see, newest first. Rejects with an
   * `OpenGeniApiError` (`code: "invalid_response"`) when a success answer is
   * not a recordings list, such as a host proxy or test double answering this
   * route with another route's body; it never resolves without `recordings`.
   */
  async listRecordings(
    workspaceId: string,
    options: {
      /** Words in titles and current transcripts. */
      query?: string;
      /** A named speaker: a people-directory id, or part of their name. */
      person?: string;
      /** Started at or after this ISO date and time. */
      startedFrom?: string;
      /** Started before this ISO date and time. */
      startedTo?: string;
      externalRef?: string;
      /** meeting (the default), or the caller's own dictations not yet deleted. */
      purpose?: RecordingCapturePurpose;
      before?: { startedAt: string; id: string };
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ListRecordingsResponse> {
    const answer = await this.client.requestJson<unknown>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings`,
      undefined,
      {
        ...(options.query ? { query: options.query } : {}),
        ...(options.person ? { person: options.person } : {}),
        ...(options.startedFrom ? { startedFrom: options.startedFrom } : {}),
        ...(options.startedTo ? { startedTo: options.startedTo } : {}),
        ...(options.externalRef ? { externalRef: options.externalRef } : {}),
        ...(options.purpose ? { purpose: options.purpose } : {}),
        ...(options.before
          ? {
              beforeStartedAt: options.before.startedAt,
              beforeId: options.before.id,
            }
          : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
    return recordingsListOf(answer);
  }

  /**
   * The caller's own meetings with a join link that start in the next 20
   * minutes (or started in the last 15), from their connected Google Calendar
   * or Outlook, soonest first. `calendar` is `none` when they have none
   * connected. Pass a meeting's `{ provider, id }` as `calendarEvent` when
   * recording it.
   */
  async listUpcomingMeetings(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpcomingMeetingsResponse> {
    return await this.client.requestJson<UpcomingMeetingsResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/upcoming-meetings`,
      undefined,
      undefined,
      options.signal ? { signal: options.signal } : {},
    );
  }

  /** Create a recording with a client-chosen id; creating the same id again returns it. */
  async createRecording(workspaceId: string, request: CreateRecordingRequest): Promise<Recording> {
    return await this.client.requestJson<Recording>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings`,
      request,
    );
  }

  /**
   * Make a meeting from a transcript that already exists, such as one from
   * another meeting tool. It is ready at once, has no audio and can't be
   * transcribed again. Importing the same `recordingId` again returns it.
   */
  async importRecordingTranscript(
    workspaceId: string,
    request: ImportRecordingTranscriptRequest,
  ): Promise<Recording> {
    return await this.client.requestJson<Recording>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/import-transcript`,
      request,
    );
  }

  async getRecording(
    workspaceId: string,
    recordingId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Recording> {
    return await this.client.requestJson<Recording>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}`,
      undefined,
      {},
      options.signal ? { signal: options.signal } : {},
    );
  }

  async updateRecording(
    workspaceId: string,
    recordingId: string,
    request: UpdateRecordingRequest,
  ): Promise<Recording> {
    return await this.client.requestJson<Recording>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}`,
      request,
    );
  }

  /** Delete a recording with its audio, transcripts and speaker matches. Only the owner can. */
  async deleteRecording(workspaceId: string, recordingId: string): Promise<void> {
    await this.client.requestJson<void>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}`,
      undefined,
      {},
      { responseType: "void" },
    );
  }

  /**
   * Delete a meeting's stored audio now and keep its transcripts, speakers,
   * notes and images. Returns the meeting with `audioDeletedAt` set; calling
   * it again returns it unchanged. Only the owner can, and not while it is
   * still being recorded or transcribed.
   */
  async deleteRecordingAudio(workspaceId: string, recordingId: string): Promise<Recording> {
    return await this.client.requestJson<Recording>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/audio`,
    );
  }

  /** Reserve chunks of one track and get presigned URLs to PUT their bytes to. */
  async createRecordingUploads(
    workspaceId: string,
    recordingId: string,
    request: CreateRecordingUploadsRequest,
  ): Promise<CreateRecordingUploadsResponse> {
    return await this.client.requestJson<CreateRecordingUploadsResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/uploads`,
      request,
    );
  }

  /** Confirm uploaded chunks; the server checks storage and reports any still missing. */
  async completeRecordingChunks(
    workspaceId: string,
    recordingId: string,
    request: CompleteRecordingChunksRequest,
    timings?: {
      purpose: RecordingCapturePurpose;
      puts: ReadonlyArray<readonly [chunkNumber: number, durationMs: number]>;
    },
  ): Promise<CompleteRecordingChunksResponse> {
    return await this.client.requestJson<CompleteRecordingChunksResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/chunks/complete`,
      request,
      // Older servers validated the JSON body strictly but ignore extra query
      // keys. Upload observations must not affect whether audio is accepted.
      timings ? { putTimings: JSON.stringify(timings) } : {},
    );
  }

  /** Report completed client stages. Callers should not wait for this diagnostic write. */
  async reportRecordingTimings(
    workspaceId: string,
    recordingId: string,
    timings: RecordingClientTimings,
  ): Promise<void> {
    await this.client.requestJson<void>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/timings`,
      timings,
    );
  }

  /** End capture and start transcription. Finalizing again is safe. */
  async finalizeRecording(
    workspaceId: string,
    recordingId: string,
    request: FinalizeRecordingRequest,
  ): Promise<FinalizeRecordingResponse> {
    return await this.client.requestJson<FinalizeRecordingResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/finalize`,
      request,
    );
  }

  /**
   * Create the recording of a voice call (or get the one it has), for the
   * chat's agent to fetch exact stretches of what the caller said and
   * showed. Only the call's owner can. Its chunks go up through
   * `createRecordingUploads` and `completeRecordingChunks`, on the call
   * clock the answer anchors (`elapsedMilliseconds`; see
   * CreateCallRecordingRequest).
   */
  async createCallRecording(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: CreateCallRecordingRequest,
  ): Promise<CreateCallRecordingResponse> {
    return await this.client.requestJson<CreateCallRecordingResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/realtime/${encodeURIComponent(realtimeId)}/recording`,
      request,
    );
  }

  /**
   * Take a transcribed dictation into a chat instead of deleting it: the next
   * message sent there carries a reference to its audio. 404 when it is gone
   * and 409 when another chat took it, so its text is inserted once.
   */
  async takeDictation(
    workspaceId: string,
    recordingId: string,
    request: TakeDictationRequest,
  ): Promise<{ taken: boolean }> {
    return await this.client.requestJson<{ taken: boolean }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/take`,
      request,
    );
  }

  async listRecordingTranscriptVersions(
    workspaceId: string,
    recordingId: string,
    options: {
      /**
       * Hold the answer until this version (or, without `waitFor`, the newest)
       * is complete or failed, for at most this many seconds (at most 25).
       */
      waitSeconds?: number | undefined;
      /** The version to wait for. */
      waitFor?: string | undefined;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<RecordingTranscriptVersion[]> {
    const query: Record<string, string> = {};
    if (options.waitSeconds !== undefined) query.waitSeconds = String(options.waitSeconds);
    if (options.waitFor !== undefined) query.waitFor = options.waitFor;
    const response = await this.client.requestJson<ListRecordingTranscriptVersionsResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/transcripts`,
      undefined,
      query,
      options.signal ? { signal: options.signal } : {},
    );
    return response.versions;
  }

  /** Transcribe the recording again, optionally with another model, as a new version. */
  async createRecordingTranscript(
    workspaceId: string,
    recordingId: string,
    request: CreateRecordingTranscriptRequest = {},
  ): Promise<RecordingTranscriptVersion> {
    return await this.client.requestJson<RecordingTranscriptVersion>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/transcripts`,
      request,
    );
  }

  /** One page of a transcript: the current version unless `versionId` names another. */
  async getRecordingTranscript(
    workspaceId: string,
    recordingId: string,
    options: {
      versionId?: string;
      after?: number;
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<RecordingTranscriptPage> {
    return await this.client.requestJson<RecordingTranscriptPage>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/transcript`,
      undefined,
      {
        ...(options.versionId ? { version: options.versionId } : {}),
        ...(options.after !== undefined ? { after: String(options.after) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  /** Make a completed version the one everyone sees. */
  async setCurrentRecordingTranscript(
    workspaceId: string,
    recordingId: string,
    versionId: string,
  ): Promise<RecordingTranscriptVersion> {
    return await this.client.requestJson<RecordingTranscriptVersion>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/transcripts/${encodeURIComponent(versionId)}/current`,
    );
  }

  /** Name, merge or reassign speakers in one version (the current one by default). */
  async updateRecordingSpeakers(
    workspaceId: string,
    recordingId: string,
    request: UpdateRecordingSpeakersRequest,
    options: { versionId?: string } = {},
  ): Promise<UpdateRecordingSpeakersResponse> {
    return await this.client.requestJson<UpdateRecordingSpeakersResponse>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/speakers`,
      request,
      options.versionId ? { version: options.versionId } : {},
    );
  }

  /** Correct segment text in one version; `text: null` restores the original. */
  async updateRecordingSegments(
    workspaceId: string,
    recordingId: string,
    request: UpdateRecordingSegmentsRequest,
    options: { versionId?: string } = {},
  ): Promise<UpdateRecordingSegmentsResponse> {
    return await this.client.requestJson<UpdateRecordingSegmentsResponse>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/segments`,
      request,
      options.versionId ? { version: options.versionId } : {},
    );
  }

  /**
   * A short-lived link to one track's prepared audio; 409 `audio_not_ready`
   * while processing, `audio_deleted` once the meeting's audio is deleted.
   */
  async getRecordingTrackAudio(
    workspaceId: string,
    recordingId: string,
    trackNumber: number,
  ): Promise<RecordingTrackAudio> {
    return await this.client.requestJson<RecordingTrackAudio>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/tracks/${trackNumber}/audio`,
    );
  }

  /** The organization's people directory, used to name speakers. */
  async listRecordingPeople(
    workspaceId: string,
    options: { query?: string } = {},
  ): Promise<RecordingPerson[]> {
    const response = await this.client.requestJson<ListRecordingPeopleResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recording-people`,
      undefined,
      options.query ? { query: options.query } : {},
    );
    return response.people;
  }

  async createRecordingPerson(
    workspaceId: string,
    request: CreateRecordingPersonRequest,
  ): Promise<RecordingPerson> {
    return await this.client.requestJson<RecordingPerson>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recording-people`,
      request,
    );
  }

  /**
   * Agree to have a person's voice remembered, so later meetings suggest
   * them by voice. Members agree for themselves (`self`); for someone outside
   * the workspace, the caller confirms they agreed (`attested`). Needs the
   * workspace to recognize voices (`settings.recordings.voiceprints`).
   */
  async rememberRecordingPersonVoice(
    workspaceId: string,
    personId: string,
    request: RememberRecordingPersonVoiceRequest,
  ): Promise<RecordingPerson> {
    return await this.client.requestJson<RecordingPerson>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recording-people/${encodeURIComponent(personId)}/voice`,
      request,
    );
  }

  /** Forget a person's voice and withdraw their agreement. */
  async forgetRecordingPersonVoice(
    workspaceId: string,
    personId: string,
  ): Promise<RecordingPerson> {
    return await this.client.requestJson<RecordingPerson>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recording-people/${encodeURIComponent(personId)}/voice`,
    );
  }

  /** Transcription models this workspace can use, with their capabilities and default. */
  async listRecordingModels(workspaceId: string): Promise<ListRecordingModelsResponse> {
    return await this.client.requestJson<ListRecordingModelsResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recording-models`,
    );
  }

  /**
   * A grant to stream one track of a recording being captured to a live
   * model, for the live transcript preview. Only the person recording may.
   * `protocols` names the live protocols the caller speaks; without it the
   * server assumes `elevenlabs.scribe_realtime` and `openai.realtime`.
   */
  async createRecordingLiveSession(
    workspaceId: string,
    recordingId: string,
    request: CreateRecordingLiveSessionRequest,
    options: { protocols?: readonly RecordingLiveProtocol[] } = {},
  ): Promise<RecordingLiveSession> {
    return await this.client.requestJson<RecordingLiveSession>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/live-session`,
      request,
      options.protocols ? { protocols: options.protocols.join(",") } : {},
    );
  }

  /** Save finished live text for one track; a segment number sent again keeps its first copy. */
  async appendRecordingLiveSegments(
    workspaceId: string,
    recordingId: string,
    request: AppendRecordingLiveSegmentsRequest,
  ): Promise<{ saved: number; ended: boolean }> {
    return await this.client.requestJson<{ saved: number; ended: boolean }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/live-segments`,
      request,
    );
  }

  /** Live text saved after `after` (a sequence number), oldest first. */
  async listRecordingLiveSegments(
    workspaceId: string,
    recordingId: string,
    options: { after?: number } = {},
  ): Promise<ListRecordingLiveSegmentsResponse> {
    return await this.client.requestJson<ListRecordingLiveSegmentsResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/live-segments`,
      undefined,
      options.after ? { after: String(options.after) } : {},
    );
  }

  /** The meeting's notepad and written-up notes; a kind nobody has written is absent. */
  async listRecordingNotes(
    workspaceId: string,
    recordingId: string,
  ): Promise<ListRecordingNotesResponse> {
    return await this.client.requestJson<ListRecordingNotesResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/notes`,
    );
  }

  /**
   * Replace the notepad or the notes. Pass the revision you loaded as
   * `expectedRevision` (0 when there were none) to get 409 `notes_changed`
   * instead of overwriting a newer save.
   */
  async saveRecordingNote(
    workspaceId: string,
    recordingId: string,
    kind: RecordingNoteKind,
    request: SaveRecordingNoteRequest,
  ): Promise<RecordingNote> {
    return await this.client.requestJson<RecordingNote>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/notes/${encodeURIComponent(kind)}`,
      request,
    );
  }

  // Images pinned to a moment of a meeting. Reserve one to get a presigned PUT
  // URL, upload its bytes, then confirm; addRecordingImage below does all three.

  /**
   * Reserve an image of a meeting. Sending the same `imageId` again returns
   * the same image (with `upload.uploaded` once its bytes are stored).
   */
  async createRecordingImage(
    workspaceId: string,
    recordingId: string,
    request: CreateRecordingImageRequest,
  ): Promise<CreateRecordingImageResponse> {
    return await this.client.requestJson<CreateRecordingImageResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/images`,
      request,
    );
  }

  /** The image's bytes were PUT: show it in the meeting. */
  async completeRecordingImage(
    workspaceId: string,
    recordingId: string,
    imageId: string,
  ): Promise<RecordingImage> {
    const response = await this.client.requestJson<RecordingImageResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/images/${encodeURIComponent(imageId)}/complete`,
    );
    return response.image;
  }

  /** The meeting's images, in the order they appear in the recording, with short-lived links. */
  async listRecordingImages(
    workspaceId: string,
    recordingId: string,
  ): Promise<ListRecordingImagesResponse> {
    return await this.client.requestJson<ListRecordingImagesResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/images`,
    );
  }

  /** Remove an image from its meeting. Only the person who recorded it can. */
  async deleteRecordingImage(
    workspaceId: string,
    recordingId: string,
    imageId: string,
  ): Promise<void> {
    await this.client.requestJson<void>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/recordings/${encodeURIComponent(recordingId)}/images/${encodeURIComponent(imageId)}`,
      undefined,
      {},
      { responseType: "void" },
    );
  }
}

export type AddRecordingImageOptions = {
  client: Pick<OpenGeniRecordingsClient, "createRecordingImage" | "completeRecordingImage">;
  workspaceId: string;
  recordingId: string;
  /** A JPEG, PNG or WebP image, as a blob or its bytes. */
  image: Blob | Uint8Array;
  /** Its type; the blob's own type by default. Required for bytes. */
  mimeType?: RecordingImageMimeType;
  /** Where it belongs, in milliseconds of recorded time (paused time doesn't count). */
  positionMilliseconds: number;
  source: RecordingImageSource;
  /** A new id by default. Keep it to retry the same image after a failure. */
  imageId?: string;
  capturedAt?: Date;
  width?: number;
  height?: number;
  /** The window a screenshot shows: app, title, text and address. */
  context?: RecordingImageContext;
  fetchImpl?: typeof fetch;
  /**
   * Lowercase hex SHA-256 of the bytes. Web Crypto's by default; pass one
   * where it is missing, such as React Native's Hermes.
   */
  sha256?: (bytes: Uint8Array) => Promise<string>;
  signal?: AbortSignal;
};

/**
 * Add an image to a meeting: reserve it, PUT its bytes straight to storage
 * and confirm. When the server can't read the bytes back yet, it confirms
 * again a little later, uploading them once more before the last try.
 * Safe to call again with the same `imageId` after a failure.
 */
export async function addRecordingImage(
  options: AddRecordingImageOptions,
): Promise<RecordingImage> {
  const { image } = options;
  const mimeType = (options.mimeType ??
    (image instanceof Uint8Array ? "" : image.type)) as RecordingImageMimeType;
  if (!mimeType) throw new TypeError("addRecordingImage needs the image's type.");
  const bytes = image instanceof Uint8Array ? image : new Uint8Array(await image.arrayBuffer());
  if (bytes.byteLength === 0) throw new TypeError("addRecordingImage needs an image.");
  const imageId = options.imageId ?? crypto.randomUUID();
  const reserved = await options.client.createRecordingImage(
    options.workspaceId,
    options.recordingId,
    {
      imageId,
      positionMilliseconds: Math.max(0, Math.round(options.positionMilliseconds)),
      capturedAt: (options.capturedAt ?? new Date()).toISOString(),
      source: options.source,
      mimeType,
      byteLength: bytes.byteLength,
      sha256: await (options.sha256 ?? sha256Hex)(bytes),
      ...(options.width ? { width: Math.round(options.width) } : {}),
      ...(options.height ? { height: Math.round(options.height) } : {}),
      ...(options.context ? { context: options.context } : {}),
    },
  );
  const uploadUrl = reserved.upload.uploaded ? null : reserved.upload.url;
  const put = async (url: string): Promise<void> => {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "PUT",
      headers: reserved.upload.headers,
      body: bytes as unknown as BodyInit,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      throw new StorageUploadError(
        `Storage refused an image upload (HTTP ${response.status}).`,
        response.status,
      );
    }
  };
  if (uploadUrl) await put(uploadUrl);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await options.client.completeRecordingImage(
        options.workspaceId,
        options.recordingId,
        imageId,
      );
    } catch (error) {
      const wait = IMAGE_CONFIRM_RETRY_MILLISECONDS[attempt];
      if (wait === undefined || !imageNotStoredYet(error)) throw error;
      await waitFor(wait, options.signal);
      // The last try sends the bytes again, in case the first upload was lost.
      if (uploadUrl && attempt === IMAGE_CONFIRM_RETRY_MILLISECONDS.length - 1) {
        await put(uploadUrl);
      }
    }
  }
}

/** Waits before confirming an image again after the server could not read it yet. */
const IMAGE_CONFIRM_RETRY_MILLISECONDS = [500, 1_500] as const;

function imageNotStoredYet(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 409 &&
    error.retryable &&
    error.details?.code === "image_not_uploaded"
  );
}

async function waitFor(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

/**
 * The client calls a recorder needs. An {@link OpenGeniRecordingsClient}
 * satisfies it; the live calls are needed only for `liveTranscript`.
 */
export type RecordingTransport = Pick<
  OpenGeniRecordingsClient,
  | "createRecording"
  | "createRecordingUploads"
  | "completeRecordingChunks"
  | "finalizeRecording"
  | "deleteRecording"
> &
  /** Needed to rename a recording once the server has it. */
  Partial<Pick<OpenGeniRecordingsClient, "updateRecording" | "reportRecordingTimings">> &
  Partial<LiveTranscriptTransport>;

/** One encoded piece of one track, as captured. */
export type RecordingChunk = {
  recordingId: string;
  trackNumber: number;
  chunkNumber: number;
  bytes: Uint8Array;
  /** Lowercase hex SHA-256 of `bytes`. */
  sha256: string;
  /** When the chunk's audio starts, from the start of the recording. */
  startMilliseconds: number;
  durationMilliseconds: number;
};

/** A chunk the local store holds, without its bytes (read them with `readChunk`). */
export type StoredRecordingChunk = Omit<RecordingChunk, "bytes"> & {
  byteLength: number;
};

/** What the local store knows about a recording until the server has all of it. */
export type StoredRecording = {
  workspaceId: string;
  recordingId: string;
  /**
   * Who made it, as the app knows them (such as their sign-in email), so
   * their recordings can be found and removed when they sign out. Absent
   * when the app gave none; such a recording counts as anyone's.
   */
  ownerId?: string;
  create: CreateRecordingRequest;
  /** The server has the recording. */
  created: boolean;
  /** `stopped` once capture ended; the recording is then finalized after its last upload. */
  phase: "capturing" | "stopped";
  endedAt: string | null;
  /** Chunks captured so far per track number. */
  chunkCounts: Record<number, number>;
  /** A title given after the server had the recording, still to be sent. */
  pendingTitle?: string;
  /**
   * When the server answered that it no longer has the recording (deleted
   * there, by its owner or by retention) while this device still held audio
   * for it. The audio stays here for its owner: resume() leaves the recording
   * alone, since trying again on its own would only be refused again;
   * retry() asks the server once more, and discard() removes it.
   */
  gone?: string;
  updatedAt: number;
};

/**
 * Durable local storage for chunks that are not confirmed by the server yet.
 * Listing returns chunk details only, so a long recording that waited
 * offline is never read into memory at once; bytes are read one chunk at a
 * time as they are sent.
 */
export interface RecordingChunkStore {
  putRecording(recording: StoredRecording): Promise<void>;
  getRecording(recordingId: string): Promise<StoredRecording | null>;
  listRecordings(): Promise<StoredRecording[]>;
  /** Removes the recording and every chunk it still has. */
  deleteRecording(recordingId: string): Promise<void>;
  putChunk(chunk: RecordingChunk): Promise<void>;
  /** Every stored chunk of the recording, ordered by track then chunk number. */
  listChunks(recordingId: string): Promise<StoredRecordingChunk[]>;
  /** One stored chunk's bytes; null once it is gone. */
  readChunk(
    recordingId: string,
    trackNumber: number,
    chunkNumber: number,
  ): Promise<Uint8Array | null>;
  deleteChunks(recordingId: string, trackNumber: number, chunkNumbers: number[]): Promise<void>;
}

export type RecordingUploadStatus = {
  recordingId: string;
  /** The server has the recording, so it shows in recording lists. */
  created: boolean;
  /**
   * The title the server named the recording with itself when it created
   * it, such as its owner's calendar event at the time; absent when it kept
   * the one it was given or has none yet.
   */
  serverTitle?: string;
  /** Chunks stored locally and not confirmed by the server yet. */
  pendingChunks: number;
  pendingBytes: number;
  /** A transfer is running now. */
  uploading: boolean;
  /** The last transfer failed and will be retried; null once a retry succeeds. */
  retryingAfterError: string | null;
  /**
   * With `retryingAfterError`: whether that failure came while the device
   * was demonstrably online. True when the server or storage answered with an
   * HTTP error, or when storage could not be reached right after the API
   * answered (as when storage refuses this page's cross-origin upload); false
   * when nothing answered, as when the connection is down. Either way the
   * audio stays on this device and the upload keeps retrying. Absent when not
   * retrying.
   */
  retryingWhileOnline?: boolean;
  /** A failure retrying cannot fix, such as the recording being deleted elsewhere. */
  failed: { code: string; message: string } | null;
  /**
   * Uploads to storage failing in a row (the API answered, storage did not
   * take the audio): how many, since when and the last failure as this
   * device saw it. The audio stays here and the upload keeps retrying.
   * Absent once an upload to storage gets through. Sent with the next
   * reservation so the server records why audio stopped arriving.
   */
  storageFailure?: RecordingStorageFailure;
  finalized: boolean;
  /**
   * Capture ended before any audio was recorded (stopped at once, or the app was
   * killed first), so the empty recording was removed instead of finalized.
   */
  discarded: boolean;
};

const UPLOAD_BATCH = 50;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * The failure code of an upload the server refused because it no longer has
 * the recording. Its audio is kept on this device ({@link StoredRecording.gone}).
 */
export const RECORDING_GONE = "recording_gone";
const RECORDING_GONE_MESSAGE =
  "The server no longer has this recording; its audio is kept on this device.";

/**
 * The failure code of an upload stopped because the local store lists a
 * chunk whose audio it can no longer read. Everything else stays stored.
 */
export const RECORDING_CHUNK_UNREADABLE = "chunk_unreadable";

/** Uploads to storage failing this many times in a row mean storage can't be reached from here. */
export const RECORDING_STORAGE_UNREACHABLE_FAILURES = 3;

/**
 * Whether this device can't reach storage: uploads to it keep failing while
 * the API still answers (not merely offline). The audio stays on the device
 * and is sent once storage is back, so this is something to tell people,
 * not a failure.
 */
export function recordingStorageUnreachable(
  status: RecordingUploadStatus | null | undefined,
): boolean {
  if (!status || status.failed || status.finalized || status.discarded) return false;
  if ((status.storageFailure?.failures ?? 0) < RECORDING_STORAGE_UNREACHABLE_FAILURES) return false;
  return status.retryingAfterError === null || status.retryingWhileOnline === true;
}

export type RecordingUploaderOptions = {
  client: RecordingTransport;
  store: RecordingChunkStore;
  /** Used for the presigned PUTs. Defaults to the global fetch. */
  fetch?: typeof fetch;
  onStatus?: (status: RecordingUploadStatus) => void;
  /** Recordings another live recorder owns; resume() leaves them alone. Defaults to Web Locks. */
  isCaptureActive?: (recordingId: string) => Promise<boolean>;
  /** Overridable for tests. */
  sleep?: (milliseconds: number) => Promise<void>;
};

type Pump = {
  running: Promise<void> | null;
  again: boolean;
  status: RecordingUploadStatus;
  waiters: Array<() => void>;
  wake: (() => void) | null;
  backoff: number;
  stoppedAtMs?: number;
  lastPutAtMs?: number;
  /** The next pass was asked for by retry(): it may ask the server about a recording it no longer had. */
  retried?: boolean;
};

class PermanentRecordingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "PermanentRecordingError";
  }
}

/**
 * A presigned storage upload that failed after the API had just answered:
 * storage refused it (an HTTP error) or couldn't be reached from this page.
 * Retried like any other failure; the device is online.
 */
class StorageUploadError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "StorageUploadError";
  }
}

/** Whether a retried failure shows the device is online: something answered. */
function failedWhileOnline(error: unknown): boolean {
  if (error instanceof StorageUploadError) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status > 0;
}

/**
 * Pushes locally stored chunks to the server and finalizes stopped
 * recordings. One uploader can serve many recordings; each runs serially.
 */
export class RecordingUploader {
  private readonly pumps = new Map<string, Pump>();
  /** The last metadata write per recording; each write waits for the one before. */
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(status: RecordingUploadStatus) => void>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private disposed = false;
  /** False once a server from before `lastStorageFailure` refused it. */
  private sendStorageFailures = true;
  private readonly onOnline = () => {
    for (const pump of this.pumps.values()) pump.wake?.();
  };

  constructor(private readonly options: RecordingUploaderOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep =
      options.sleep ?? ((milliseconds) => new Promise((done) => setTimeout(done, milliseconds)));
    if (options.onStatus) this.listeners.add(options.onStatus);
    globalThis.addEventListener?.("online", this.onOnline);
  }

  /** Listen to upload progress of every recording; returns an unsubscribe function. */
  subscribe(listener: (status: RecordingUploadStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Read, change and write one recording's stored record with no other write to
   * it in between. Capture (chunk counts), stop (phase) and the upload pass
   * (created) all update the same record concurrently; without this a slower
   * write would put back a copy that loses the other's change, such as a stop.
   */
  private async mutate(
    recordingId: string,
    change: (recording: StoredRecording) => StoredRecording | null,
  ): Promise<StoredRecording | null> {
    const store = this.options.store;
    return await this.exclusive(recordingId, async () => {
      const current = await store.getRecording(recordingId);
      if (!current) return null;
      const changed = change(current);
      if (!changed) return current;
      await store.putRecording(changed);
      return changed;
    });
  }

  /**
   * Run `work` with no other change to this recording's stored record in
   * between. Discarding takes a turn too, so a change already reading the
   * record can't write it back after the recording was thrown away.
   */
  private async exclusive<T>(recordingId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(recordingId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.writes.set(recordingId, next);
    try {
      return await next;
    } finally {
      if (this.writes.get(recordingId) === next) this.writes.delete(recordingId);
    }
  }

  /** Stop background work. Stored chunks stay for a later resume(). */
  dispose(): void {
    this.disposed = true;
    globalThis.removeEventListener?.("online", this.onOnline);
    for (const pump of this.pumps.values()) pump.wake?.();
  }

  /** Remember a new recording locally and start telling the server about it. */
  async begin(
    recording: Omit<StoredRecording, "created" | "updatedAt" | "phase" | "endedAt" | "chunkCounts">,
  ): Promise<void> {
    await this.options.store.putRecording({
      ...recording,
      created: false,
      phase: "capturing",
      endedAt: null,
      chunkCounts: Object.fromEntries(
        recording.create.tracks.map((track) => [track.trackNumber, 0]),
      ),
      updatedAt: Date.now(),
    });
    this.kick(recording.recordingId);
  }

  /**
   * Give a recording a new title. Before the server has the recording, the
   * title goes out when it is created; after, with the next upload pass, so a
   * dropped connection only delays it. Once the recording is finalized and its
   * local copy is gone, the server is updated directly.
   */
  async rename(workspaceId: string, recordingId: string, title: string): Promise<void> {
    const stored = await this.mutate(recordingId, (recording) => {
      // A name someone gives is theirs, not a guess for the server to replace.
      const { titleSource: _guess, ...create } = recording.create;
      return {
        ...recording,
        create: { ...create, title },
        ...(recording.created ? { pendingTitle: title } : {}),
        updatedAt: Date.now(),
      };
    });
    if (stored) {
      this.kick(recordingId);
      return;
    }
    const client = this.options.client;
    if (!client.updateRecording) {
      throw new Error("This recordings client can't rename a recording (no updateRecording).");
    }
    await client.updateRecording(workspaceId, recordingId, { title });
  }

  /** Store one captured chunk locally, then upload it in the background. */
  async addChunk(chunk: RecordingChunk): Promise<void> {
    const store = this.options.store;
    await store.putChunk(chunk);
    await this.mutate(chunk.recordingId, (recording) => {
      const count = Math.max(recording.chunkCounts[chunk.trackNumber] ?? 0, chunk.chunkNumber + 1);
      return {
        ...recording,
        chunkCounts: { ...recording.chunkCounts, [chunk.trackNumber]: count },
        updatedAt: Date.now(),
      };
    });
    this.kick(chunk.recordingId);
  }

  /**
   * Capture is over: upload what is left, then finalize, which starts
   * transcription. Resolves once the server has every chunk, retrying while
   * offline; pass a signal to stop waiting (the upload continues).
   */
  async finish(
    recordingId: string,
    options: { endedAt?: Date; signal?: AbortSignal; stoppedAtMs?: number } = {},
  ): Promise<RecordingUploadStatus> {
    const stoppedAtMs = options.stoppedAtMs ?? performance.now();
    const pump = this.pumps.get(recordingId);
    if (pump) pump.stoppedAtMs ??= stoppedAtMs;
    await this.mutate(recordingId, (recording) =>
      recording.phase === "capturing"
        ? {
            ...recording,
            phase: "stopped",
            endedAt: (options.endedAt ?? new Date()).toISOString(),
            updatedAt: Date.now(),
          }
        : null,
    );
    return await this.settled(recordingId, options.signal, stoppedAtMs);
  }

  /** Throw a recording away: its local chunks and whatever the server already has. */
  async discard(recordingId: string): Promise<void> {
    const store = this.options.store;
    const recording = await this.exclusive(recordingId, async () => {
      const current = await store.getRecording(recordingId);
      await store.deleteRecording(recordingId);
      return current;
    });
    this.pumps.delete(recordingId);
    if (recording?.created) {
      await this.options.client
        .deleteRecording(recording.workspaceId, recordingId)
        .catch((error: unknown) => {
          if ((error as { status?: unknown }).status !== 404) throw error;
        });
    }
  }

  /**
   * Finish every recording an earlier page or app run left behind: upload its
   * stored chunks and finalize it with what was captured. Recordings a live
   * recorder still owns are skipped, and so are those `only` leaves out, such
   * as another feature's recordings sharing the same store.
   */
  async resume(
    options: { only?: (recording: StoredRecording) => boolean } = {},
  ): Promise<string[]> {
    const store = this.options.store;
    const resumed: string[] = [];
    for (const recording of await store.listRecordings()) {
      if (options.only && !options.only(recording)) continue;
      // The server no longer has it: its audio waits here for its owner.
      if (recording.gone) continue;
      if (await this.captureActive(recording.recordingId)) continue;
      if (recording.phase === "capturing") {
        await this.mutate(recording.recordingId, (current) =>
          current.phase === "capturing"
            ? {
                ...current,
                phase: "stopped",
                endedAt: new Date(current.updatedAt).toISOString(),
                updatedAt: Date.now(),
              }
            : null,
        );
      }
      resumed.push(recording.recordingId);
      this.kick(recording.recordingId);
    }
    return resumed;
  }

  status(recordingId: string): RecordingUploadStatus | null {
    return this.pumps.get(recordingId)?.status ?? null;
  }

  /**
   * Try a recording again after a failure retrying couldn't fix, once its
   * cause is fixed (credits added, a model chosen). Its audio stays stored
   * here until the server has it, so nothing is lost by failing. False when
   * this uploader holds no failed upload for it.
   */
  retry(recordingId: string): boolean {
    const pump = this.pumps.get(recordingId);
    if (!pump?.status.failed) return false;
    pump.retried = true;
    this.kick(recordingId);
    return true;
  }

  /** The finalize result, once a finished recording is on the server. */
  readonly finalized = new Map<string, FinalizeRecordingResponse>();

  private async captureActive(recordingId: string): Promise<boolean> {
    if (this.options.isCaptureActive) return await this.options.isCaptureActive(recordingId);
    return await recordingLockHeld(recordingId);
  }

  private async settled(
    recordingId: string,
    signal?: AbortSignal,
    stoppedAtMs?: number,
  ): Promise<RecordingUploadStatus> {
    const pump = this.kick(recordingId, stoppedAtMs);
    for (;;) {
      signal?.throwIfAborted();
      if (pump.status.finalized || pump.status.discarded || pump.status.failed) {
        return pump.status;
      }
      await new Promise<void>((done, fail) => {
        const onAbort = () => fail(signal!.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        pump.waiters.push(() => {
          signal?.removeEventListener("abort", onAbort);
          done();
        });
      });
    }
  }

  private kick(recordingId: string, stoppedAtMs?: number): Pump {
    let pump = this.pumps.get(recordingId);
    if (!pump) {
      pump = {
        running: null,
        again: false,
        wake: null,
        backoff: MIN_BACKOFF_MS,
        waiters: [],
        status: {
          recordingId,
          created: false,
          pendingChunks: 0,
          pendingBytes: 0,
          uploading: false,
          retryingAfterError: null,
          failed: null,
          finalized: false,
          discarded: false,
        },
      };
      this.pumps.set(recordingId, pump);
    }
    if (stoppedAtMs !== undefined) pump.stoppedAtMs ??= stoppedAtMs;
    // A new pass is a new attempt: what failed before says nothing about it,
    // so whoever waits for this pass waits for its own result.
    if (pump.status.failed) this.update(pump, { failed: null });
    pump.again = true;
    pump.wake?.();
    this.startPump(recordingId, pump);
    return pump;
  }

  private startPump(recordingId: string, pump: Pump): void {
    if (pump.running || this.disposed) return;
    pump.running = this.run(recordingId, pump).finally(() => {
      pump.running = null;
      // A kick that landed after the last pass decided it was done, but before
      // this cleanup ran, found the pump still running: serve it now.
      if (pump.again) this.startPump(recordingId, pump);
    });
  }

  private update(pump: Pump, patch: Partial<RecordingUploadStatus>): void {
    pump.status = { ...pump.status, ...patch };
    for (const listener of this.listeners) listener(pump.status);
    const waiters = pump.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private async run(recordingId: string, pump: Pump): Promise<void> {
    while (pump.again && !this.disposed) {
      pump.again = false;
      try {
        const done = await this.step(recordingId, pump);
        pump.backoff = MIN_BACKOFF_MS;
        if (pump.status.retryingAfterError) {
          const { retryingWhileOnline: _settled, ...rest } = pump.status;
          pump.status = rest;
          this.update(pump, { retryingAfterError: null });
        }
        if (done) return;
      } catch (error) {
        if (error instanceof PermanentRecordingError) {
          // Passes asked for before it failed would only fail the same way;
          // the next kick, such as retry(), starts again.
          pump.again = false;
          let failed = { code: error.code, message: error.message };
          if (error.status === 404) {
            // The server no longer has a recording it had: remember it, so
            // no later page keeps asking, and keep the audio for its owner.
            const kept = await this.mutate(recordingId, (current) =>
              current.created && !current.gone
                ? { ...current, gone: new Date().toISOString(), updatedAt: Date.now() }
                : null,
            ).catch(() => null);
            if (kept?.gone) failed = { code: RECORDING_GONE, message: RECORDING_GONE_MESSAGE };
          }
          this.update(pump, {
            uploading: false,
            failed,
          });
          return;
        }
        this.update(pump, {
          uploading: false,
          retryingAfterError: errorMessage(error),
          retryingWhileOnline: failedWhileOnline(error),
        });
        const delay = pump.backoff;
        pump.backoff = Math.min(pump.backoff * 2, MAX_BACKOFF_MS);
        await new Promise<void>((done) => {
          const finish = () => {
            pump.wake = null;
            done();
          };
          pump.wake = finish;
          void this.sleep(delay).then(finish);
        });
        pump.again = true;
      }
    }
  }

  /** One pass: create, upload everything stored, finalize when stopped. True when nothing is left. */
  private async step(recordingId: string, pump: Pump): Promise<boolean> {
    const { store, client } = this.options;
    const retried = pump.retried === true;
    pump.retried = false;
    let recording = await store.getRecording(recordingId);
    if (!recording) {
      // Finalized earlier (its local copy is removed then) or discarded: nothing is left to send.
      this.update(pump, {
        pendingChunks: 0,
        pendingBytes: 0,
        uploading: false,
        finalized: true,
      });
      return true;
    }
    if (recording.gone) {
      // Only asked again on request: a new chunk or another page would only
      // be refused again.
      if (!retried) throw new PermanentRecordingError(RECORDING_GONE, RECORDING_GONE_MESSAGE, 404);
      recording =
        (await this.mutate(recordingId, (current) => {
          const { gone: _asked, ...rest } = current;
          return { ...rest, updatedAt: Date.now() };
        })) ?? recording;
    }
    if (!recording.created) {
      const workspaceId = recording.workspaceId;
      const sent = recording.create;
      const refused = (error: unknown) =>
        error instanceof PermanentRecordingError && error.status === 400;
      const made = await guarded(() => client.createRecording(workspaceId, sent)).catch(
        async (error: unknown) => {
          if (!refused(error)) throw error;
          const { callApp, ...withoutCallApp } = sent;
          if (callApp !== undefined) {
            // A server from before callApp refuses it: sent without it.
            const older = await guarded(() => client.createRecording(workspaceId, withoutCallApp))
              .then((value) => ({ value }))
              .catch((again: unknown) => {
                if (refused(again)) return null;
                throw again;
              });
            if (older) return older.value;
          }
          // A server from before titleSource (or calendarEvent) refuses the
          // field: the recording is sent without them, as every one was then.
          if (sent.titleSource === undefined && sent.calendarEvent === undefined) throw error;
          const {
            titleSource: _unknownThere,
            calendarEvent: _unknownToo,
            ...oldest
          } = withoutCallApp;
          return await guarded(() => client.createRecording(workspaceId, oldest));
        },
      );
      recording = await this.mutate(recordingId, (current) => ({
        ...current,
        created: true,
        // Renamed while the server was creating it: send the newer title too.
        ...(current.create.title !== sent.title && current.create.title !== undefined
          ? { pendingTitle: current.create.title }
          : {}),
        updatedAt: Date.now(),
      }));
      if (!recording) {
        // Discarded while the server was creating it: discard saw no server
        // copy to remove, so remove the one just made.
        await guarded(() => client.deleteRecording(workspaceId, recordingId)).catch(
          (error: unknown) => {
            if (error instanceof PermanentRecordingError && error.status === 404) return;
            throw error;
          },
        );
        this.update(pump, {
          pendingChunks: 0,
          pendingBytes: 0,
          uploading: false,
          discarded: true,
        });
        return true;
      }
      // Named by the server, such as after a calendar event: the recorder shows it.
      if (
        made?.titleSource === "calendar" &&
        made.title !== sent.title &&
        recording.create.title === sent.title
      ) {
        this.update(pump, { serverTitle: made.title });
      }
    }
    if (!pump.status.created) this.update(pump, { created: true });
    if (recording.pendingTitle !== undefined) {
      const title = recording.pendingTitle;
      const workspaceId = recording.workspaceId;
      const update = client.updateRecording?.bind(client);
      // A title the server refuses for good is dropped; it never holds up the audio.
      if (update) {
        await guarded(() => update(workspaceId, recordingId, { title })).catch((error: unknown) => {
          if (!(error instanceof PermanentRecordingError)) throw error;
        });
      }
      recording =
        (await this.mutate(recordingId, (current) => {
          if (current.pendingTitle !== title) return null;
          const { pendingTitle: _sent, ...rest } = current;
          return { ...rest, updatedAt: Date.now() };
        })) ?? recording;
    }
    // A native recorder writes each chunk file where the store keeps it before
    // capture counts it. While capturing, send only counted chunks: otherwise a
    // chunk could be uploaded and removed before capture reads it, and the
    // recording would be finalized without it. The record is read before each
    // listing, so a stopped recording's listing holds everything it captured.
    // The highest chunk of each track this pass saw stored, so a stopped
    // recording is never finalized, or removed as empty, with counts short of
    // the audio this device holds (as when two pages wrote its record at once).
    const stored = new Map<number, number>();
    const pending = async () => {
      const current: StoredRecording = (await store.getRecording(recordingId)) ?? recording!;
      recording = current;
      const listed = await store.listChunks(recordingId);
      for (const chunk of listed) {
        stored.set(
          chunk.trackNumber,
          Math.max(stored.get(chunk.trackNumber) ?? 0, chunk.chunkNumber + 1),
        );
      }
      if (current.phase !== "capturing") return listed;
      return listed.filter(
        (chunk) => chunk.chunkNumber < (current.chunkCounts[chunk.trackNumber] ?? 0),
      );
    };
    let chunks = await pending();
    this.update(pump, {
      pendingChunks: chunks.length,
      pendingBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
      uploading: chunks.length > 0,
    });
    let alreadyFinalized = false;
    while (chunks.length > 0) {
      const trackNumber = chunks[0]!.trackNumber;
      const batch = chunks
        .filter((chunk) => chunk.trackNumber === trackNumber)
        .slice(0, UPLOAD_BATCH);
      try {
        await this.uploadBatch(recording, batch, pump);
      } catch (error) {
        // Another device or an earlier attempt already finalized it: the server has what it needs.
        if (error instanceof PermanentRecordingError && error.code === "not_capturing") {
          alreadyFinalized = true;
          break;
        }
        throw error;
      }
      chunks = await pending();
      this.update(pump, {
        pendingChunks: chunks.length,
        pendingBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
      });
    }
    this.update(pump, { uploading: false });
    if (recording.phase !== "stopped") return !pump.again;
    const counted = recording.chunkCounts;
    if ([...stored].some(([track, count]) => count > (counted[track] ?? 0))) {
      recording =
        (await this.mutate(recordingId, (current) => {
          const chunkCounts = { ...current.chunkCounts };
          for (const [track, count] of stored) {
            chunkCounts[track] = Math.max(chunkCounts[track] ?? 0, count);
          }
          return { ...current, chunkCounts, updatedAt: Date.now() };
        })) ?? recording;
    }
    const captured = Object.values(recording.chunkCounts).reduce((sum, count) => sum + count, 0);
    if (captured === 0 && !alreadyFinalized) {
      await this.removeEmpty(recording, pump);
      return true;
    }
    const finalizeStarted = performance.now();
    const finalized = await guarded(() =>
      client.finalizeRecording(recording!.workspaceId, recordingId, {
        ...(recording!.endedAt ? { endedAt: recording!.endedAt } : {}),
        tracks: Object.entries(recording!.chunkCounts).map(([track, chunkCount]) => ({
          trackNumber: Number(track),
          chunkCount,
        })),
      }),
    ).catch((error: unknown) => {
      if (alreadyFinalized && error instanceof PermanentRecordingError) return null;
      // Ended on the server without this device (it went quiet too long):
      // the server keeps what arrived, and nothing more can be added.
      if (error instanceof PermanentRecordingError && error.code === "already_finalized") {
        return null;
      }
      if (error instanceof PermanentRecordingError && error.code === "empty_recording") {
        return "empty" as const;
      }
      throw error;
    });
    if (finalized === "empty") {
      await this.removeEmpty(recording, pump);
      return true;
    }
    if (finalized) {
      this.finalized.set(recordingId, finalized);
      const finalizeMs = performance.now() - finalizeStarted;
      const stopToLastPutMs =
        pump.stoppedAtMs === undefined
          ? undefined
          : Math.max(0, (pump.lastPutAtMs ?? pump.stoppedAtMs) - pump.stoppedAtMs);
      void Promise.resolve()
        .then(() =>
          client.reportRecordingTimings?.(recording!.workspaceId, recordingId, {
            purpose: recording!.create.purpose ?? "meeting",
            stopToLastPutMs,
            finalizeMs,
          }),
        )
        .catch(() => undefined);
    }
    await store.deleteRecording(recordingId);
    this.update(pump, { pendingChunks: 0, pendingBytes: 0, finalized: true });
    return true;
  }

  /** Remove a recording that ended without any audio, on the server and here. */
  private async removeEmpty(recording: StoredRecording, pump: Pump): Promise<void> {
    const { client, store } = this.options;
    if (recording.created) {
      await guarded(() =>
        client.deleteRecording(recording.workspaceId, recording.recordingId),
      ).catch((error: unknown) => {
        // Already gone (deleted elsewhere): nothing is left to remove there.
        if (error instanceof PermanentRecordingError && error.status === 404) return;
        throw error;
      });
    }
    await store.deleteRecording(recording.recordingId);
    this.update(pump, { pendingChunks: 0, pendingBytes: 0, discarded: true });
  }

  private async uploadBatch(
    recording: StoredRecording,
    batch: StoredRecordingChunk[],
    pump: Pump,
  ): Promise<void> {
    const { client, store } = this.options;
    const trackNumber = batch[0]!.trackNumber;
    const request: CreateRecordingUploadsRequest = {
      trackNumber,
      chunks: batch.map((chunk) => ({
        chunkNumber: chunk.chunkNumber,
        byteLength: chunk.byteLength,
        sha256: chunk.sha256,
        startMilliseconds: Math.max(0, Math.round(chunk.startMilliseconds)),
        durationMilliseconds: Math.max(0, Math.round(chunk.durationMilliseconds)),
      })),
    };
    const reserve = (body: CreateRecordingUploadsRequest) =>
      guarded(() =>
        client.createRecordingUploads(recording.workspaceId, recording.recordingId, body),
      );
    const failure = this.sendStorageFailures ? pump.status.storageFailure : undefined;
    const { uploads } = failure
      ? await reserve({ ...request, lastStorageFailure: failure }).catch(async (error: unknown) => {
          // A server from before lastStorageFailure refuses it: sent without it from now on.
          if (!(error instanceof PermanentRecordingError && error.status === 400)) throw error;
          this.sendStorageFailures = false;
          return await reserve(request);
        })
      : await reserve(request);
    const byNumber = new Map(batch.map((chunk) => [chunk.chunkNumber, chunk]));
    const put: number[] = [];
    const measured: Array<readonly [number, number]> = [];
    for (const upload of uploads) {
      const chunk = byNumber.get(upload.chunkNumber);
      if (!chunk) continue;
      if (upload.uploaded || !upload.url) {
        put.push(upload.chunkNumber);
        continue;
      }
      const bytes = await store.readChunk(recording.recordingId, trackNumber, chunk.chunkNumber);
      if (!bytes) {
        // Gone since the listing (another uploader confirmed it): the next pass lists again.
        const listed = await store.listChunks(recording.recordingId);
        const still = listed.some(
          (other) => other.trackNumber === trackNumber && other.chunkNumber === chunk.chunkNumber,
        );
        if (!still) continue;
        // Listed but unreadable: listing again would only find it again. Stop
        // here and keep everything stored, rather than loop or count the
        // recording as empty.
        throw new PermanentRecordingError(
          RECORDING_CHUNK_UNREADABLE,
          `Audio piece ${chunk.chunkNumber} of track ${trackNumber} is stored on this device but can't be read.`,
        );
      }
      const putStarted = performance.now();
      // The API answered just now, so a PUT that can't reach storage at all
      // (a cross-origin refusal reads the same as a dropped connection here)
      // is storage refusing this page, not this device being offline.
      const response = await this.fetchImpl(upload.url, {
        method: "PUT",
        headers: upload.headers,
        body: bytes as unknown as BodyInit,
      }).catch((error: unknown) => {
        this.storageFailed(pump, null, errorName(error));
        throw new StorageUploadError(errorMessage(error), null);
      });
      if (!response.ok) {
        this.storageFailed(pump, response.status, null);
        // An expired or refused URL: the next pass reserves again and gets a fresh one.
        throw new StorageUploadError(
          `Storage refused a chunk upload (HTTP ${response.status}).`,
          response.status,
        );
      }
      if (pump.status.storageFailure) {
        const { storageFailure: _through, ...rest } = pump.status;
        pump.status = rest;
        this.update(pump, {});
      }
      pump.lastPutAtMs = performance.now();
      measured.push([upload.chunkNumber, Math.round(pump.lastPutAtMs - putStarted)]);
      put.push(upload.chunkNumber);
    }
    if (put.length === 0) return;
    const result = await guarded(() =>
      client.completeRecordingChunks(
        recording.workspaceId,
        recording.recordingId,
        {
          trackNumber,
          chunkNumbers: put,
        },
        measured.length
          ? { purpose: recording.create.purpose ?? "meeting", puts: measured }
          : undefined,
      ),
    );
    if (result.uploaded.length > 0) {
      await store.deleteChunks(recording.recordingId, trackNumber, result.uploaded);
    }
    if (result.missing.length > 0) {
      throw new Error(`${result.missing.length} chunk(s) did not reach storage; retrying.`);
    }
  }

  /** One more upload to storage failed: count it, for the status and the next reservation. */
  private storageFailed(pump: Pump, status: number | null, error: string | null): void {
    const at = new Date().toISOString();
    const previous = pump.status.storageFailure;
    this.update(pump, {
      storageFailure: {
        failures: Math.min((previous?.failures ?? 0) + 1, 1_000_000),
        since: previous?.since ?? at,
        at,
        status,
        error: error === null ? null : error.slice(0, 300),
      },
    });
  }
}

/** An error as `Name: message`, for diagnosis. */
function errorName(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/** Turn API refusals that retrying cannot fix into a permanent error. */
/**
 * Refusals that time or a fresh credential fix: an expired or not yet loaded
 * sign-in, a timeout, and rate limiting. The recording itself is fine, so
 * these are retried with backoff instead of failing the upload.
 */
const RETRYABLE_REFUSALS = new Set([401, 408, 425, 429]);

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    const retryable = (error as { retryable?: unknown }).retryable;
    if (
      typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      retryable !== true &&
      !RETRYABLE_REFUSALS.has(status)
    ) {
      const details = (error as { details?: { code?: unknown } }).details;
      const code =
        typeof details?.code === "string"
          ? details.code
          : typeof (error as { code?: unknown }).code === "string"
            ? String((error as { code: string }).code)
            : `http_${status}`;
      throw new PermanentRecordingError(code, errorMessage(error), status);
    }
    throw error;
  }
}

/** The largest piece {@link uploadRecordingAudio} sends in one upload. */
export const RECORDING_AUDIO_UPLOAD_PIECE_BYTES = 8 * 1024 * 1024;

export type UploadRecordingAudioOptions = {
  uploader: RecordingUploader;
  workspaceId: string;
  /** Who is sending it; see {@link StoredRecording.ownerId}. */
  ownerId?: string;
  /** One encoded audio file, such as a recorder's WebM or a phone's AAC. */
  audio: Blob;
  /** Its type; the blob's own type by default. */
  mimeType?: string;
  /** How long it plays. Read from an MP4 (M4A) file when omitted; 0 otherwise. */
  durationMilliseconds?: number;
  /** A new id by default. */
  recordingId?: string;
  /** What the recording is, as at the start of a capture. */
  create?: Omit<CreateRecordingRequest, "recordingId" | "tracks" | "startedAt"> & {
    startedAt?: string;
  };
  /** What the audio was recorded from. Default: the microphone. */
  source?: RecordingCaptureSource;
  /**
   * Called once every piece is saved on the device, before the upload is
   * waited for. From then on the recording survives the app closing: the
   * uploader's resume finishes it on the next start.
   */
  onStored?: (recordingId: string) => void;
  /** Stop waiting for the upload (it continues in the background). */
  signal?: AbortSignal;
};

/**
 * Send audio the app already has, such as a file or speech kept on the
 * device, as a new one-track recording. It goes the way live capture does:
 * stored locally first and uploaded in the background, so a dropped
 * connection only delays it. Resolves as {@link RecordingUploader.finish}
 * does, once the server has it and transcription has started.
 */
export async function uploadRecordingAudio(
  options: UploadRecordingAudioOptions,
): Promise<RecordingUploadStatus> {
  const mimeType = options.mimeType || options.audio.type;
  if (!mimeType) throw new TypeError("uploadRecordingAudio needs the audio's type.");
  const bytes = new Uint8Array(await options.audio.arrayBuffer());
  if (bytes.byteLength === 0) throw new TypeError("uploadRecordingAudio needs audio.");
  const recordingId = options.recordingId ?? crypto.randomUUID();
  const duration = Math.max(
    0,
    Math.round(options.durationMilliseconds ?? audioFileDurationMilliseconds(bytes) ?? 0),
  );
  const { startedAt, ...create } = options.create ?? {};
  // A given start, else the date the file says it was recorded, else it ended
  // just now. Either way it lasts as long as the audio plays, not as long as
  // it took to bring in.
  const now = Date.now();
  const recorded = audioFileCreatedAt(bytes)?.getTime();
  const startedAtMilliseconds = startedAt
    ? Date.parse(startedAt)
    : recorded !== undefined && recorded + duration <= now + 60_000
      ? recorded
      : now - duration;
  if (!Number.isFinite(startedAtMilliseconds)) {
    throw new TypeError("uploadRecordingAudio needs a valid startedAt.");
  }
  await options.uploader.begin({
    workspaceId: options.workspaceId,
    ...(options.ownerId ? { ownerId: options.ownerId } : {}),
    recordingId,
    create: {
      ...create,
      recordingId,
      startedAt: new Date(startedAtMilliseconds).toISOString(),
      tracks: [{ trackNumber: 0, source: options.source ?? "microphone", mimeType }],
    },
  });
  // Pieces of one file concatenate back into it, as a recorder's chunks do.
  const pieces = Math.max(1, Math.ceil(bytes.byteLength / RECORDING_AUDIO_UPLOAD_PIECE_BYTES));
  for (let index = 0; index < pieces; index += 1) {
    const from = index * RECORDING_AUDIO_UPLOAD_PIECE_BYTES;
    const piece = bytes.subarray(
      from,
      Math.min(bytes.byteLength, from + RECORDING_AUDIO_UPLOAD_PIECE_BYTES),
    );
    const start = Math.round((duration * from) / bytes.byteLength);
    const end = Math.round((duration * (from + piece.byteLength)) / bytes.byteLength);
    await options.uploader.addChunk({
      recordingId,
      trackNumber: 0,
      chunkNumber: index,
      bytes: piece,
      sha256: await sha256Hex(piece),
      startMilliseconds: start,
      durationMilliseconds: end - start,
    });
  }
  options.onStored?.(recordingId);
  return await options.uploader.finish(recordingId, {
    endedAt: new Date(startedAtMilliseconds + duration),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/**
 * The recordings this device still holds for `ownerId` (theirs, and those
 * with no owner), or for everyone when it is null: audio not on the server
 * yet, or a capture still going. Empty means signing them out loses nothing.
 */
export async function localRecordingsOf(
  store: RecordingChunkStore,
  ownerId: string | null,
): Promise<StoredRecording[]> {
  const recordings = await store.listRecordings();
  return ownerId === null
    ? recordings
    : recordings.filter((recording) => !recording.ownerId || recording.ownerId === ownerId);
}

/**
 * Remove from this device what {@link localRecordingsOf} finds for
 * `ownerId`: each recording and every chunk it still has. The server keeps
 * what it already received. Returns the ids removed.
 */
export async function discardLocalRecordingsOf(
  store: RecordingChunkStore,
  ownerId: string | null,
): Promise<string[]> {
  const removed: string[] = [];
  for (const recording of await localRecordingsOf(store, ownerId)) {
    await store.deleteRecording(recording.recordingId);
    removed.push(recording.recordingId);
  }
  return removed;
}

// --- Local stores -------------------------------------------------------------

/** A store that lives only as long as the page or process. For tests and short captures. */
export function createMemoryRecordingChunkStore(): RecordingChunkStore {
  const recordings = new Map<string, StoredRecording>();
  const chunks = new Map<string, RecordingChunk>();
  const key = (recordingId: string, track: number, chunk: number) =>
    `${recordingId}:${track}:${chunk}`;
  return {
    async putRecording(recording) {
      recordings.set(recording.recordingId, structuredClone(recording));
    },
    async getRecording(recordingId) {
      const found = recordings.get(recordingId);
      return found ? structuredClone(found) : null;
    },
    async listRecordings() {
      return [...recordings.values()].map((recording) => structuredClone(recording));
    },
    async deleteRecording(recordingId) {
      recordings.delete(recordingId);
      for (const [id, chunk] of chunks) if (chunk.recordingId === recordingId) chunks.delete(id);
    },
    async putChunk(chunk) {
      chunks.set(key(chunk.recordingId, chunk.trackNumber, chunk.chunkNumber), chunk);
    },
    async listChunks(recordingId) {
      return [...chunks.values()]
        .filter((chunk) => chunk.recordingId === recordingId)
        .sort((a, b) => a.trackNumber - b.trackNumber || a.chunkNumber - b.chunkNumber)
        .map(({ bytes, ...chunk }) => ({
          ...chunk,
          byteLength: bytes.byteLength,
        }));
    },
    async readChunk(recordingId, trackNumber, chunkNumber) {
      return chunks.get(key(recordingId, trackNumber, chunkNumber))?.bytes ?? null;
    },
    async deleteChunks(recordingId, trackNumber, chunkNumbers) {
      for (const chunk of chunkNumbers) chunks.delete(key(recordingId, trackNumber, chunk));
    },
  };
}

// Version 2 keeps chunk bytes apart from chunk details, so listing never reads audio.
const IDB_VERSION = 2;

/**
 * A browser store in IndexedDB that survives reloads, crashes and closed tabs.
 * Asks the browser to keep it from eviction where it can.
 */
export function createIndexedDbRecordingChunkStore(
  options: { databaseName?: string; indexedDB?: IDBFactory } = {},
): RecordingChunkStore {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory)
    throw new Error("IndexedDB is not available here; use another RecordingChunkStore.");
  const name = options.databaseName ?? "opengeni-recordings";
  let opening: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, IDB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (!db.objectStoreNames.contains("recordings")) {
          db.createObjectStore("recordings", { keyPath: "recordingId" });
        }
        if (!db.objectStoreNames.contains("chunks")) {
          const chunks = db.createObjectStore("chunks", {
            keyPath: ["recordingId", "trackNumber", "chunkNumber"],
          });
          chunks.createIndex("recordingId", "recordingId");
        }
        if (!db.objectStoreNames.contains("chunkBytes")) {
          db.createObjectStore("chunkBytes");
        }
        if (event.oldVersion === 1) {
          // Version 1 kept the bytes on the chunk record: move them out.
          const tx = request.transaction!;
          const bytesStore = tx.objectStore("chunkBytes");
          const cursor = tx.objectStore("chunks").openCursor();
          cursor.onsuccess = () => {
            const current = cursor.result;
            if (!current) return;
            const { bytes, ...chunk } = current.value as RecordingChunk;
            if (bytes) {
              bytesStore.put(bytes, [chunk.recordingId, chunk.trackNumber, chunk.chunkNumber]);
              current.update({ ...chunk, byteLength: bytes.byteLength });
            }
            current.continue();
          };
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        opening = null;
        reject(request.error);
      };
      void globalThis.navigator?.storage?.persist?.().catch(() => false);
    }));
  const run = async <T>(
    stores: string[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => IDBRequest<T> | void,
  ): Promise<T> => {
    const db = await open();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const request = work(tx);
      tx.oncomplete = () => resolve((request ? request.result : undefined) as T);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  };
  return {
    async putRecording(recording) {
      await run(["recordings"], "readwrite", (tx) => tx.objectStore("recordings").put(recording));
    },
    async getRecording(recordingId) {
      const found = await run<StoredRecording | undefined>(["recordings"], "readonly", (tx) =>
        tx.objectStore("recordings").get(recordingId),
      );
      return found ?? null;
    },
    async listRecordings() {
      return await run<StoredRecording[]>(["recordings"], "readonly", (tx) =>
        tx.objectStore("recordings").getAll(),
      );
    },
    async deleteRecording(recordingId) {
      await run(["recordings", "chunks", "chunkBytes"], "readwrite", (tx) => {
        const chunks = tx.objectStore("chunks");
        const bytes = tx.objectStore("chunkBytes");
        const keys = chunks.index("recordingId").getAllKeys(recordingId);
        keys.onsuccess = () => {
          for (const key of keys.result) {
            chunks.delete(key);
            bytes.delete(key);
          }
        };
        tx.objectStore("recordings").delete(recordingId);
      });
    },
    async putChunk(chunk) {
      const { bytes, ...details } = chunk;
      await run(["chunks", "chunkBytes"], "readwrite", (tx) => {
        tx.objectStore("chunkBytes").put(bytes, [
          chunk.recordingId,
          chunk.trackNumber,
          chunk.chunkNumber,
        ]);
        tx.objectStore("chunks").put({
          ...details,
          byteLength: bytes.byteLength,
        });
      });
    },
    async listChunks(recordingId) {
      // The index orders equal keys by primary key: track number, then chunk number.
      return await run<StoredRecordingChunk[]>(["chunks"], "readonly", (tx) =>
        tx.objectStore("chunks").index("recordingId").getAll(recordingId),
      );
    },
    async readChunk(recordingId, trackNumber, chunkNumber) {
      const found = await run<Uint8Array | undefined>(["chunkBytes"], "readonly", (tx) =>
        tx.objectStore("chunkBytes").get([recordingId, trackNumber, chunkNumber]),
      );
      return found ?? null;
    },
    async deleteChunks(recordingId, trackNumber, chunkNumbers) {
      await run(["chunks", "chunkBytes"], "readwrite", (tx) => {
        const chunks = tx.objectStore("chunks");
        const bytes = tx.objectStore("chunkBytes");
        for (const chunk of chunkNumbers) {
          chunks.delete([recordingId, trackNumber, chunk]);
          bytes.delete([recordingId, trackNumber, chunk]);
        }
      });
    },
  };
}

// --- Capture locks --------------------------------------------------------------

const LOCK_PREFIX = "opengeni-recording:";

type LockManagerLike = {
  request(name: string, callback: () => Promise<void>): Promise<void>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
};

function lockManager(): LockManagerLike | null {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return locks && typeof locks.request === "function" ? locks : null;
}

async function recordingLockHeld(recordingId: string): Promise<boolean> {
  const locks = lockManager();
  if (!locks) return false;
  const state = await locks.query();
  return (state.held ?? []).some((lock) => lock.name === `${LOCK_PREFIX}${recordingId}`);
}

/** Hold the recording's capture lock (across tabs) until release() is called. */
function holdRecordingLock(recordingId: string): { release: () => void } {
  const locks = lockManager();
  let release = () => {};
  if (locks) {
    const held = new Promise<void>((done) => {
      release = done;
    });
    void locks.request(`${LOCK_PREFIX}${recordingId}`, () => held).catch(() => undefined);
  }
  return { release: () => release() };
}

// --- Capture -------------------------------------------------------------------

export type RecorderState =
  | "idle"
  | "starting"
  | "recording"
  | "paused"
  | "stopping"
  | "stopped"
  | "failed";

export type RecorderSnapshot = {
  state: RecorderState;
  recordingId: string | null;
  /** The title given at start or by {@link Recorder.rename}; null or absent when none was. */
  title?: string | null;
  /** Recorded time, excluding pauses. */
  elapsedMilliseconds: number;
  /**
   * Why capture is paused: the person paused it, or the system took the
   * microphone (a phone call, another app), in which case capture resumes by
   * itself when it can. Null or absent while not paused.
   */
  pauseReason?: "person" | "interruption" | null;
  tracks: Array<{
    trackNumber: number;
    source: RecordingCaptureSource;
    label: string;
    /**
     * Its device went away mid-recording, so nothing is recorded on it:
     * `reconnecting` while a microphone that was unplugged or turned off waits
     * for one to open (it records on by itself as soon as one does), `stopped`
     * when it can't come back: the person stopped sharing tab or computer
     * audio, or the browser no longer lets the page use the microphone.
     * Absent while it records.
     */
    lost?: RecorderTrackLoss;
    /**
     * A microphone that has delivered nothing but digital silence for
     * {@link SILENT_MICROPHONE_AFTER_MS} since it opened, even after the
     * recorder opened it again by itself: it is muted, switched off by the
     * system, or its connection never came up (a Bluetooth headset's
     * microphone sometimes doesn't). Absent once it delivers any sound.
     */
    silent?: true;
  }>;
  upload: RecordingUploadStatus | null;
  error: {
    code: RecorderErrorCode;
    message: string;
    /**
     * Why the desktop app couldn't record computer audio, with
     * system_audio_unavailable from a desktop source. Show your own words for
     * it; message is the app's English sentence.
     */
    reason?: DesktopSystemAudioErrorCode;
  } | null;
  /**
   * The live transcript per track while `liveTranscript` is on, else null
   * or absent. A preview only; it never affects the recording.
   */
  live?: readonly LiveTranscriptTrackSnapshot[] | null;
};

export type RecorderErrorCode =
  | "microphone_denied"
  | "microphone_unavailable"
  | "system_audio_unavailable"
  | "system_audio_not_shared"
  | "unsupported"
  | "capture_failed"
  | "upload_failed";

export type RecorderOptions = {
  client: RecordingTransport;
  workspaceId: string;
  /** Who records; see {@link StoredRecording.ownerId}. */
  ownerId?: string;
  /**
   * meeting (the default), or dictation: speech recorded to type it, kept
   * private, transcribed with the workspace's voice input and never listed
   * in Meetings. A dictation records the microphone only.
   */
  purpose?: RecordingCapturePurpose;
  /** Defaults to IndexedDB, so nothing is lost on reload. */
  store?: RecordingChunkStore;
  /** Share one uploader between recorders; one is created otherwise. */
  uploader?: RecordingUploader;
  /** Leave it out unless the person gave one; Opengeni then names the meeting. */
  title?: string;
  /** `app` when `title` is your app's guess, such as the call app's name; see CreateRecordingRequest. */
  titleSource?: RecordingCreateTitleSource;
  visibility?: RecordingVisibility;
  externalRef?: string;
  metadata?: CreateRecordingRequest["metadata"];
  /**
   * The owner's calendar event the meeting is of, such as one from
   * `listUpcomingMeetings` that the person joined; it names the meeting.
   */
  calendarEvent?: CreateRecordingRequest["calendarEvent"];
  /**
   * The app the recorded call is in, such as "Slack" or "Zoom", when your app
   * noticed it; not a browser. See CreateRecordingRequest.
   */
  callApp?: CreateRecordingRequest["callApp"];
  transcription?: RecordingTranscriptionRequest;
  /**
   * The person recording's name, as your app knows it: their microphone's
   * name in the transcript when computer or tab audio is recorded beside it
   * and Opengeni has no name for them.
   */
  ownerName?: string;
  /** Microphone constraints; false records no microphone. Default: on. */
  microphone?: boolean | MediaTrackConstraints;
  /**
   * Also record other apps' audio (in a desktop app) or a tab's or the
   * screen's audio (Chromium browsers) as its own track. Default: off.
   */
  systemAudio?: boolean;
  /**
   * Where that audio comes from. Default: the desktop app's capture inside an
   * Opengeni desktop app, otherwise the browser's share prompt.
   */
  systemAudioSource?: SystemAudioSource;
  /** How often a chunk is cut and saved. Default 5 seconds. */
  timesliceMilliseconds?: number;
  /** Keep the screen awake while recording on phones. Default: on. */
  keepAwake?: boolean;
  /**
   * Also stream each track to the workspace's live speech model and show
   * what is said in `snapshot.live` as it is said. The provider bills the
   * streamed audio. Needs the client's live calls. Default: off.
   */
  liveTranscript?: boolean;
  /** The WebSocket the live transcript connects with. Defaults to the global one. */
  liveWebSocket?: LiveWebSocketConstructor;
  onChange?: (snapshot: RecorderSnapshot) => void;
};

export type Recorder = {
  readonly snapshot: RecorderSnapshot;
  start(): Promise<void>;
  pause(): void;
  resume(): void;
  /** Stop capture; resolves when the server has every chunk and transcription has started. */
  stop(options?: { signal?: AbortSignal }): Promise<RecordingUploadStatus | null>;
  /** Stop and throw everything away, local and on the server's side of the upload. */
  discard(): Promise<void>;
  /**
   * Rename the recording being made, also while offline: the title reaches
   * the server with the upload.
   */
  rename(title: string): Promise<void>;
  /** Current input level per track, 0 to 1, for a meter. */
  levels(): Record<number, number>;
  /**
   * Open a stopped track's source again and record on in it, for a click:
   * the browser asks again what to share, or for the microphone. Rejects with
   * a {@link RecorderCaptureError} when it can't; the track stays stopped.
   * Absent where tracks don't drop.
   */
  reconnect?(trackNumber: number): Promise<void>;
  /**
   * The live audio of one track while recording, for a waveform; null when
   * not recording, or on platforms that don't expose their capture.
   */
  inputStream?(trackNumber: number): MediaStream | null;
};

/**
 * One platform's capture for the recorder hooks: the browser's by default
 * ({@link browserRecorderPlatform}); a native app passes its own.
 */
export type RecorderPlatform = {
  /** This device can record audio at all. */
  supported: boolean;
  /** This device can record a tab's or the system's audio as its own track. */
  systemAudioSupported: boolean;
  /**
   * How system audio is recorded here: `desktop` records other apps' audio
   * directly; `display` asks the browser to share a tab or screen with its
   * audio. Null when it can't be.
   */
  systemAudioKind?: SystemAudioKind | null;
  createRecorder(options: RecorderOptions): Recorder;
  /** Used for the presigned uploads. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** The local store chunks wait in until the server has them. */
  createStore(): RecordingChunkStore;
  /** Recordings a live recorder in this app still owns, which resuming leaves alone. */
  isCaptureActive?(recordingId: string): Promise<boolean>;
  /** Save what a capture cut short (a crash, a killed app) left half-written, before resuming. */
  recover?(store: RecordingChunkStore): Promise<void>;
};

/** @deprecated Use {@link RecorderState}. */
export type BrowserRecorderState = RecorderState;
/** @deprecated Use {@link RecorderSnapshot}. */
export type BrowserRecorderSnapshot = RecorderSnapshot;
/** @deprecated Use {@link RecorderErrorCode}. */
export type BrowserRecorderErrorCode = RecorderErrorCode;
/** @deprecated Use {@link RecorderOptions}. */
export type BrowserRecorderOptions = RecorderOptions;
/** @deprecated Use {@link Recorder}. */
export type BrowserRecorder = Recorder;

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

/** The audio format this browser records in, or null when it cannot record. */
export function preferredRecordingMimeType(): string | null {
  const recorder = (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
  if (!recorder) return null;
  if (typeof recorder.isTypeSupported !== "function") return "";
  return PREFERRED_MIME_TYPES.find((type) => recorder.isTypeSupported(type)) ?? "";
}

/** Whether this browser can share a tab's or the system's audio (Chromium on desktop). */
export function canCaptureSystemAudio(): boolean {
  return desktopSystemAudioSource() !== null || canShareDisplayAudio();
}

function canShareDisplayAudio(): boolean {
  const media = globalThis.navigator?.mediaDevices;
  if (!media || typeof media.getDisplayMedia !== "function") return false;
  const agent = globalThis.navigator.userAgent ?? "";
  const chromium = /\b(Chrome|Chromium|Edg)\//u.test(agent) && !/\bMobile\b/u.test(agent);
  // An Electron app shows no share picker unless it builds one; it records
  // other apps' audio itself (desktopSystemAudioSource) or not at all.
  return chromium && !/\bElectron\//u.test(agent);
}

export type SystemAudioKind = "desktop" | "display";

/** An open system audio capture: its stream, and how to end it. */
export type SystemAudioCapture = {
  stream: MediaStream;
  label: string;
  stop(): void;
};

/** Where a recorder's system audio track comes from. */
export type SystemAudioSource = {
  kind: SystemAudioKind;
  /** Open the capture; throws a {@link RecorderCaptureError} when it can't. */
  open(): Promise<SystemAudioCapture>;
};

/** The browser's share prompt: a tab or the screen, with its audio. */
export function displaySystemAudioSource(): SystemAudioSource {
  return {
    kind: "display",
    async open() {
      const media = globalThis.navigator?.mediaDevices;
      if (!media?.getDisplayMedia) {
        throw new RecorderCaptureError(
          "system_audio_unavailable",
          "This browser cannot share tab or system audio.",
        );
      }
      let display: MediaStream;
      try {
        display = await media.getDisplayMedia({ audio: true, video: true });
      } catch {
        throw new RecorderCaptureError("system_audio_not_shared", "Audio sharing was cancelled.");
      }
      for (const track of display.getVideoTracks()) {
        track.stop();
        display.removeTrack(track);
      }
      const audio = display.getAudioTracks();
      if (audio.length === 0) {
        throw new RecorderCaptureError(
          "system_audio_not_shared",
          "No audio was shared. Choose a tab or screen and turn on audio sharing.",
        );
      }
      return {
        stream: display,
        label: audio[0]?.label || "Shared audio",
        stop: () => {
          for (const track of display.getTracks()) track.stop();
        },
      };
    },
  };
}

type AudioTrackGenerator = MediaStreamTrack & {
  writable: WritableStream<unknown>;
};

/**
 * Other apps' audio from the desktop app this page runs in, or null outside
 * one (or in a version that can't): the Opengeni desktop app, or any app that
 * defines `window.opengeniSystemAudio` with `@opengeni/desktop`. The app
 * records everything the computer plays except its own sounds, without a
 * share prompt.
 */
export function desktopSystemAudioSource(
  bridge: DesktopBridge | null = getDesktopBridge(),
): SystemAudioSource | null {
  const capture = getDesktopSystemAudio(bridge);
  const scope = globalThis as {
    MediaStreamTrackGenerator?: new (init: { kind: "audio" }) => AudioTrackGenerator;
    AudioData?: new (init: {
      format: "f32-planar";
      sampleRate: number;
      numberOfFrames: number;
      numberOfChannels: number;
      timestamp: number;
      data: Float32Array;
    }) => unknown;
  };
  const Generator = scope.MediaStreamTrackGenerator;
  const AudioDataClass = scope.AudioData;
  if (!capture || !Generator || !AudioDataClass) return null;
  return {
    kind: "desktop",
    async open() {
      const generator = new Generator({ kind: "audio" });
      const writer = generator.writable.getWriter();
      let captureId: string | null = null;
      let sampleRate = 0;
      let timestamp = 0;
      // Samples can arrive before start() resolves; keep them until it does.
      const early: Array<[string, Float32Array]> = [];
      const write = (samples: Float32Array) => {
        if (samples.length === 0 || generator.readyState === "ended") return;
        const frame = new AudioDataClass({
          format: "f32-planar",
          sampleRate,
          numberOfFrames: samples.length,
          numberOfChannels: 1,
          timestamp,
          data: samples,
        });
        timestamp += (samples.length * 1_000_000) / sampleRate;
        void writer.write(frame).catch(() => undefined);
      };
      const stopSamples = capture.onSamples((id, samples) => {
        if (captureId === null) early.push([id, samples]);
        else if (id === captureId) write(samples);
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        stopSamples();
        stopEnded();
        void writer.close().catch(() => undefined);
        generator.stop();
      };
      const stopEnded = capture.onEnded((id) => {
        // The app stopped recording other apps' audio: end the track, which
        // ends this one track and keeps the microphone recording.
        if (id === captureId) {
          finish();
          generator.dispatchEvent(new Event("ended"));
        }
      });
      try {
        const started = await capture.start();
        captureId = started.captureId;
        sampleRate = started.sampleRate;
      } catch (error) {
        finish();
        const failure = (error && typeof error === "object" ? error : {}) as {
          code?: unknown;
          message?: unknown;
        };
        const message =
          typeof failure.message === "string"
            ? failure.message
            : "This computer can't record its own audio.";
        throw new RecorderCaptureError(
          "system_audio_unavailable",
          message,
          desktopSystemAudioReason(failure.code),
        );
      }
      for (const [id, samples] of early.splice(0)) if (id === captureId) write(samples);
      const id = captureId;
      return {
        stream: new MediaStream([generator]),
        label: "Computer audio",
        stop: () => {
          finish();
          void capture.stop(id).catch(() => undefined);
        },
      };
    },
  };
}

/** The system audio source a recorder uses when none is given. */
export function defaultSystemAudioSource(): SystemAudioSource | null {
  return desktopSystemAudioSource() ?? (canShareDisplayAudio() ? displaySystemAudioSource() : null);
}

/** SHA-256 of bytes as lowercase hex, with Web Crypto. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type TrackCapture = {
  trackNumber: number;
  source: RecordingCaptureSource;
  label: string;
  stream: MediaStream;
  /** Ends a capture that stopping its tracks alone doesn't (the desktop app's). */
  release?: () => void;
  /** Opens its source again after it went away. */
  reopen?: () => Promise<ReopenedSource>;
  /** Its device went away; see the snapshot's `lost`. */
  lost?: RecorderTrackLoss;
  /** When the silence watch first saw it recording (performance.now()), until it is heard. */
  listeningSince?: number;
  /** It has delivered sound since it opened. */
  heard?: boolean;
  /** See the snapshot's `silent`. */
  silent?: true;
  /** Settles once the recorder stopped when its device went away has saved its last chunk. */
  stopped?: Promise<void>;
  /** When its recorder last handed over audio, or started (performance.now()). */
  lastDataAt?: number;
  /** What feeds the level meter and the live transcript from `stream`. */
  taps?: MediaStreamAudioSourceNode[];
  recorder: MediaRecorder;
  analyser: AnalyserNode | null;
  nextChunk: number;
  chunkStartedAt: number;
  writes: Promise<void>;
  /** The live transcript of this track, while `liveTranscript` is on. */
  live?: LiveTranscriber;
  pcm?: AudioWorkletNode;
};

/**
 * An audio worklet that hands the main thread a tenth of a second of 16-bit
 * mono PCM at a time, for the live transcript.
 */
const LIVE_PCM_WORKLET = `
class OpenGeniLivePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate / 10);
    this.buffer = new Int16Array(this.size);
    this.filled = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const length = channels[0].length;
    for (let index = 0; index < length; index++) {
      let sample = 0;
      for (const channel of channels) sample += channel[index];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      this.buffer[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this.filled === this.size) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Int16Array(this.size);
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("opengeni-live-pcm", OpenGeniLivePcm);
`;

function liveTransport(client: RecordingTransport): LiveTranscriptTransport | null {
  return client.createRecordingLiveSession && client.appendRecordingLiveSegments
    ? (client as LiveTranscriptTransport)
    : null;
}

/**
 * Record the microphone and, optionally, shared tab or system audio in the
 * browser, each as its own track, saving every few seconds locally and
 * uploading in the background.
 */
export function createBrowserRecorder(options: RecorderOptions): Recorder {
  let snapshot: RecorderSnapshot = {
    state: "idle",
    recordingId: null,
    elapsedMilliseconds: 0,
    tracks: [],
    upload: null,
    error: null,
  };
  const emit = (patch: Partial<RecorderSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    options.onChange?.(snapshot);
  };
  const uploader =
    options.uploader ??
    new RecordingUploader({
      client: options.client,
      store: options.store ?? createIndexedDbRecordingChunkStore(),
    });
  let unsubscribe: (() => void) | null = null;
  // Until someone names it, a name the server found replaces the guess shown.
  let titleIsGuess = !options.title || options.titleSource === "app";
  const watchUploads = () => {
    unsubscribe ??= uploader.subscribe((status) => {
      if (status.recordingId !== snapshot.recordingId) return;
      emit({
        upload: status,
        ...(status.serverTitle && titleIsGuess ? { title: status.serverTitle } : {}),
        ...(status.failed
          ? {
              error: {
                code: "upload_failed" as const,
                message: status.failed.message,
              },
            }
          : {}),
      });
    });
  };
  const captures: TrackCapture[] = [];
  let audioContext: AudioContext | null = null;
  let lock: { release: () => void } | null = null;
  let wakeLock: { release(): Promise<void> } | null = null;
  let startedAt = 0;
  let pausedAt: number | null = null;
  let pausedTotal = 0;
  let ticker: ReturnType<typeof setInterval> | null = null;
  const timeslice = options.timesliceMilliseconds ?? DEFAULT_TIMESLICE_MILLISECONDS;
  const elapsed = () => Math.max(0, (pausedAt ?? performance.now()) - startedAt - pausedTotal);
  const onHidden = () => {
    if (globalThis.document?.visibilityState === "hidden") {
      for (const capture of captures) {
        if (capture.recorder.state === "recording") capture.recorder.requestData();
      }
    }
  };

  const fail = (code: RecorderErrorCode, message: string, reason?: DesktopSystemAudioErrorCode) => {
    emit({
      state: "failed",
      error: { code, message, ...(reason ? { reason } : {}) },
    });
  };

  const liveSnapshot = () =>
    captures.flatMap((capture) => (capture.live ? [capture.live.snapshot] : []));

  /** Tap each track's audio for the live transcript. Recording never waits on it. */
  const startLive = async (recordingId: string) => {
    const transport = liveTransport(options.client);
    if (!options.liveTranscript || !transport) return;
    for (const capture of captures) {
      capture.live = createLiveTranscriber({
        client: transport,
        workspaceId: options.workspaceId,
        recordingId,
        trackNumber: capture.trackNumber,
        ...(options.liveWebSocket ? { WebSocket: options.liveWebSocket } : {}),
        mediaTrack: capture.stream.getAudioTracks()[0] ?? null,
        onChange: () => emit({ live: liveSnapshot() }),
      });
    }
    emit({ live: liveSnapshot() });
    const context = audioContext;
    if (!context?.audioWorklet || typeof AudioWorkletNode === "undefined") {
      for (const capture of captures) capture.live?.abort();
      emit({ live: null });
      return;
    }
    const url = URL.createObjectURL(new Blob([LIVE_PCM_WORKLET], { type: "text/javascript" }));
    try {
      await context.audioWorklet.addModule(url);
    } catch {
      for (const capture of captures) capture.live?.abort();
      emit({ live: null });
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
    if (context !== audioContext) return;
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    for (const capture of captures) {
      const live = capture.live;
      if (!live) continue;
      const node = new AudioWorkletNode(context, "opengeni-live-pcm");
      // Where this track's live audio sits in the recording, counted in the
      // audio's own samples like the recording itself. The wall clock drifts
      // from the audio clock, and messages arrive late when the page is busy,
      // so it would make continuous audio look like a pause.
      let clock: number | null = null;
      node.port.onmessage = (event: MessageEvent<Int16Array>) => {
        // Paused audio is not recorded, so it is not transcribed either.
        if (snapshot.state !== "recording") return;
        const samples = event.data;
        const duration = (samples.length / context.sampleRate) * 1_000;
        clock ??= Math.max(0, elapsed() - duration);
        live.push(samples, context.sampleRate, clock);
        clock += duration;
      };
      // A node nobody listens to may not run; its output is silence.
      node.connect(context.destination);
      capture.pcm = node;
      tapStream(capture);
    }
  };

  const stopLiveTaps = () => {
    for (const capture of captures) {
      if (!capture.pcm) continue;
      capture.pcm.port.onmessage = null;
      capture.pcm.disconnect();
      delete capture.pcm;
    }
  };

  const cleanupMedia = () => {
    stopLiveTaps();
    for (const capture of captures) {
      for (const track of capture.stream.getTracks()) track.stop();
      capture.release?.();
    }
    void audioContext?.close().catch(() => undefined);
    audioContext = null;
    if (ticker) clearInterval(ticker);
    ticker = null;
    globalThis.document?.removeEventListener("visibilitychange", onHidden);
    void wakeLock?.release().catch(() => undefined);
    wakeLock = null;
  };

  const openStreams = async (): Promise<
    Array<Omit<TrackCapture, "recorder" | "analyser" | "nextChunk" | "chunkStartedAt" | "writes">>
  > => {
    const media = globalThis.navigator?.mediaDevices;
    if (!media?.getUserMedia)
      throw new RecorderCaptureError("unsupported", "This browser cannot record audio.");
    const opened: Array<
      Omit<TrackCapture, "recorder" | "analyser" | "nextChunk" | "chunkStartedAt" | "writes">
    > = [];
    const openMicrophone = async (constraints: MediaTrackConstraints): Promise<MediaStream> => {
      try {
        return await media.getUserMedia({ audio: constraints });
      } catch (error) {
        const name = (error as { name?: string }).name;
        throw new RecorderCaptureError(
          name === "NotAllowedError" || name === "SecurityError"
            ? "microphone_denied"
            : "microphone_unavailable",
          name === "NotAllowedError" || name === "SecurityError"
            ? "Microphone access was not allowed."
            : "No microphone could be opened.",
        );
      }
    };
    try {
      if (options.microphone !== false) {
        const constraints: MediaTrackConstraints =
          typeof options.microphone === "object"
            ? options.microphone
            : {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              };
        const stream = await openMicrophone(constraints);
        opened.push({
          trackNumber: 0,
          source: "microphone",
          label: stream.getAudioTracks()[0]?.label || "Microphone",
          stream,
          // Asked without the device's id, so it is whichever microphone is current.
          reopen: async () => ({ stream: await openMicrophone(constraints) }),
        });
      }
      if (options.systemAudio && options.purpose !== "dictation") {
        const source =
          options.systemAudioSource ?? defaultSystemAudioSource() ?? displaySystemAudioSource();
        const shared = await source.open();
        opened.push({
          trackNumber: opened.length,
          source: "system",
          label: shared.label,
          stream: shared.stream,
          release: shared.stop,
          // Only on a click: the browser asks what to share again.
          reopen: async () => {
            const again = await source.open();
            return { stream: again.stream, label: again.label, release: again.stop };
          },
        });
      }
    } catch (error) {
      for (const item of opened) {
        for (const track of item.stream.getTracks()) track.stop();
        item.release?.();
      }
      throw error;
    }
    if (opened.length === 0) {
      throw new RecorderCaptureError("unsupported", "Choose at least one audio source to record.");
    }
    return opened;
  };

  /** The tracks as the snapshot shows them. */
  const trackList = (): RecorderSnapshot["tracks"] =>
    captures.map(({ trackNumber, source, label, lost, silent }) => ({
      trackNumber,
      source,
      label,
      ...(lost ? { lost } : {}),
      ...(silent && !lost ? { silent } : {}),
    }));

  /** Whether `recordingId` is still being recorded here. */
  const recording = (recordingId: string) =>
    snapshot.recordingId === recordingId &&
    (snapshot.state === "recording" || snapshot.state === "paused");

  /** How many more times this recording opens a microphone again that sends only digital silence. */
  let silentReopensLeft = SILENT_MICROPHONE_REOPENS;

  /**
   * A microphone that has sent nothing but digital silence since it opened
   * is opened again, once per recording, with its old input let go first so
   * the system sets the device up afresh: a Bluetooth headset whose
   * microphone link never came up usually works on the next try. If it is
   * still silent, the track says so (`silent`). Exact zeros never come from
   * a working microphone, even in a quiet room, so a pause in speech never
   * counts. Only judged while the audio graph runs: a suspended one reads
   * as silence whatever the microphone sends.
   */
  const watchMicrophones = (recordingId: string) => {
    const running = snapshot.state === "recording" && audioContext?.state === "running";
    const now = performance.now();
    for (const capture of captures) {
      if (capture.source !== "microphone" || capture.heard || capture.lost || !capture.analyser) {
        continue;
      }
      if (!running) {
        delete capture.listeningSince;
        continue;
      }
      capture.listeningSince ??= now;
      if (analyserLevel(capture.analyser) > SILENT_MICROPHONE_LEVEL) {
        capture.heard = true;
        if (capture.silent) {
          delete capture.silent;
          emit({ tracks: trackList() });
        }
        continue;
      }
      if (capture.silent || now - capture.listeningSince < SILENT_MICROPHONE_AFTER_MS) continue;
      if (capture.reopen && silentReopensLeft > 0) {
        silentReopensLeft -= 1;
        void lose(capture, recordingId, { letGo: true });
      } else {
        capture.silent = true;
        emit({ tracks: trackList() });
      }
    }
  };

  /** Feed the level meter and the live transcript, while it runs, from the capture's stream. */
  const tapStream = (capture: TrackCapture) => {
    for (const tap of capture.taps ?? []) tap.disconnect();
    capture.taps = [];
    if (!audioContext) return;
    for (const node of [capture.analyser, capture.pcm]) {
      if (!node) continue;
      const tap = audioContext.createMediaStreamSource(capture.stream);
      tap.connect(node);
      capture.taps.push(tap);
    }
  };

  /** Save the capture's chunks in order, and notice when its device goes away. */
  const record = (capture: TrackCapture, recordingId: string) => {
    const recorder = capture.recorder;
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) capture.lastDataAt = performance.now();
      // Chain writes so chunks of a track are stored in order.
      capture.writes = capture.writes
        .then(() => saveChunk(capture, event.data, recordingId))
        .catch((error: unknown) => fail("capture_failed", errorMessage(error)));
    };
    // A recorder that fails stops for good while its device may still be
    // there: the track is lost like one whose device went away.
    recorder.addEventListener("error", () => {
      if (capture.recorder !== recorder) return;
      void lose(capture, recordingId, { letGo: capture.source === "microphone" });
    });
    for (const track of capture.stream.getAudioTracks()) {
      track.addEventListener("ended", () => void lose(capture, recordingId), { once: true });
    }
    capture.lastDataAt = performance.now();
    recorder.start(timeslice);
  };

  /**
   * A microphone recorder that hands over no audio for
   * {@link STALLED_RECORDER_TIMESLICES} timeslices (of at least the default
   * 5 seconds) has stopped capturing
   * although nothing said so (no `ended`, no `error`). It is let go and opened
   * again like a microphone that went away, and records on in the same track.
   */
  const watchRecorders = (recordingId: string) => {
    // Without a timeslice a recorder hands over audio only when it stops.
    if (snapshot.state !== "recording" || !(timeslice > 0)) return;
    const now = performance.now();
    // Short timeslices still get the default grace: a stall is long silence
    // from the recorder, not one late chunk.
    const stalledAfter =
      Math.max(timeslice, DEFAULT_TIMESLICE_MILLISECONDS) * STALLED_RECORDER_TIMESLICES;
    for (const capture of captures) {
      if (
        capture.source === "microphone" &&
        capture.reopen &&
        !capture.lost &&
        capture.recorder.state === "recording" &&
        capture.lastDataAt !== undefined &&
        now - capture.lastDataAt > stalledAfter
      ) {
        void lose(capture, recordingId, { letGo: true });
      }
    }
  };

  /**
   * The device behind a track went away: the microphone was unplugged or
   * turned off, or the person stopped sharing tab or screen audio. The other
   * tracks record on, and so does the meeting. The microphone is opened again
   * as soon as there is one and records on in the same track: its new
   * recorder's chunks start a new run, which the server places on the
   * recording's timeline where it began. Shared audio can't come back
   * without the person, so that track stays stopped until `reconnect`.
   * `letGo` stops its input too, for a source that is still there but sends
   * nothing, so it is set up afresh when opened again.
   */
  const lose = async (capture: TrackCapture, recordingId: string, { letGo = false } = {}) => {
    if (capture.lost || !recording(recordingId)) return;
    const waits = capture.source === "microphone" && Boolean(capture.reopen);
    capture.lost = waits ? "reconnecting" : "stopped";
    emit({ tracks: trackList() });
    const recorder = capture.recorder;
    if (recorder.state !== "inactive") {
      // Its last chunk is saved before it reports stopped. A stalled recorder
      // may never report it: after a bound it is given up on, and anything it
      // hands over later is dropped rather than saved out of order.
      capture.stopped = new Promise<void>((done) => {
        const timer = setTimeout(() => {
          recorder.ondataavailable = null;
          done();
        }, RECORDER_STOP_WAIT_MILLISECONDS);
        recorder.addEventListener(
          "stop",
          () => {
            clearTimeout(timer);
            done();
          },
          { once: true },
        );
        try {
          recorder.stop();
        } catch {
          // Already stopped by its failure; the bound settles it.
        }
      });
      await capture.stopped;
    }
    if (letGo) {
      // The live transcript holds a copy of the input too; the device is
      // only free once that copy stops as well.
      capture.live?.replaceTrack(null);
      for (const tap of capture.taps ?? []) tap.disconnect();
      capture.taps = [];
      for (const track of capture.stream.getTracks()) track.stop();
      capture.release?.();
      delete capture.release;
    }
    if (waits && recording(recordingId)) await waitForMicrophone(capture, recordingId);
  };

  /** Open the microphone again, trying whenever devices change and every few seconds. */
  const waitForMicrophone = async (capture: TrackCapture, recordingId: string) => {
    let wait = MICROPHONE_RETRY_FIRST_MILLISECONDS;
    while (recording(recordingId) && capture.reopen && capture.lost === "reconnecting") {
      let source: ReopenedSource | null = null;
      try {
        source = await capture.reopen();
      } catch (error) {
        // Refused, the browser would only refuse again (or ask the person
        // again and again): the track stays stopped.
        if (error instanceof RecorderCaptureError && error.code === "microphone_denied") {
          capture.lost = "stopped";
          if (recording(recordingId)) emit({ tracks: trackList() });
          return;
        }
      }
      if (source) {
        if (!recording(recordingId) || capture.lost !== "reconnecting") {
          closeSource(source);
          return;
        }
        recordOn(capture, source, recordingId);
        return;
      }
      await deviceChangeOr(wait);
      wait = Math.min(wait * 2, MICROPHONE_RETRY_MAX_MILLISECONDS);
    }
  };

  /** Record the track on from its reopened source, with a recorder of its own. */
  const recordOn = (capture: TrackCapture, source: ReopenedSource, recordingId: string) => {
    const { stream } = source;
    const mimeType = capture.recorder.mimeType;
    for (const track of capture.stream.getTracks()) track.stop();
    capture.release?.();
    capture.stream = stream;
    if (source.release) capture.release = source.release;
    else delete capture.release;
    capture.label = source.label || stream.getAudioTracks()[0]?.label || capture.label;
    capture.recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 32_000,
    });
    tapStream(capture);
    capture.live?.replaceTrack(stream.getAudioTracks()[0] ?? null);
    capture.chunkStartedAt = elapsed();
    delete capture.lost;
    // A new input is watched afresh.
    delete capture.listeningSince;
    delete capture.heard;
    delete capture.silent;
    record(capture, recordingId);
    if (snapshot.state === "paused") capture.recorder.pause();
    emit({ tracks: trackList() });
  };

  const saveChunk = async (capture: TrackCapture, data: Blob, recordingId: string) => {
    const now = elapsed();
    const start = capture.chunkStartedAt;
    capture.chunkStartedAt = now;
    if (data.size === 0) return;
    const chunkNumber = capture.nextChunk++;
    const bytes = new Uint8Array(await data.arrayBuffer());
    await uploader.addChunk({
      recordingId,
      trackNumber: capture.trackNumber,
      chunkNumber,
      bytes,
      sha256: await sha256Hex(bytes),
      startMilliseconds: start,
      durationMilliseconds: Math.max(0, now - start),
    });
  };

  return {
    get snapshot() {
      return snapshot;
    },

    async start() {
      if (
        snapshot.state !== "idle" &&
        snapshot.state !== "failed" &&
        snapshot.state !== "stopped"
      ) {
        return;
      }
      const mimeType = preferredRecordingMimeType();
      if (mimeType === null) {
        fail("unsupported", "This browser cannot record audio.");
        return;
      }
      emit({
        state: "starting",
        error: null,
        upload: null,
        elapsedMilliseconds: 0,
        live: null,
      });
      let streams: Awaited<ReturnType<typeof openStreams>>;
      try {
        streams = await openStreams();
      } catch (error) {
        if (error instanceof RecorderCaptureError) fail(error.code, error.message, error.reason);
        else fail("capture_failed", errorMessage(error));
        return;
      }
      const recordingId = crypto.randomUUID();
      const AudioContextClass =
        (globalThis as { AudioContext?: typeof AudioContext }).AudioContext ??
        (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      audioContext = AudioContextClass ? new AudioContextClass() : null;
      captures.length = 0;
      for (const item of streams) {
        const recorder = new MediaRecorder(item.stream, {
          ...(mimeType ? { mimeType } : {}),
          audioBitsPerSecond: 32_000,
        });
        let analyser: AnalyserNode | null = null;
        if (audioContext) {
          analyser = audioContext.createAnalyser();
          analyser.fftSize = 512;
        }
        const capture: TrackCapture = {
          ...item,
          recorder,
          analyser,
          nextChunk: 0,
          chunkStartedAt: 0,
          writes: Promise.resolve(),
        };
        tapStream(capture);
        captures.push(capture);
      }
      const recordedType = captures[0]!.recorder.mimeType || mimeType || "audio/webm";
      watchUploads();
      emit({ recordingId, title: options.title ?? null });
      await uploader.begin({
        workspaceId: options.workspaceId,
        ...(options.ownerId ? { ownerId: options.ownerId } : {}),
        recordingId,
        create: {
          recordingId,
          ...(options.purpose ? { purpose: options.purpose } : {}),
          ...(options.title ? { title: options.title } : {}),
          ...(options.title && options.titleSource ? { titleSource: options.titleSource } : {}),
          ...(options.visibility ? { visibility: options.visibility } : {}),
          startedAt: new Date().toISOString(),
          ...(options.externalRef ? { externalRef: options.externalRef } : {}),
          ...(options.metadata ? { metadata: options.metadata } : {}),
          ...(options.calendarEvent ? { calendarEvent: options.calendarEvent } : {}),
          ...(options.callApp ? { callApp: options.callApp } : {}),
          ...(options.transcription ? { transcription: options.transcription } : {}),
          ...ownerNameField(options.ownerName, captures),
          tracks: captures.map((capture) => ({
            trackNumber: capture.trackNumber,
            source: capture.source,
            mimeType: capture.recorder.mimeType || recordedType,
          })),
        },
      });
      lock = holdRecordingLock(recordingId);
      startedAt = performance.now();
      pausedAt = null;
      pausedTotal = 0;
      silentReopensLeft = SILENT_MICROPHONE_REOPENS;
      for (const capture of captures) record(capture, recordingId);
      globalThis.document?.addEventListener("visibilitychange", onHidden);
      if (options.keepAwake !== false) {
        const wake = (
          globalThis.navigator as {
            wakeLock?: {
              request(type: "screen"): Promise<{ release(): Promise<void> }>;
            };
          }
        ).wakeLock;
        void wake
          ?.request("screen")
          .then((sentinel) => {
            wakeLock = sentinel;
          })
          .catch(() => undefined);
      }
      ticker = setInterval(() => {
        watchMicrophones(recordingId);
        watchRecorders(recordingId);
        emit({ elapsedMilliseconds: elapsed() });
      }, 250);
      emit({ state: "recording", recordingId, tracks: trackList() });
      void startLive(recordingId).catch(() => undefined);
    },

    pause() {
      if (snapshot.state !== "recording") return;
      for (const capture of captures)
        if (capture.recorder.state === "recording") capture.recorder.pause();
      for (const capture of captures) capture.live?.setPaused(true);
      pausedAt = performance.now();
      emit({
        state: "paused",
        pauseReason: "person",
        elapsedMilliseconds: elapsed(),
      });
    },

    resume() {
      if (snapshot.state !== "paused") return;
      if (pausedAt !== null) pausedTotal += performance.now() - pausedAt;
      pausedAt = null;
      for (const capture of captures)
        if (capture.recorder.state === "paused") capture.recorder.resume();
      for (const capture of captures) capture.live?.setPaused(false);
      // Silence and stalls are timed afresh from here: a pause is neither.
      const now = performance.now();
      for (const capture of captures) {
        delete capture.listeningSince;
        capture.lastDataAt = now;
      }
      emit({ state: "recording", pauseReason: null });
    },

    async reconnect(trackNumber) {
      const recordingId = snapshot.recordingId;
      const capture = captures.find((item) => item.trackNumber === trackNumber);
      if (!recordingId || !capture?.lost || !capture.reopen || !recording(recordingId)) return;
      // A dropped recorder hands over its last chunk before a new one starts.
      await capture.stopped;
      const source = await capture.reopen();
      if (!recording(recordingId) || !capture.lost) {
        closeSource(source);
        return;
      }
      recordOn(capture, source, recordingId);
    },

    async stop(stopOptions = {}) {
      const recordingId = snapshot.recordingId;
      if (!recordingId || (snapshot.state !== "recording" && snapshot.state !== "paused")) {
        return snapshot.upload;
      }
      const stoppedAtMs = performance.now();
      emit({ state: "stopping", elapsedMilliseconds: elapsed() });
      await Promise.all(
        captures.map(
          (capture) =>
            new Promise<void>((done) => {
              // A recorder its lost device stopped may still be handing over its last chunk.
              if (capture.recorder.state === "inactive") {
                void (capture.stopped ?? Promise.resolve()).then(done);
                return;
              }
              capture.recorder.addEventListener("stop", () => done(), {
                once: true,
              });
              capture.recorder.stop();
            }),
        ),
      );
      await Promise.all(captures.map((capture) => capture.writes));
      // The live transcript finishes its last words while the upload completes.
      stopLiveTaps();
      const liveClosed = Promise.all(captures.map((capture) => capture.live?.close()));
      cleanupMedia();
      lock?.release();
      lock = null;
      const status = await uploader.finish(recordingId, {
        ...stopOptions,
        endedAt: new Date(),
        stoppedAtMs,
      });
      await liveClosed.catch(() => undefined);
      emit({
        state: status.failed ? "failed" : "stopped",
        upload: status,
        ...(status.failed
          ? {
              error: {
                code: "upload_failed" as const,
                message: status.failed.message,
              },
            }
          : {}),
      });
      return status;
    },

    async discard() {
      const recordingId = snapshot.recordingId;
      for (const capture of captures) {
        capture.recorder.ondataavailable = null;
        if (capture.recorder.state !== "inactive") capture.recorder.stop();
        capture.live?.abort();
      }
      cleanupMedia();
      lock?.release();
      lock = null;
      if (recordingId) await uploader.discard(recordingId);
      emit({
        state: "idle",
        recordingId: null,
        elapsedMilliseconds: 0,
        tracks: [],
        upload: null,
        live: null,
      });
    },

    async rename(title: string) {
      const recordingId = snapshot.recordingId;
      if (!recordingId) throw new Error("Nothing is being recorded to rename.");
      await uploader.rename(options.workspaceId, recordingId, title);
      titleIsGuess = false;
      if (snapshot.recordingId === recordingId) emit({ title });
    },

    inputStream(trackNumber: number) {
      if (snapshot.state !== "recording" && snapshot.state !== "paused") return null;
      return captures.find((capture) => capture.trackNumber === trackNumber)?.stream ?? null;
    },

    levels() {
      const levels: Record<number, number> = {};
      for (const capture of captures) {
        if (!capture.analyser) continue;
        levels[capture.trackNumber] = analyserLevel(capture.analyser);
      }
      return levels;
    },
  };
}

/** An analyser's level now: RMS mapped onto a perceptual-ish 0..1 scale (x 4). */
function analyserLevel(analyser: AnalyserNode): number {
  const samples = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

/** How soon a microphone that went away is looked for again, doubling up to the most. */
const MICROPHONE_RETRY_FIRST_MILLISECONDS = 500;
const MICROPHONE_RETRY_MAX_MILLISECONDS = 8_000;

/** How often a recorder cuts a chunk unless told otherwise. */
const DEFAULT_TIMESLICE_MILLISECONDS = 5_000;
/** A microphone recorder that hands over no audio for this many timeslices has stalled. */
const STALLED_RECORDER_TIMESLICES = 6;
/** How long a recorder that is let go may take to report that it stopped. */
const RECORDER_STOP_WAIT_MILLISECONDS = 5_000;

/** Wait until the devices change (one was plugged in) or `milliseconds` pass. */
function deviceChangeOr(milliseconds: number): Promise<void> {
  const media = globalThis.navigator?.mediaDevices;
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      media?.removeEventListener?.("devicechange", finish);
      done();
    };
    const timer = setTimeout(finish, milliseconds);
    media?.addEventListener?.("devicechange", finish);
  });
}

/** A track's source opened again: its stream, and how to end a capture stopping it doesn't. */
type ReopenedSource = { stream: MediaStream; label?: string; release?: () => void };

function closeSource(source: ReopenedSource): void {
  for (const track of source.stream.getTracks()) track.stop();
  source.release?.();
}

/** Why a track records nothing right now; see `RecorderSnapshot`'s tracks. */
export type RecorderTrackLoss = "reconnecting" | "stopped";

/** Why a recorder couldn't open one of its audio sources. */
export class RecorderCaptureError extends Error {
  constructor(
    readonly code: RecorderErrorCode,
    message: string,
    /** The desktop app's reason, when computer audio couldn't be recorded. */
    readonly reason?: DesktopSystemAudioErrorCode,
  ) {
    super(message);
    this.name = "RecorderCaptureError";
  }
}

function desktopSystemAudioReason(code: unknown): DesktopSystemAudioErrorCode {
  return code === "unavailable" ||
    code === "permission_denied" ||
    code === "sound_server_unavailable"
    ? code
    : "capture_failed";
}

/** The browser's capture: MediaRecorder, IndexedDB and cross-tab capture locks. */
export function browserRecorderPlatform(): RecorderPlatform {
  const browser = typeof window !== "undefined";
  const systemAudio = browser ? defaultSystemAudioSource() : null;
  return {
    supported: browser && preferredRecordingMimeType() !== null,
    systemAudioSupported: systemAudio !== null,
    systemAudioKind: systemAudio?.kind ?? null,
    createRecorder: createBrowserRecorder,
    createStore: () => createIndexedDbRecordingChunkStore(),
    isCaptureActive: recordingLockHeld,
  };
}
