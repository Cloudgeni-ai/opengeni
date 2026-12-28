import { afterEach, describe, expect, mock, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";
import {
  createMemoryRecordingChunkStore,
  RecordingUploader,
  type RecorderPlatform,
} from "@opengeni/sdk/recordings";
import { act, useState } from "react";
import { ChatComposer } from "../src/components/chat-composer";
import { composerTranscription } from "../src/app/components/Composer";
import { appendFinalTranscript } from "../src/hooks/use-transcription";
import {
  VOICE_RECORDING_TIMESLICE_MILLISECONDS,
  useVoiceInput,
  type UseVoiceInputOptions,
} from "../src/hooks/use-voice-input";
import type { ComposerState } from "../src/hooks/use-composer/types";
import { registerDom, renderComponent, renderHook, type RenderedComponent } from "./render-hook";
import {
  FakeMediaRecorder,
  FakeServer,
  capability,
  fakePlatform,
  installMediaMocks,
  resumableCapability,
  settle,
  waitFor,
} from "./voice-input-fakes";

registerDom();

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await current.unmount();
  }
  globalThis.localStorage?.clear();
  mock.restore();
});

type HookProps = { value: string; workspaceId: string };

async function renderDurable(
  server: FakeServer,
  platform: RecorderPlatform,
  options: Partial<UseVoiceInputOptions> & { initialValue?: string } = {},
) {
  const draft = { value: options.initialValue ?? "" };
  let clock = Date.parse("2026-10-25T09:00:00.000Z");
  const hook = await renderHook(
    (props: HookProps) =>
      useVoiceInput({
        client: { transcribeAudio: async () => ({ text: "one-shot", languages: [] }) },
        recordings: server.client,
        platform,
        workspaceId: props.workspaceId,
        capability: resumableCapability,
        enabled: true,
        value: props.value,
        setValue: (next) => {
          draft.value = next;
        },
        focusInput: () => undefined,
        pollIntervalMilliseconds: 5,
        now: () => new Date(clock),
        ...options,
      }),
    { value: draft.value, workspaceId: "ws-1" },
  );
  await act(async () => {
    await settle();
  });
  return {
    hook,
    draft,
    advance: (milliseconds: number) => {
      clock += milliseconds;
    },
  };
}

function composerState(
  value: string,
  setValue: (value: string) => void,
  sends: string[],
): ComposerState {
  return {
    value,
    setValue,
    hasDraftContent: () => value.length > 0,
    send: async () => {
      sends.push(value);
      return true;
    },
    steer: async () => true,
    sending: false,
    canSend: value.trim().length > 0,
    pause: async () => {},
    pausing: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: 0,
    draftLoading: false,
    draftSaving: false,
    draftConflict: null,
    applyDraft: () => {},
    reloadDraft: async () => {},
    resolveDraftConflict: async () => {},
    restoredResources: [],
    removeRestoredResource: () => {},
    error: null,
    clearError: () => {},
  };
}

