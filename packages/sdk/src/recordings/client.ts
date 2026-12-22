import type {
  AppendRecordingLiveSegmentsRequest,
  CompleteRecordingChunksRequest,
  CompleteRecordingChunksResponse,
  CreateCallRecordingRequest,
  CreateCallRecordingResponse,
  CreateRecordingImageRequest,
  CreateRecordingImageResponse,
  CreateRecordingLiveSessionRequest,
  CreateRecordingPersonRequest,
  CreateRecordingRequest,
  CreateRecordingTranscriptRequest,
  CreateRecordingUploadsRequest,
  CreateRecordingUploadsResponse,
  FinalizeRecordingRequest,
  FinalizeRecordingResponse,
  ImportRecordingTranscriptRequest,
  ListRecordingImagesResponse,
  ListRecordingLiveSegmentsResponse,
  ListRecordingModelsResponse,
  ListRecordingNotesResponse,
  ListRecordingPeopleResponse,
  ListRecordingTranscriptVersionsResponse,
  ListRecordingsResponse,
  Recording,
  RecordingCapturePurpose,
  RecordingClientTimings,
  RecordingImage,
  RecordingImageResponse,
  RecordingLiveProtocol,
  RecordingLiveSession,
  RecordingNote,
  RecordingNoteKind,
  RecordingPerson,
  RecordingTrackAudio,
  RecordingTranscriptPage,
  RecordingTranscriptVersion,
  RememberRecordingPersonVoiceRequest,
  SaveRecordingNoteRequest,
  TakeDictationRequest,
  UpcomingMeetingsResponse,
  UpdateRecordingRequest,
  UpdateRecordingSegmentsRequest,
  UpdateRecordingSegmentsResponse,
  UpdateRecordingSpeakersRequest,
  UpdateRecordingSpeakersResponse,
} from "@opengeni/contracts";
import type { OpenGeniClient } from "../client";
import { OpenGeniApiError } from "../errors";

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
