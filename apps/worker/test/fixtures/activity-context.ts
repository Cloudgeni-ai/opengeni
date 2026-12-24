import { Context } from "@temporalio/activity";

/** The Temporal activity context a turn worker gives runAgentTurn. */
export function activityContext(signal: AbortSignal): Context {
  const cancelled = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  cancelled.catch(() => undefined);
  const info = {
    activityId: "1",
    activityType: "runAgentTurn",
    attempt: 1,
    heartbeatTimeoutMs: 120_000,
    isLocal: false,
    taskQueue: "turns",
  } as unknown as Context["info"];
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, log() {} };
  return new Context(
    info,
    cancelled,
    signal,
    () => undefined,
    undefined,
    log as unknown as Context["log"],
    undefined as unknown as Context["metricMeter"],
    {} as never,
  );
}