describe("useVoiceInput: dictations as recordings", () => {
  test("records a private dictation, then takes the server's text into the draft once", async () => {
    const server = new FakeServer();
    const { platform, recorders, stream } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform, { initialValue: "note:" });

    await act(async () => {
      expect(await hook.result.current.start()).toBe(true);
    });
    expect(hook.result.current.status).toBe("recording");
    expect(hook.result.current.stream).toBe(stream);
    expect(hook.result.current.locallySaved).toBe(true);
    expect(recorders[0]?.options.purpose).toBe("dictation");
    expect(recorders[0]?.options.timesliceMilliseconds).toBe(
      VOICE_RECORDING_TIMESLICE_MILLISECONDS,
    );
    expect(recorders[0]?.options.systemAudio).toBeFalsy();
    // No language named: the provider detects it.
    expect(recorders[0]?.options.transcription).toBeUndefined();
    expect(server.created[0]?.request.purpose).toBe("dictation");
    const id = hook.result.current.recordingId!;

    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "idle");
    expect(draft.value).toBe("note: hello voice");
    // Taking the text deletes the dictation first, so no other tab inserts it again.
    expect(server.deletes).toEqual([id]);
    expect(server.recordings.size).toBe(0);
    await hook.unmount();
  });

  test("a dictation the device can't go on saving ends, and says some may be missing", async () => {
    for (const nothingSaved of [false, true]) {
      const server = new FakeServer();
      const { platform, recorders } = fakePlatform(server);
      const { hook, draft } = await renderDurable(server, platform);
      await act(async () => {
        await hook.result.current.start();
      });
      await act(async () => {
        recorders[0]!.cutShort(nothingSaved);
        await settle();
      });
      await waitFor(() => hook.result.current.status === "error");
      expect(hook.result.current.status).toBe("error");
      expect(hook.result.current.error).toBe("recording_cut_short");
      expect(recorders[0]!.stopped).toBe(true);
      expect(draft.value).toBe(nothingSaved ? "" : "hello voice");
      await act(async () => {
        expect(await hook.result.current.start()).toBe(true);
      });
      expect(hook.result.current.status).toBe("recording");
      expect(hook.result.current.error).toBeNull();
      await hook.unmount();
    }
  });

  test("waits for a dictation the server is still hearing", async () => {
    const server = new FakeServer();
    const timings = mock(
      async (..._args: Parameters<NonNullable<typeof server.client.reportRecordingTimings>>) => {
        // A failed diagnostic upload must not hold the composer or lose the text.
        throw new Error("timing endpoint unavailable");
      },
    );
    server.client.reportRecordingTimings = timings;
    server.heard = null;
    const { platform } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "transcribing");
    expect(hook.result.current.status).toBe("transcribing");
    expect(draft.value).toBe("");
    server.complete(id, "slow words");
    await waitFor(() => hook.result.current.status === "idle");
    expect(draft.value).toBe("slow words");
    await waitFor(() =>
      timings.mock.calls.some(([, , report]) => report.stopToComposerMs !== undefined),
    );
    const report = timings.mock.calls.find(([, , timing]) => timing.stopToComposerMs !== undefined);
    expect(report?.slice(0, 2)).toEqual(["ws-1", id]);
    const timing = report![2];
    expect(timing.purpose).toBe("dictation");
    expect(timing.transcriptWaitMs).toBeGreaterThan(0);
    expect(timing.stopToTranscriptMs).toBeGreaterThanOrEqual(timing.transcriptWaitMs!);
    expect(timing.stopToComposerMs).toBeGreaterThanOrEqual(timing.stopToTranscriptMs!);
    await hook.unmount();
  });

  test("a dictation is heard in the language it was started in", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    const { hook } = await renderDurable(server, platform, { language: "nb" });
    await act(async () => {
      expect(await hook.result.current.start()).toBe(true);
    });
    expect(recorders[0]?.options.transcription).toEqual({ language: "nb" });
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    await hook.unmount();
  });

  test("a host check before the microphone can keep it off", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    const answers = [false, true];
    const asked: number[] = [];
    const { hook } = await renderDurable(server, platform, {
      beforeStart: async () => {
        asked.push(asked.length);
        return answers.shift() ?? false;
      },
    });
    await act(async () => {
      expect(await hook.result.current.start()).toBe(false);
    });
    expect(recorders).toHaveLength(0);
    expect(hook.result.current.status).toBe("idle");
    await act(async () => {
      expect(await hook.result.current.start()).toBe(true);
    });
    expect(asked).toEqual([0, 1]);
    expect(recorders).toHaveLength(1);
    expect(hook.result.current.status).toBe("recording");
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    await hook.unmount();
  });

  test("a dictation taken into a chat is named for the message its text goes into", async () => {
    for (const answer of [{ taken: true }, { taken: false }, "already_taken"] as const) {
      const server = new FakeServer();
      const takes: Array<{ recordingId: string; sessionId: string }> = [];
      server.client.takeDictation = async (_workspaceId, recordingId, request) => {
        takes.push({ recordingId, sessionId: request.sessionId });
        if (answer === "already_taken") {
          throw Object.assign(new Error("already taken"), { status: 409 });
        }
        // Taken, it is no longer offered; not taken, the server deleted it
        // (a workspace that keeps no audio). Either way it leaves the list.
        server.recordings.delete(recordingId);
        return answer;
      };
      const named: string[] = [];
      const { platform } = fakePlatform(server);
      const { hook, draft } = await renderDurable(server, platform, {
        sessionId: "session-1",
        onTaken: (recordingId) => named.push(recordingId),
      });
      await act(async () => {
        await hook.result.current.start();
      });
      const id = hook.result.current.recordingId!;
      await act(async () => {
        hook.result.current.stop();
        await settle();
      });
      await waitFor(() => hook.result.current.status === "idle");
      expect(takes).toEqual([{ recordingId: id, sessionId: "session-1" }]);
      // Taken into the chat, not deleted.
      expect(server.deletes).toEqual([]);
      if (answer === "already_taken") {
        // Another tab took it: its text is never inserted twice.
        expect(draft.value).toBe("");
        expect(named).toEqual([]);
      } else {
        expect(draft.value).toBe("hello voice");
        // Only a dictation the chat kept is named for the message.
        expect(named).toEqual(answer.taken ? [id] : []);
      }
      await hook.unmount();
    }
  }, 20_000);

  test("never inserts a dictation another tab already took", async () => {
    const server = new FakeServer();
    server.heard = null;
    const { platform } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    server.complete(id, "taken elsewhere");
    // Another tab deleted it between our transcript read and our delete.
    const originalDelete = server.client.deleteRecording;
    server.client.deleteRecording = async (workspaceId, recordingId) => {
      server.recordings.delete(recordingId);
      await originalDelete(workspaceId, recordingId);
    };
    await waitFor(() => hook.result.current.status === "idle");
    expect(draft.value).toBe("");
    await hook.unmount();
  });

  test("offers a dictation an earlier page left, and inserts it only when asked", async () => {
    const server = new FakeServer();
    server.seed({ id: "left-behind", state: "ready", text: "from yesterday" });
    server.seed({ id: "other-tab", state: "capturing" });
    server.seed({ id: "elsewhere", workspaceId: "ws-2", state: "ready", text: "other workspace" });
    const { platform } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform, { initialValue: "draft" });

    await waitFor(() => hook.result.current.status === "transcript-ready");
    expect(hook.result.current.recordingId).toBe("left-behind");
    expect(hook.result.current.savedTranscript).toBe("from yesterday");
    expect(hook.result.current.hasRecoverableRecording).toBe(true);
    expect(draft.value).toBe("draft");

    await act(async () => {
      await hook.result.current.insertSavedTranscript();
      await settle();
    });
    expect(draft.value).toBe("draft from yesterday");
    expect(server.recordings.has("left-behind")).toBe(false);
    // One still being spoken in another tab is that tab's to finish.
    expect(server.recordings.has("other-tab")).toBe(true);
    expect(hook.result.current.status).toBe("idle");
    await hook.unmount();
  });

  test("a host that dictates elsewhere leaves saved dictations for the composer", async () => {
    const server = new FakeServer();
    server.seed({ id: "left-behind", state: "ready", text: "from yesterday" });
    const { platform } = fakePlatform(server);
    const { hook } = await renderDurable(server, platform, { recover: false });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await settle();
    });
    expect(hook.result.current.status).toBe("idle");
    expect(hook.result.current.savedTranscript).toBeNull();
    expect(server.recordings.has("left-behind")).toBe(true);
    await hook.unmount();
  });

  test("a list answer without recordings leaves the composer quiet and still dictating", async () => {
    // A host proxy or test double answering the list route with another
    // route's body (here a session), or failing outright.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const listRecordings of [
        async () => ({ id: "session-1", status: "running" }) as never,
        async () => ({ items: [] }) as never,
        async () => undefined as never,
        async () => ({ recordings: [null, { state: "ready" }], nextBefore: null }) as never,
        async () => {
          throw new Error("refused");
        },
      ]) {
        const server = new FakeServer();
        server.heard = "still works";
        const { platform } = fakePlatform(server);
        const { hook, draft } = await renderDurable(server, platform, {
          recordings: { ...server.client, listRecordings },
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          await settle();
        });
        expect(hook.result.current.status).toBe("idle");
        expect(hook.result.current.error).toBeNull();

        await act(async () => {
          expect(await hook.result.current.start()).toBe(true);
        });
        await act(async () => {
          hook.result.current.stop();
          await settle();
        });
        await waitFor(() => hook.result.current.status === "idle");
        expect(draft.value).toBe("still works");
        // Taking it looks again, through the same answer: still quiet.
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          await settle();
        });
        expect(hook.result.current.status).toBe("idle");
        await hook.unmount();
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("release lets go of a held dictation without deleting it", async () => {
    const server = new FakeServer();
    server.failNext = "voice_provider";
    const { platform } = fakePlatform(server);
    const { hook } = await renderDurable(server, platform, { recover: false });
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "error");
    expect(hook.result.current.hasRecoverableRecording).toBe(true);

    await act(async () => {
      hook.result.current.release();
      await settle();
    });
    expect(hook.result.current.status).toBe("idle");
    expect(hook.result.current.hasRecoverableRecording).toBe(false);
    // Still saved: the composer offers it.
    expect(server.recordings.has(id)).toBe(true);
    expect(server.deletes).toEqual([]);
    // A new dictation can start straight away.
    await act(async () => {
      expect(await hook.result.current.start()).toBe(true);
    });
    await hook.unmount();
  });

  test("finishes uploading a dictation a closed page left on this device, then offers it", async () => {
    const server = new FakeServer();
    server.heard = "left mid-sentence";
    const store = createMemoryRecordingChunkStore();
    // A page started a dictation, saved a chunk, and was closed before it stopped.
    const crashed = new RecordingUploader({ client: server.client, store });
    await crashed.begin({
      workspaceId: "ws-1",
      recordingId: "crashed",
      create: {
        recordingId: "crashed",
        purpose: "dictation",
        tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
      },
    } as never);
    await crashed.addChunk({
      recordingId: "crashed",
      trackNumber: 0,
      chunkNumber: 0,
      bytes: new Uint8Array([1, 2, 3]),
      sha256: "00",
      startMilliseconds: 0,
      durationMilliseconds: 1_000,
    });
    crashed.dispose();
    await waitFor(() => server.recordings.has("crashed"));
    expect(server.recordings.get("crashed")?.state).toBe("capturing");

    const { platform } = fakePlatform(server, { store });
    const { hook, draft } = await renderDurable(server, platform);
    await waitFor(() => hook.result.current.status === "transcript-ready");
    expect(hook.result.current.recordingId).toBe("crashed");
    expect(hook.result.current.savedTranscript).toBe("left mid-sentence");
    expect(draft.value).toBe("");
    await act(async () => {
      await hook.result.current.insertSavedTranscript();
      await settle();
    });
    expect(draft.value).toBe("left mid-sentence");
    expect(server.recordings.has("crashed")).toBe(false);
    await hook.unmount();
  });

  test("a failed transcription keeps the dictation, and retry hears it again", async () => {
    const server = new FakeServer();
    server.failNext = "voice_provider";
    const { platform } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "error");
    expect(hook.result.current.error).toBe("provider");
    expect(hook.result.current.hasRecoverableRecording).toBe(true);
    expect(server.recordings.has(id)).toBe(true);

    server.heard = "second try";
    await act(async () => {
      hook.result.current.retry();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "idle");
    expect(server.transcriptRequests).toEqual([id]);
    expect(draft.value).toBe("second try");
    await hook.unmount();
  });

  test("a dictation with no words says so, rather than nothing happening", async () => {
    const server = new FakeServer();
    server.heard = "";
    const { platform } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform, { initialValue: "kept" });
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "error");
    expect(hook.result.current.error).toBe("no_speech");
    // Nothing is kept to retry: it is deleted like any taken dictation.
    expect(hook.result.current.hasRecoverableRecording).toBe(false);
    expect(server.recordings.has(id)).toBe(false);
    expect(draft.value).toBe("kept");
    // A new dictation starts from the error.
    server.heard = "now heard";
    await act(async () => {
      expect(await hook.result.current.start()).toBe(true);
    });
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  });

  test("a microphone that sends no sound is shown while recording and named after", async () => {
    const server = new FakeServer();
    server.heard = "";
    const timings = mock(
      async (..._args: Parameters<NonNullable<typeof server.client.reportRecordingTimings>>) =>
        undefined,
    );
    server.client.reportRecordingTimings = timings;
    const { platform, recorders } = fakePlatform(server);
    const { hook } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    expect(hook.result.current.microphoneSilent).toBe(false);
    await act(async () => {
      recorders[0]!.silence(true, "Headset");
      await settle();
    });
    expect(hook.result.current.microphoneSilent).toBe(true);
    expect(hook.result.current.microphoneLabel).toBe("Headset");
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "error");
    expect(hook.result.current.error).toBe("no_sound");
    expect(hook.result.current.microphoneSilent).toBe(false);
    await waitFor(() => timings.mock.calls.length > 0);
    expect(timings.mock.calls[0]?.[2]).toMatchObject({
      purpose: "dictation",
      microphoneSilent: true,
    });
    await hook.unmount();
  });

  test("the waveform follows a microphone the recorder opened again", async () => {
    const server = new FakeServer();
    const { platform, recorders, stream } = fakePlatform(server);
    const { hook } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    expect(hook.result.current.stream).toBe(stream);
    let reopened: MediaStream | null = null;
    await act(async () => {
      reopened = recorders[0]!.reopen("Headset");
      await settle();
    });
    // The waveform follows the input the recorder opened again.
    expect(hook.result.current.stream).toBe(reopened!);
    expect(hook.result.current.microphoneLabel).toBe("Headset");
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "idle");
    expect(hook.result.current.stream).toBeNull();
    await hook.unmount();
  });

  test("a microphone that starts sending sound is no longer shown as silent", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    await act(async () => {
      recorders[0]!.silence(true);
      await settle();
    });
    expect(hook.result.current.microphoneSilent).toBe(true);
    await act(async () => {
      recorders[0]!.silence(false);
      await settle();
    });
    expect(hook.result.current.microphoneSilent).toBe(false);
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "idle");
    expect(draft.value).toBe("hello voice");
    await hook.unmount();
  });

  test("Cancel deletes the dictation, so nothing offers it again; Escape never does", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    const { hook, draft, advance } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    advance(45_000);
    // A stray Escape loses no speech.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      await settle();
    });
    expect(hook.result.current.status).toBe("recording");
    expect(recorders[0]?.discarded).toBe(false);
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    expect(hook.result.current.status).toBe("idle");
    expect(hook.result.current.hasRecoverableRecording).toBe(false);
    expect(recorders[0]?.discarded).toBe(true);
    expect(server.recordings.has(id)).toBe(false);
    expect(draft.value).toBe("");
    await hook.unmount();
  });

  test("a cancelled dictation that is still stopping leaves the next one its controls", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    let stopped!: () => void;
    const slow = new Promise<void>((done) => (stopped = done));
    const create = platform.createRecorder;
    platform.createRecorder = (options) => {
      const recorder = create(options);
      if (recorders.length > 1) return recorder;
      const stop = recorder.stop.bind(recorder);
      recorder.stop = async () => {
        await slow;
        return await stop();
      };
      return recorder;
    };
    const { hook } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    expect(hook.result.current.status).toBe("saving");
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    await act(async () => {
      await hook.result.current.start();
    });
    expect(hook.result.current.status).toBe("recording");
    await act(async () => {
      stopped();
      await settle();
    });
    expect(hook.result.current.status).toBe("recording");
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    expect(hook.result.current.status).toBe("idle");
    expect(recorders[1]?.discarded).toBe(true);
    await hook.unmount();
  });

  test("setting a dictation aside keeps real speech; only an accidental start is thrown away", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    const { hook, draft, advance } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    advance(45_000);
    await act(async () => {
      hook.result.current.setAside();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "transcript-ready");
    expect(recorders[0]?.stopped).toBe(true);
    expect(hook.result.current.savedTranscript).toBe("hello voice");
    expect(draft.value).toBe("");
    expect(server.recordings.has(id)).toBe(true);
    await hook.unmount();

    const quick = new FakeServer();
    const second = fakePlatform(quick);
    const accidental = await renderDurable(quick, second.platform);
    await act(async () => {
      await accidental.hook.result.current.start();
    });
    accidental.advance(1_000);
    await act(async () => {
      accidental.hook.result.current.setAside();
      await settle();
    });
    expect(accidental.hook.result.current.status).toBe("idle");
    expect(second.recorders[0]?.discarded).toBe(true);
    expect(quick.recordings.size).toBe(0);
    await accidental.hook.unmount();
  });

  test("cancel while it is being heard deletes it; an offered one only stops retrying", async () => {
    const server = new FakeServer();
    server.heard = null;
    const { platform } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    await waitFor(() => hook.result.current.status === "transcribing");
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    expect(hook.result.current.status).toBe("idle");
    expect(hook.result.current.hasRecoverableRecording).toBe(false);
    expect(server.recordings.has(id)).toBe(false);
    expect(draft.value).toBe("");
    await hook.unmount();

    // A dictation an earlier page left, offered here and still being heard.
    const left = new FakeServer();
    left.heard = null;
    const leftId = left.seed({ id: "left-behind", state: "processing" }).id;
    const offered = await renderDurable(left, fakePlatform(left).platform);
    await waitFor(() => offered.hook.result.current.status === "retrying");
    await act(async () => {
      offered.hook.result.current.cancel();
      await settle();
    });
    expect(offered.hook.result.current.status).toBe("recovered");
    expect(offered.hook.result.current.hasRecoverableRecording).toBe(true);
    expect(left.recordings.has(leftId)).toBe(true);
    await offered.hook.unmount();
  });

  test("storage that can't be reached is said while saving, and Cancel keeps the dictation here", async () => {
    const server = new FakeServer();
    server.storageDown = true;
    const { platform } = fakePlatform(server, {
      chunks: [new Uint8Array([1, 2])],
      elapsedMilliseconds: 6_000,
      uploadOnStop: true,
    });
    const { hook } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    expect(hook.result.current.status).toBe("saving");
    // Not at the first failed upload: only once storage keeps refusing while the server answers.
    expect(hook.result.current.storageUnreachable).toBe(false);
    await waitFor(() => hook.result.current.storageUnreachable, 8_000);
    expect(hook.result.current.storageUnreachable).toBe(true);
    expect(hook.result.current.status).toBe("saving");

    // Nothing else keeps its speech here, so Cancel keeps the dictation instead of deleting it.
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    expect(hook.result.current.status).toBe("recovered");
    expect(hook.result.current.hasRecoverableRecording).toBe(true);
    expect(hook.result.current.storageUnreachable).toBe(false);
    expect(server.recordings.has(id)).toBe(true);

    // Storage is back: the kept dictation is sent and finished, and still offered here.
    server.storageDown = false;
    await act(async () => {
      globalThis.dispatchEvent(new Event("online"));
      await settle();
    });
    await waitFor(() => server.recordings.get(id)?.state !== "capturing", 8_000);
    expect(server.recordings.get(id)?.state).not.toBe("capturing");
    expect(server.recordings.has(id)).toBe(true);
    expect(hook.result.current.hasRecoverableRecording).toBe(true);
    await hook.unmount();
  }, 20_000);

  test("a host that keeps speech gets a cancelled dictation's copy before it is deleted", async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
    for (const when of ["recording", "transcribing"] as const) {
      const server = new FakeServer();
      server.heard = null;
      const { platform } = fakePlatform(server, { chunks, elapsedMilliseconds: 6_000 });
      const copies: Array<{ bytes: number[]; cancelled: boolean; durationMilliseconds: number }> =
        [];
      const { hook } = await renderDurable(server, platform, {
        onAudio: (copy) => {
          void copy.audio.arrayBuffer().then((buffer) =>
            copies.push({
              bytes: [...new Uint8Array(buffer)],
              cancelled: copy.cancelled === true,
              durationMilliseconds: copy.durationMilliseconds,
            }),
          );
        },
      });
      await act(async () => {
        await hook.result.current.start();
      });
      const id = hook.result.current.recordingId!;
      if (when === "transcribing") {
        await act(async () => {
          hook.result.current.stop();
          await settle();
        });
        await waitFor(() => hook.result.current.status === "transcribing");
      }
      await act(async () => {
        hook.result.current.cancel();
        await settle();
      });
      await waitFor(() => copies.some((copy) => copy.cancelled));
      expect(copies.at(-1)).toEqual({
        bytes: [1, 2, 3],
        cancelled: true,
        durationMilliseconds: 6_000,
      });
      expect(hook.result.current.status).toBe("idle");
      expect(server.recordings.has(id)).toBe(false);
      await hook.unmount();
    }

    // An accidental start leaves nothing to keep.
    const server = new FakeServer();
    const { platform } = fakePlatform(server, { chunks });
    let given = 0;
    const { hook } = await renderDurable(server, platform, { onAudio: () => (given += 1) });
    await act(async () => {
      await hook.result.current.start();
    });
    await act(async () => {
      hook.result.current.cancel();
      await settle();
    });
    expect(given).toBe(0);
    expect(server.recordings.size).toBe(0);
    await hook.unmount();
  });

  test("inserts offline and deletes the dictation once the server is back", async () => {
    const server = new FakeServer();
    const { platform } = fakePlatform(server);
    const first = await renderDurable(server, platform);
    await act(async () => {
      await first.hook.result.current.start();
    });
    const id = first.hook.result.current.recordingId!;
    server.deleteFails = "offline";
    await act(async () => {
      first.hook.result.current.stop();
      await settle();
    });
    await waitFor(() => first.hook.result.current.status === "idle");
    expect(first.draft.value).toBe("hello voice");
    expect(server.recordings.has(id)).toBe(true);
    await first.hook.unmount();

    // The next composer finds it, sees its text is already in a draft, and deletes it.
    server.deleteFails = null;
    const second = await renderDurable(server, platform);
    await waitFor(() => !server.recordings.has(id));
    expect(server.recordings.has(id)).toBe(false);
    expect(second.hook.result.current.status).toBe("idle");
    expect(second.draft.value).toBe("");
    await second.hook.unmount();
  });

  test("a new workspace stops capture but keeps the dictation for its own workspace", async () => {
    const server = new FakeServer();
    const { platform, recorders } = fakePlatform(server);
    const { hook, draft } = await renderDurable(server, platform);
    await act(async () => {
      await hook.result.current.start();
    });
    const id = hook.result.current.recordingId!;
    await hook.rerender({ value: "", workspaceId: "ws-2" });
    await act(async () => {
      await settle();
    });
    expect(recorders[0]?.stopped).toBe(true);
    expect(recorders[0]?.discarded).toBe(false);
    expect(hook.result.current.status).toBe("idle");
    expect(server.recordings.has(id)).toBe(true);
    expect(draft.value).toBe("");
    await hook.unmount();
  });

  test("a denied microphone is a plain error with nothing saved", async () => {
    const server = new FakeServer();
    const { platform } = fakePlatform(server, { deny: true });
    const { hook } = await renderDurable(server, platform);
    await act(async () => {
      expect(await hook.result.current.start()).toBe(false);
    });
    expect(hook.result.current.status).toBe("error");
    expect(hook.result.current.error).toBe("permission_denied");
    expect(hook.result.current.hasRecoverableRecording).toBe(false);
    expect(server.recordings.size).toBe(0);
    await hook.unmount();
  });
});

