import {
  CODEX_REALTIME_V3_MAX_EVENT_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
  type CodexRealtimeV3Bridge,
  parseCodexRealtimeV3Event,
} from "../codex-realtime-v3";
import { CodexRealtimeGenerationError } from "./failures";

type CodexRealtimeEarlyEventBuffer = {
  attach(events: RTCDataChannel): void;
  handoff(bridge: CodexRealtimeV3Bridge): void;
  close(): void;
};

export function createCodexRealtimeEarlyEventBuffer(input: {
  onFatal(error: Error): void;
}): CodexRealtimeEarlyEventBuffer {
  let events: RTCDataChannel | null = null;
  let buffered: string[] = [];
  let bufferedBytes = 0;
  let fatal = false;

  const detach = (): void => {
    events?.removeEventListener("message", onMessage);
    events = null;
  };
  const fail = (): void => {
    if (fatal) return;
    fatal = true;
    detach();
    buffered = [];
    bufferedBytes = 0;
    input.onFatal(
      new CodexRealtimeGenerationError(
        "Codex realtime activation event buffer exceeded its hard limit",
      ),
    );
  };
  const onMessage = (message: MessageEvent): void => {
    if (fatal || typeof message.data !== "string") return;
    const parsed = parseCodexRealtimeV3Event(message.data);
    // Invalid and oversized provider input is quarantined before it can occupy
    // activation memory. Audio deltas are ephemeral browser playback only.
    if (!parsed.ok || parsed.event.type === "output_audio.delta") return;
    const bytes = new TextEncoder().encode(message.data).byteLength;
    if (
      bytes > CODEX_REALTIME_V3_MAX_EVENT_BYTES ||
      buffered.length + 1 > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES ||
      bufferedBytes + bytes > CODEX_REALTIME_V3_PENDING_MAX_BYTES
    ) {
      fail();
      return;
    }
    buffered.push(message.data);
    bufferedBytes += bytes;
  };

  return {
    attach: (channel) => {
      if (fatal || events === channel) return;
      if (events) throw new Error("Codex realtime activation buffer is already attached");
      events = channel;
      events.addEventListener("message", onMessage);
    },
    handoff: (bridge) => {
      if (fatal) {
        bridge.close();
        return;
      }
      // JavaScript event dispatch cannot interleave between these synchronous
      // operations. Reentrant arrivals append to the same array and are picked
      // up by the loop before the early listener is removed; the direct bridge
      // listener is enabled only after that removal, so there is no duplicate.
      for (let index = 0; index < buffered.length; index += 1) {
        void bridge.ingest(buffered[index]!).catch(() => undefined);
      }
      buffered = [];
      bufferedBytes = 0;
      detach();
      bridge.listen();
    },
    close: () => {
      detach();
      buffered = [];
      bufferedBytes = 0;
    },
  };
}
