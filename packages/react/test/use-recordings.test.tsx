import { describe, expect, test } from "bun:test";
import type {
  Recording,
  RecordingImage,
  RecordingSpeaker,
  RecordingTranscriptPage,
  RecordingTranscriptSegment,
  RecordingTranscriptVersion,
} from "@opengeni/contracts";

import {
  freshRecordingImageUrl,
  isKeepingRecordingAudio,
  useRecording,
  useRecordingImages,
  useTranscript,
} from "../src/hooks/use-recordings";
import { WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderHook } from "./render-hook";

registerDom();

const RECORDING_ID = "33333333-3333-4333-8333-333333333333";

function version(overrides: Partial<RecordingTranscriptVersion> = {}): RecordingTranscriptVersion {
  return {
    id: "v1",
    recordingId: RECORDING_ID,
    versionNumber: 1,
    providerId: "elevenlabs",
    model: "scribe_v2",
    options: {},
    state: "complete",
    isCurrent: true,
    languages: ["en"],
    diarized: true,
    diarization: "provider",
    audioMilliseconds: 60_000,
    segmentCount: 3,
    costUsd: 0.01,
    requestedBySubjectId: "subject",
    errorCode: null,
    createdAt: "2026-10-23T10:00:00.000Z",
    completedAt: "2026-10-23T10:01:00.000Z",
    ...overrides,
  };
}

function segment(index: number, speakerLabel: string, text: string): RecordingTranscriptSegment {
  return {
    index,
    startMilliseconds: index * 1_000,
    endMilliseconds: index * 1_000 + 900,
    trackNumber: 0,
    speakerLabel,
    text,
    edited: false,
  };
}

const speakers: RecordingSpeaker[] = [
  { label: "speaker_0", name: "speaker_0", personId: null, source: null, confidence: null },
  { label: "speaker_1", name: "speaker_1", personId: null, source: null, confidence: null },
];