describe("useVoiceInput: one request", () => {
  test("a client without the recordings API records in memory and sends one request", async () => {
    const { track } = installMediaMocks();
    const calls: unknown[] = [];
    let draft = "";
    const hook = await renderHook(
      (props: { value: string }) =>
        useVoiceInput({
          client: {
            transcribeAudio: async (_workspaceId: string, input: unknown) => {
              calls.push(input);
              return { text: "hello voice", languages: ["en"] };
            },
          },
          workspaceId: "ws-1",
          capability: resumableCapability,
          enabled: true,
          value: props.value,
          setValue: (value) => {
            draft = value;
          },
          focusInput: () => undefined,
          language: "en",
        }),
      { value: draft },
    );
    expect(hook.result.current.available).toBe(true);
    await act(async () => {
      await hook.result.current.start();
    });
    expect(hook.result.current.status).toBe("recording");
    expect(FakeMediaRecorder.instances[0]?.startTimeslice).toBe(
      VOICE_RECORDING_TIMESLICE_MILLISECONDS,
    );
    expect(hook.result.current.locallySaved).toBe(false);
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ language: "en" });
    expect(draft).toBe("hello voice");
    expect(track.stop).toHaveBeenCalled();
    expect(hook.result.current.status).toBe("idle");
    await hook.unmount();
  });

  test("refuses audio above the one-request size without sending it", async () => {
    installMediaMocks();
    let calls = 0;
    const hook = await renderHook(
      () =>
        useVoiceInput({
          client: {
            transcribeAudio: async () => {
              calls += 1;
              return { text: "oversized", languages: [] };
            },
          },
          workspaceId: "ws-1",
          capability: { ...capability, maxSizeBytes: 2 },
          enabled: true,
          value: "",
          setValue: () => undefined,
          focusInput: () => undefined,
        }),
      undefined,
    );
    await act(async () => {
      await hook.result.current.start();
    });
    await act(async () => {
      hook.result.current.stop();
      await settle();
    });
    expect(calls).toBe(0);
    expect(hook.result.current.status).toBe("error");
    expect(hook.result.current.error).toBe("too_large");
    await hook.unmount();
  });

  test("an EU-only refusal (422 region_restricted) is a region error, with or without details", async () => {
    for (const details of [{ code: "region_restricted" }, undefined]) {
      installMediaMocks();
      let calls = 0;
      const refusal = new OpenGeniApiError(
        422,
        JSON.stringify({
          error: {
            status: 422,
            code: "region_restricted",
            message: "Not supported in EU",
            retryable: false,
            outcomeUnknown: false,
            ...(details ? { details } : {}),
          },
        }),
        { mutation: true },
      );
      const hook = await renderHook(
        () =>
          useVoiceInput({
            client: {
              transcribeAudio: async () => {
                calls += 1;
                throw refusal;
              },
            },
            workspaceId: "ws-1",
            capability: resumableCapability,
            enabled: true,
            value: "",
            setValue: () => undefined,
            focusInput: () => undefined,
          }),
        undefined,
      );
      await act(async () => {
        await hook.result.current.start();
      });
      await act(async () => {
        hook.result.current.stop();
        await settle();
      });
      expect(calls).toBe(1);
      expect(hook.result.current.status).toBe("error");
      expect(hook.result.current.error).toBe("region_restricted");
      await hook.unmount();
    }
  });

  test("permission denial is controlled and a cancelled start stays cancelled", async () => {
    installMediaMocks({ deny: true });
    let draft = "keep";
    const denied = await renderHook(
      () =>
        useVoiceInput({
          client: { transcribeAudio: async () => ({ text: "nope", languages: [] }) },
          workspaceId: "ws-1",
          capability,
          enabled: true,
          value: draft,
          setValue: (value) => {
            draft = value;
          },
          focusInput: () => undefined,
        }),
      undefined,
    );
    await act(async () => {
      expect(await denied.result.current.start()).toBe(false);
    });
    expect(denied.result.current.status).toBe("error");
    expect(denied.result.current.error).toBe("permission_denied");
    expect(draft).toBe("keep");
    await denied.unmount();

    installMediaMocks();
    let grant!: (stream: MediaStream) => void;
    const track = { stop: mock(() => undefined) };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () =>
          new Promise<MediaStream>((resolve) => {
            grant = resolve;
          }),
      },
    });
    const late = await renderHook(
      () =>
        useVoiceInput({
          client: { transcribeAudio: async () => ({ text: "late", languages: [] }) },
          workspaceId: "ws-1",
          capability,
          enabled: true,
          value: "",
          setValue: () => undefined,
          focusInput: () => undefined,
        }),
      undefined,
    );
    let started: Promise<boolean> | null = null;
    await act(async () => {
      started = late.result.current.start();
      await settle();
    });
    expect(late.result.current.status).toBe("requesting-permission");
    await act(async () => {
      late.result.current.cancel();
      grant({ getTracks: () => [track] } as unknown as MediaStream);
      expect(await started!).toBe(false);
    });
    expect(late.result.current.status).toBe("idle");
    expect(track.stop).toHaveBeenCalled();
    await late.unmount();
  });
});

