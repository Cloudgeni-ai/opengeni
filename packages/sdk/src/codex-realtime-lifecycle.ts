import type { SessionEvent, SessionRealtimeModel } from "./types";

export type SessionRealtimeLifecycleProjection =
  | {
      state: "active";
      realtimeId: string;
      operationId: string;
      version: number;
      connectionEpoch: number;
      leaseExpiresAt: string;
      model: SessionRealtimeModel;
    }
  | {
      state: "ended";
      realtimeId: string;
      operationId: string;
      version: number;
      connectionEpoch: number;
      reason: "user_stop" | "browser_unload" | "lease_expired";
    };

/** Every realtime voice model id the API accepts. */
export const SESSION_REALTIME_MODELS = [
  "opengeni-azure/gpt-live-1",
  "opengeni-azure/gpt-live-1.2",
  "gpt-live-1-boulder-alpha",
  "opengeni-openai/gpt-live-1.2",
  "opengeni-openai/gpt-live-1.1",
  "workspace-openai/gpt-live-1.2",
  "workspace-openai/gpt-live-1.1",
  "supergrok/grok-voice-think-fast-2.0",
  "opengeni-gateway/openai/gpt-realtime-2.1",
  "opengeni-gateway/openai/gpt-realtime-mini",
  "opengeni-gateway/xai/grok-voice-think-fast-2.0",
  "workspace-gateway/openai/gpt-realtime-2.1",
  "workspace-gateway/openai/gpt-realtime-mini",
  "workspace-gateway/xai/grok-voice-think-fast-2.0",
  "workspace-elevenlabs/eleven_realtime_v1_max",
  "workspace-elevenlabs/eleven_realtime_v1_mini",
] as const satisfies readonly SessionRealtimeModel[];

const SESSION_REALTIME_MODEL_SET: ReadonlySet<unknown> = new Set(SESSION_REALTIME_MODELS);

export function isSessionRealtimeModel(value: unknown): value is SessionRealtimeModel {
  return SESSION_REALTIME_MODEL_SET.has(value);
}

export function projectSessionRealtimeLifecycle(
  events: ReadonlyArray<Pick<SessionEvent, "sequence" | "type" | "payload">>,
): SessionRealtimeLifecycleProjection | null {
  let projected: SessionRealtimeLifecycleProjection | null = null;
  for (const event of [...events].sort((left, right) => left.sequence - right.sequence)) {
    const payload = recordValue(event.payload);
    if (event.type === "session.realtime.started") {
      const realtimeId = stringValue(payload?.realtimeId);
      const operationId = stringValue(payload?.operationId);
      const version = positiveInteger(payload?.version);
      const connectionEpoch = positiveInteger(payload?.connectionEpoch);
      const leaseExpiresAt = stringValue(payload?.leaseExpiresAt);
      const model = realtimeModel(payload?.model);
      if (realtimeId && operationId && version && connectionEpoch && leaseExpiresAt && model) {
        projected = {
          state: "active",
          realtimeId,
          operationId,
          version,
          connectionEpoch,
          leaseExpiresAt,
          model,
        };
      }
    } else if (event.type === "session.realtime.ended") {
      const realtimeId = stringValue(payload?.realtimeId);
      const operationId = stringValue(payload?.operationId);
      const version = positiveInteger(payload?.version);
      const connectionEpoch = positiveInteger(payload?.connectionEpoch);
      const reason = endReason(payload?.reason);
      if (realtimeId && operationId && version && connectionEpoch && reason) {
        projected = {
          state: "ended",
          realtimeId,
          operationId,
          version,
          connectionEpoch,
          reason,
        };
      }
    }
  }
  return projected;
}

function realtimeModel(value: unknown): SessionRealtimeModel | null {
  return isSessionRealtimeModel(value) ? value : null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function endReason(value: unknown): "user_stop" | "browser_unload" | "lease_expired" | null {
  return value === "user_stop" || value === "browser_unload" || value === "lease_expired"
    ? value
    : null;
}
