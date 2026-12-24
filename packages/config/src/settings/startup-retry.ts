import { isInvalidConnectionSetting } from "../connection-url";
import type { Settings } from "./schema";
import { delay } from "@opengeni/contracts/values";

export type StartupRetryOptions = {
  shouldRetry?: (error: unknown) => boolean;
  attempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (event: {
    label: string;
    attempt: number;
    attempts: number;
    delayMs: number;
    error: unknown;
  }) => void;
  /**
   * Called every `waitingReportMs` while one attempt is still pending. A client
   * that keeps connecting on its own (NATS does) never fails an attempt, so
   * `onRetry` alone would leave the operator without a word.
   */
  onWaiting?: (event: { label: string; waitedMs: number }) => void;
  waitingReportMs?: number;
};

export function startupRetryOptions(
  settings: Settings,
): Required<Pick<StartupRetryOptions, "attempts" | "initialDelayMs" | "maxDelayMs">> {
  return {
    attempts: settings.startupDependencyRetryAttempts,
    initialDelayMs: settings.startupDependencyRetryInitialDelayMs,
    maxDelayMs: settings.startupDependencyRetryMaxDelayMs,
  };
}

export async function retryStartupDependency<T>(
  label: string,
  operation: () => Promise<T>,
  options: StartupRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 30));
  const initialDelayMs = Math.max(0, Math.floor(options.initialDelayMs ?? 1000));
  const maxDelayMs = Math.max(initialDelayMs, Math.floor(options.maxDelayMs ?? 5000));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await reportWhilePending(label, operation, options);
    } catch (error) {
      if (
        attempt >= attempts ||
        isInvalidConnectionSetting(error) ||
        options.shouldRetry?.(error) === false
      ) {
        throw error;
      }
      const delayMs = Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
      options.onRetry?.({ label, attempt, attempts, delayMs, error });
      await delay(delayMs);
    }
  }
  throw new Error(`unreachable startup retry state for ${label}`);
}

const DEFAULT_WAITING_REPORT_MS = 15_000;

async function reportWhilePending<T>(
  label: string,
  operation: () => Promise<T>,
  options: StartupRetryOptions,
): Promise<T> {
  const { onWaiting } = options;
  if (!onWaiting) return await operation();
  const startedAt = performance.now();
  const timer = setInterval(
    () => onWaiting({ label, waitedMs: Math.round(performance.now() - startedAt) }),
    Math.max(1, options.waitingReportMs ?? DEFAULT_WAITING_REPORT_MS),
  );
  // Reporting must not keep a process alive that would otherwise exit.
  timer.unref?.();
  try {
    return await operation();
  } finally {
    clearInterval(timer);
  }
}