describe("composer dictation", () => {
  test("Done puts the dictation in the box and never sends", async () => {
    const server = new FakeServer();
    server.heard = "from mic";
    const { platform } = fakePlatform(server);
    const sends: string[] = [];
    let draft = "";

    function Harness() {
      const [value, setValue] = useState("");
      draft = value;
      return (
        <ChatComposer
          composer={composerState(value, setValue, sends)}
          transcription={{
            client: { transcribeAudio: async () => ({ text: "", languages: [] }) },
            recordings: server.client,
            platform,
            workspaceId: "ws-1",
            capability: resumableCapability,
            workspaceEnabled: true,
          }}
        />
      );
    }

    mounted = await renderComponent(<Harness />);
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Start voice input']")
        ?.click();
      await settle();
    });
    expect(mounted.container.querySelector("[data-voice-waveform]")).toBeTruthy();
    expect(mounted.container.querySelector("[aria-label='Discard dictation']")).toBeTruthy();
    // Finishing reads as Done with a check, never as a Stop square.
    const done = mounted.container.querySelector<HTMLButtonElement>(
      "[aria-label='Done, add to message']",
    );
    expect(done?.textContent).toBe("Done");
    expect(done?.querySelector("svg.lucide-check")).not.toBeNull();
    expect(done?.querySelector("svg.lucide-square")).toBeNull();
    await act(async () => {
      done?.click();
      await settle();
    });
    await waitFor(() => draft === "from mic");
    expect(draft).toBe("from mic");
    expect(sends).toHaveLength(0);
  });

  test("a dictation whose uploads can't reach storage says so instead of a shimmer", async () => {
    const server = new FakeServer();
    server.storageDown = true;
    const { platform } = fakePlatform(server, {
      chunks: [new Uint8Array([1, 2])],
      elapsedMilliseconds: 6_000,
      uploadOnStop: true,
    });

    function Harness() {
      const [value, setValue] = useState("");
      return (
        <ChatComposer
          composer={composerState(value, setValue, [])}
          transcription={{
            client: { transcribeAudio: async () => ({ text: "", languages: [] }) },
            recordings: server.client,
            platform,
            workspaceId: "ws-1",
            capability: resumableCapability,
            workspaceEnabled: true,
          }}
        />
      );
    }

    mounted = await renderComponent(<Harness />);
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Start voice input']")
        ?.click();
      await settle();
    });
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Done, add to message']")
        ?.click();
      await settle();
    });
    const selector = "[data-og-dictation-storage-unreachable]";
    expect(mounted.container.querySelector(selector)).toBeNull();
    await waitFor(() => mounted?.container.querySelector(selector) != null, 8_000);
    const notice = mounted.container.querySelector(selector);
    expect(notice?.textContent).toBe("Can't reach file storage");
    expect(notice?.getAttribute("title")).toBe(
      "Can't reach file storage. Your dictation is kept on this device and will be sent when storage is back.",
    );

    // Storage is back: the notice goes away as the dictation is sent.
    server.storageDown = false;
    await act(async () => {
      globalThis.dispatchEvent(new Event("online"));
      await settle();
    });
    await waitFor(() => mounted?.container.querySelector(selector) == null, 8_000);
    expect(mounted.container.querySelector(selector)).toBeNull();
  }, 20_000);

  test("text heard during a send waits until the composer is free", async () => {
    const server = new FakeServer();
    server.heard = null;
    const { platform } = fakePlatform(server);
    let finishSend!: () => void;
    const sendPending = new Promise<void>((resolve) => {
      finishSend = resolve;
    });
    let draft = "send this";
    const sends: string[] = [];

    function Harness() {
      const [value, setValue] = useState("send this");
      const [sending, setSending] = useState(false);
      draft = value;
      return (
        <ChatComposer
          composer={{
            ...composerState(value, setValue, sends),
            sending,
            send: async () => {
              sends.push(value);
              setSending(true);
              await sendPending;
              setSending(false);
              return true;
            },
          }}
          disabled={sending}
          transcription={{
            client: { transcribeAudio: async () => ({ text: "", languages: [] }) },
            recordings: server.client,
            platform,
            workspaceId: "ws-1",
            capability: resumableCapability,
            workspaceEnabled: true,
          }}
        />
      );
    }

    mounted = await renderComponent(<Harness />);
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Start voice input']")
        ?.click();
      await settle();
    });
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Done, add to message']")
        ?.click();
      await settle();
    });
    await act(async () => {
      mounted?.container.querySelector<HTMLButtonElement>("[aria-label='Send message']")?.click();
      await settle();
    });
    expect(sends).toEqual(["send this"]);
    const id = [...server.recordings.keys()][0]!;
    server.complete(id, "later words");
    await waitFor(() => server.deletes.length > 0, 300);
    expect(draft).toBe("send this");
    expect(server.recordings.has(id)).toBe(true);
    await act(async () => {
      finishSend();
      await sendPending;
      await settle();
    });
    await waitFor(() => draft !== "send this");
    expect(draft).toBe("send this later words");
    expect(server.recordings.has(id)).toBe(false);
  });

  test("an accidental start cancelled at once leaves the draft and sends nothing", async () => {
    const server = new FakeServer();
    const { platform } = fakePlatform(server);
    const sends: string[] = [];
    let draft = "keep me";

    function Harness() {
      const [value, setValue] = useState("keep me");
      draft = value;
      return (
        <ChatComposer
          composer={composerState(value, setValue, sends)}
          transcription={{
            client: { transcribeAudio: async () => ({ text: "", languages: [] }) },
            recordings: server.client,
            platform,
            workspaceId: "ws-1",
            capability: resumableCapability,
            workspaceEnabled: true,
          }}
        />
      );
    }

    mounted = await renderComponent(<Harness />);
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Start voice input']")
        ?.click();
      await settle();
    });
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>("[aria-label='Discard dictation']")
        ?.click();
      await settle();
    });
    expect(draft).toBe("keep me");
    expect(sends).toHaveLength(0);
    expect(server.recordings.size).toBe(0);
    expect(mounted.container.querySelector("[aria-label='Start voice input']")).toBeTruthy();
  });

  test("a start error is dismissible and cleared when live voice takes the mic", async () => {
    installMediaMocks({ deny: true });
    let suppress: (value: boolean) => void = () => undefined;

    function Harness() {
      const [value, setValue] = useState("");
      const [suppressed, setSuppressed] = useState(false);
      suppress = setSuppressed;
      return (
        <ChatComposer
          composer={composerState(value, setValue, [])}
          transcriptionSuppressed={suppressed}
          transcription={{
            client: { transcribeAudio: async () => ({ text: "", languages: [] }) },
            workspaceId: "ws-1",
            capability,
            workspaceEnabled: true,
          }}
        />
      );
    }

    mounted = await renderComponent(<Harness />);
    const blocked =
      "[aria-label='Dismiss: Microphone access is blocked. Allow it in site settings, then try again.']";
    const startOnce = async () =>
      await act(async () => {
        mounted?.container.querySelector<HTMLButtonElement>("[data-og-composer-dictate]")?.click();
        await settle();
      });

    await startOnce();
    expect(mounted.container.querySelector(blocked)).toBeTruthy();
    await act(async () => {
      mounted?.container.querySelector<HTMLButtonElement>(blocked)?.click();
      await settle();
    });
    expect(mounted.container.querySelector(blocked)).toBeNull();

    await startOnce();
    expect(mounted.container.querySelector(blocked)).toBeTruthy();
    await act(async () => {
      suppress(true);
      await settle();
    });
    await act(async () => {
      suppress(false);
      await settle();
    });
    expect(mounted.container.querySelector(blocked)).toBeNull();
    expect(mounted.container.querySelector("[aria-label='Start voice input']")).toBeTruthy();
  });
});

