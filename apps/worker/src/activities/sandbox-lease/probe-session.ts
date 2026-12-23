import type { ProviderCommandSession } from "@opengeni/runtime";
import { RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS } from "./limits";

export type RetainedProcessProbeClient = {
  backendId: string;
  resume?: (state: unknown) => Promise<unknown>;
  deserializeSessionState?: (state: Record<string, unknown>) => Promise<unknown>;
};

export type RetainedProcessProbeSession = ProviderCommandSession & {
  acknowledgeCommandOutput?: (result: string) => Promise<void>;
  execCommand?: (args: {
    cmd: string;
    tty?: boolean;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }) => Promise<unknown>;
  writeStdin?: (args: {
    sessionId: number;
    chars: string;
    yieldTimeMs: number;
    maxOutputTokens: number;
  }) => Promise<unknown>;
};

export const RETAINED_PROCESS_PROBE_TIMEOUT = Symbol("retained-process-provider-probe-timeout");

export async function withRetainedProcessProbeTimeout<T>(
  promise: Promise<T>,
  extraMs = 0,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(RETAINED_PROCESS_PROBE_TIMEOUT),
          RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS + extraMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