describe("useTranscript", () => {
  test("reads every page and keeps edits until the next read", async () => {
    const segments = [
      segment(0, "speaker_0", "Hi"),
      segment(1, "speaker_1", "Hello"),
      segment(2, "speaker_0", "Bye"),
    ];
    const reads: Array<number | undefined> = [];
    const recordings = {
      getRecordingTranscript: async (
        _workspaceId: string,
        _recordingId: string,
        options: { after?: number } = {},
      ): Promise<RecordingTranscriptPage> => {
        reads.push(options.after);
        // Two pages: indexes 0-1, then 2.
        const from = options.after === undefined ? 0 : options.after + 1;
        const page = segments.slice(from, from + 2);
        const last = page.at(-1)!.index;
        return { version: version(), speakers, segments: page, nextAfter: last < 2 ? last : null };
      },
      updateRecordingSpeakers: async (
        _workspaceId: string,
        _recordingId: string,
        request: { assignments?: Array<{ label: string; name?: string | null }> },
        options: { versionId?: string } = {},
      ) => {
        expect(options.versionId).toBe("v1");
        const named = request.assignments?.[0];
        return {
          speakers: speakers.map((speaker) =>
            speaker.label === named?.label
              ? { ...speaker, name: named.name ?? speaker.label, source: "confirmed" as const }
              : speaker,
          ),
        };
      },
      updateRecordingSegments: async (
        _workspaceId: string,
        _recordingId: string,
        request: { edits: Array<{ segmentIndex: number; text: string | null }> },
      ) => ({
        segments: request.edits.map((edit) => ({
          ...segments[edit.segmentIndex]!,
          text: edit.text ?? segments[edit.segmentIndex]!.text,
          edited: edit.text !== null,
        })),
      }),
    };
    const hook = await renderHook(
      () => useTranscript(RECORDING_ID, { recordings, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(reads).toEqual([undefined, 1]);
    expect(hook.result.current.segments.map((item) => item.text)).toEqual(["Hi", "Hello", "Bye"]);

    await actRun(() => hook.result.current.nameSpeaker("speaker_1", { name: "Ada" }));
    expect(hook.result.current.speakers.find((item) => item.label === "speaker_1")?.name).toBe(
      "Ada",
    );

    await actRun(() => hook.result.current.editSegment(2, "Goodbye"));
    expect(hook.result.current.segments[2]).toMatchObject({ text: "Goodbye", edited: true });
    // The speaker name survives the segment edit.
    expect(hook.result.current.speakers.find((item) => item.label === "speaker_1")?.name).toBe(
      "Ada",
    );
    await hook.unmount();
  });
});

describe("useRecording", () => {
  test("polls while transcription runs and stops once the version is complete", async () => {
    let reads = 0;
    const recording = (
      state: Recording["state"],
      transcript: RecordingTranscriptVersion,
    ): Recording => ({
      id: RECORDING_ID,
      workspaceId: WORKSPACE_ID,
      ownerSubjectId: "subject",
      visibility: "private",
      title: "Weekly sync",
      purpose: "meeting",
      state,
      startedAt: "2026-10-23T10:00:00.000Z",
      captureEndedAt: "2026-10-23T10:30:00.000Z",
      durationMilliseconds: 1_800_000,
      errorCode: null,
      externalRef: null,
      audioDeletedAt: null,
      metadata: {},
      transcription: {},
      tracks: [],
      transcript,
      createdAt: "2026-10-23T10:00:00.000Z",
      updatedAt: "2026-10-23T10:30:00.000Z",
    });
    const recordings = {
      getRecording: async () => {
        reads += 1;
        return reads < 2
          ? recording("processing", version({ state: "processing", completedAt: null }))
          : recording("ready", version());
      },
      listRecordingTranscriptVersions: async () => [
        version({ state: reads < 2 ? "processing" : "complete" }),
      ],
    };
    const hook = await renderHook(
      () => useRecording(RECORDING_ID, { recordings, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(hook.result.current.processing).toBe(true);
    await flush(3_200);
    expect(hook.result.current.recording?.state).toBe("ready");
    expect(hook.result.current.processing).toBe(false);
    const settled = reads;
    await flush(3_200);
    expect(reads).toBe(settled);
    await hook.unmount();
  }, 15_000);

  test("notices when a meeting recorded on another device stops", async () => {
    let reads = 0;
    let stopped = false;
    const base: Recording = {
      id: RECORDING_ID,
      workspaceId: WORKSPACE_ID,
      ownerSubjectId: "subject",
      visibility: "private",
      title: "Weekly sync",
      purpose: "meeting",
      state: "capturing",
      startedAt: "2026-10-23T10:00:00.000Z",
      captureEndedAt: null,
      durationMilliseconds: 0,
      errorCode: null,
      externalRef: null,
      audioDeletedAt: null,
      metadata: {},
      transcription: {},
      tracks: [],
      transcript: null,
      createdAt: "2026-10-23T10:00:00.000Z",
      updatedAt: "2026-10-23T10:00:00.000Z",
    };
    const recordings = {
      getRecording: async () => {
        reads += 1;
        return stopped ? { ...base, state: "processing" as const } : base;
      },
      listRecordingTranscriptVersions: async () => [],
    };
    const hook = await renderHook(
      () => useRecording(RECORDING_ID, { recordings, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(hook.result.current.recording?.state).toBe("capturing");
    expect(hook.result.current.processing).toBe(false);
    // Capture is read slowly: nothing new within the transcription cadence.
    const first = reads;
    await flush(3_200);
    expect(reads).toBe(first);
    stopped = true;
    await flush(7_200);
    expect(hook.result.current.recording?.state).toBe("processing");
    expect(hook.result.current.processing).toBe(true);
    await hook.unmount();
  }, 25_000);

  test("waits for a ready meeting's audio while its compact copy is still being kept", () => {
    const ended = Date.parse("2026-10-23T10:30:00.000Z");
    const track = (playable: boolean): Recording["tracks"][number] => ({
      trackNumber: 0,
      kind: "audio",
      source: "microphone",
      mimeType: "audio/webm",
      chunkCount: 12,
      totalBytes: 1_000,
      durationMilliseconds: 60_000,
      unrecorded: [],
      playable,
      video: null,
      live: null,
    });
    const meeting = (overrides: Partial<Recording>): Recording => ({
      id: RECORDING_ID,
      workspaceId: WORKSPACE_ID,
      ownerSubjectId: "subject",
      visibility: "private",
      title: "Weekly sync",
      purpose: "meeting",
      state: "ready",
      startedAt: "2026-10-23T10:00:00.000Z",
      captureEndedAt: "2026-10-23T10:30:00.000Z",
      durationMilliseconds: 1_800_000,
      errorCode: null,
      externalRef: null,
      audioDeletedAt: null,
      metadata: {},
      transcription: {},
      tracks: [track(false)],
      transcript: version(),
      createdAt: "2026-10-23T10:00:00.000Z",
      updatedAt: "2026-10-23T10:31:00.000Z",
      ...overrides,
    });
    expect(isKeepingRecordingAudio(meeting({}), ended + 60_000)).toBe(true);
    expect(isKeepingRecordingAudio(meeting({ tracks: [track(true)] }), ended + 60_000)).toBe(false);
    // Not forever: a track that never became playable stops being waited for.
    expect(isKeepingRecordingAudio(meeting({}), ended + 11 * 60_000)).toBe(false);
    expect(
      isKeepingRecordingAudio(meeting({ audioDeletedAt: "2026-10-24T10:00:00.000Z" }), ended),
    ).toBe(false);
    expect(isKeepingRecordingAudio(meeting({ state: "processing" }), ended)).toBe(false);
  });
});

describe("useRecordingImages", () => {
  test("fetches new links before the first one runs out, without polling", async () => {
    let lists = 0;
    const image = (expiresInMs: number): RecordingImage => ({
      id: "44444444-4444-4444-8444-444444444444",
      positionMilliseconds: 12_000,
      capturedAt: "2026-12-08T10:00:00.000Z",
      source: "screenshot",
      mimeType: "image/png",
      byteLength: 1_000,
      width: 100,
      height: 100,
      context: null,
      state: "uploaded",
      createdBy: "subject",
      createdAt: "2026-12-08T10:00:00.000Z",
      url: `https://storage.example/image?read=${lists}`,
      urlExpiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    });
    const recordings = {
      listRecordingImages: async () => {
        lists += 1;
        // The first link runs out in 2 s; the next one lasts an hour.
        return { images: [image(lists === 1 ? 2_000 : 3_600_000)] };
      },
      createRecordingImage: async () => {
        throw new Error("unused");
      },
      completeRecordingImage: async () => {
        throw new Error("unused");
      },
      deleteRecordingImage: async () => undefined,
    };
    const hook = await renderHook(
      () => useRecordingImages(RECORDING_ID, { recordings, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(lists).toBe(1);
    await actRun(async () => await new Promise((resolve) => setTimeout(resolve, 1_300)));
    await flush();
    expect(lists).toBe(2);
    expect(hook.result.current.images[0]?.url).toBe("https://storage.example/image?read=2");
    await hook.unmount();
  });

  test("gives an open picture whose link ran out the meeting's new one", async () => {
    let lists = 0;
    const id = "44444444-4444-4444-8444-444444444445";
    const recordings = {
      listRecordingImages: async () => ({
        images: [
          {
            id,
            positionMilliseconds: 12_000,
            capturedAt: "2026-12-08T10:00:00.000Z",
            source: "screenshot",
            mimeType: "image/png",
            byteLength: 1_000,
            width: 100,
            height: 100,
            context: null,
            state: "uploaded",
            createdBy: "subject",
            createdAt: "2026-12-08T10:00:00.000Z",
            url: `https://storage.example/image?read=${++lists}`,
            // Past the margin for keeping a link, so the next read replaces it.
            urlExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          } satisfies RecordingImage,
        ],
      }),
      createRecordingImage: async () => {
        throw new Error("unused");
      },
      completeRecordingImage: async () => {
        throw new Error("unused");
      },
      deleteRecordingImage: async () => undefined,
    };
    const hook = await renderHook(
      () => useRecordingImages(RECORDING_ID, { recordings, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    let url = "";
    await actRun(async () => {
      url = await freshRecordingImageUrl(id);
    });
    expect(url).toBe("https://storage.example/image?read=2");
    await hook.unmount();
    expect(freshRecordingImageUrl(id)).rejects.toThrow();
  });
});