describe("the mic in an EU-only workspace", () => {
  const context = (config: Record<string, unknown>) =>
    ({
      client: { transcribeAudio: async () => ({ text: "", languages: [] }) },
      workspaces: [{ id: "ws-1", settings: {} }],
      clientConfig: config,
    }) as unknown as Parameters<typeof composerTranscription>[0];

  test("stays, switched off, and says Not supported in EU", async () => {
    const transcription = composerTranscription(
      context({
        voiceInput: { available: true, providers: ["azure-speech"] },
        inferenceFeatures: [
          { id: "voice_input", available: false, unavailableReason: "region_restricted" },
        ],
      }),
      "ws-1",
    );
    const sends: string[] = [];
    mounted = await renderComponent(
      <ChatComposer composer={composerState("", () => {}, sends)} transcription={transcription} />,
    );
    const mic = mounted.container.querySelector<HTMLButtonElement>(
      "[aria-label='Not supported in EU']",
    );
    expect(mic).toBeTruthy();
    expect(mounted.container.querySelector("[aria-label='Start voice input']")).toBeNull();
    await act(async () => {
      mic!.click();
      await settle();
    });
    expect(mounted.container.querySelector("[data-voice-waveform]")).toBeNull();
  });

  test("an available mic is unchanged; without voice input there is no mic", () => {
    const available = composerTranscription(
      context({
        voiceInput: { available: true, providers: ["azure-speech"] },
        inferenceFeatures: [{ id: "voice_input", available: true, unavailableReason: null }],
      }),
      "ws-1",
    );
    expect(available?.capability?.available).toBe(true);
    expect(available?.workspaceEnabled).toBe(true);
    expect(composerTranscription(context({ voiceInput: { available: false } }), "ws-1")).toBe(
      undefined,
    );
  });

  test("no speech-to-text route at all: no mic, and no EU label", () => {
    expect(
      composerTranscription(
        context({
          voiceInput: { available: false, providers: [] },
          inferenceFeatures: [{ id: "voice_input", available: false, unavailableReason: null }],
        }),
        "ws-1",
      ),
    ).toBe(undefined);
  });
});

test("appendFinalTranscript inserts once with spacing", () => {
  expect(appendFinalTranscript("", "hello")).toBe("hello");
  expect(appendFinalTranscript("hi", "there")).toBe("hi there");
  expect(appendFinalTranscript("hi ", "there")).toBe("hi there");
  expect(appendFinalTranscript("hi", "   ")).toBe("hi");
});
