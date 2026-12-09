// Where this worker's speaker models come from. The image's baked copy wins
// whenever it is complete. A control worker without one fetches the pinned
// artifact in the background (./fetch.ts) and retries with backoff until it
// succeeds, so a registry outage never stops or crash-loops the worker.
// Meanwhile a meeting transcript waits for the fetch (waitForSpeakerModels)
// rather than losing its speakers or word timings. Turn workers never fetch:
// they do not run recordings.

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Observability } from "@opengeni/observability";
import { parseOciDigestReference, SPEAKER_MODEL_FILES, type SpeakerModelFile } from "./artifact";
import {
  type FetchLike,
  fetchSpeakerModels,
  markSpeakerModelsInUse,
  SPEAKER_MODELS_IN_USE_MS,
  SpeakerModelsChecksumError,
} from "./fetch";

let fetchedModelsDir: string | null = null;
/** Settles true once this process's fetch put the models in place, false when it stopped first. */
let pendingFetch: Promise<boolean> | null = null;

/** A fetched, verified copy for this process, or null. */
export function fetchedSpeakerModelsDir(): string | null {
  return fetchedModelsDir;
}

/** Test seam and the provisioner's publish step. */
export function setFetchedSpeakerModelsDir(dir: string | null): void {
  fetchedModelsDir = dir;
}

/** Whether this worker is still fetching its speaker models. */
export function speakerModelsPending(): boolean {
  return pendingFetch !== null;
}

export type SpeakerModelsWait = "ready" | "timeout" | "stopped";

/**
 * Wait up to `timeoutMs` for this worker's fetch: `ready` at once when none is
 * under way (the models are baked, already fetched, or not used here), and
 * `stopped` when the worker stopped fetching first. Rejects with the signal's
 * reason when `signal` aborts.
 */
export async function waitForSpeakerModels(
  signal: AbortSignal,
  timeoutMs: number,
): Promise<SpeakerModelsWait> {
  const pending = pendingFetch;
  if (!pending) return "ready";
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      pending.then((ready): SpeakerModelsWait => (ready ? "ready" : "stopped")),
      new Promise<SpeakerModelsWait>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The models directory to use for `required` files: the configured (baked)
 * directory when it has them all, else the fetched copy when it does, else
 * the configured one (callers then find the files missing).
 */
export function speakerModelsDirFor(
  configured: string | undefined,
  required: readonly string[],
): string | undefined {
  const has = (dir: string) => required.every((name) => existsSync(join(dir, name)));
  if (configured && has(configured)) return configured;
  const fetched = fetchedModelsDir;
  if (fetched && has(fetched)) return fetched;
  return configured;
}

export type SpeakerModelsSettings = {
  recordingSpeakersBinaryPath?: string | undefined;
  recordingSpeakerModelsDir?: string | undefined;
  recordingSpeakerModelsArtifact: string;
  recordingSpeakerModelsCacheDir?: string | undefined;
};

export type SpeakerModelsPlan =
  | {
      fetch: false;
      reason: "turn_role" | "baked" | "disabled" | "no_binary" | "invalid_reference";
      error?: string;
    }
  | { fetch: true; reference: string; cacheRoot: string; privateRoot: boolean };

/** Whether this worker fetches, decided once at startup. */
export function speakerModelsPlan(
  role: "control" | "turn",
  settings: SpeakerModelsSettings,
): SpeakerModelsPlan {
  if (role !== "control") return { fetch: false, reason: "turn_role" };
  const baked = settings.recordingSpeakerModelsDir;
  if (baked && SPEAKER_MODEL_FILES.every((file) => existsSync(join(baked, file.name)))) {
    return { fetch: false, reason: "baked" };
  }
  const reference = settings.recordingSpeakerModelsArtifact.trim();
  if (!reference || reference === "none") return { fetch: false, reason: "disabled" };
  try {
    parseOciDigestReference(reference);
  } catch (error) {
    return { fetch: false, reason: "invalid_reference", error: (error as Error).message };
  }
  // The executable ships in the image; without it the models are useless.
  const binary = settings.recordingSpeakersBinaryPath;
  if (!binary || !existsSync(binary)) return { fetch: false, reason: "no_binary" };
  const configured = settings.recordingSpeakerModelsCacheDir;
  return {
    fetch: true,
    reference,
    cacheRoot: configured ?? join(tmpdir(), "opengeni-speaker-models"),
    // The shared temp directory is writable by every local user.
    privateRoot: configured === undefined,
  };
}

export const SPEAKER_MODELS_FETCHES_METRIC = {
  name: "opengeni_recording_speaker_models_fetches_total",
  help: "Speaker models artifact fetch attempts by outcome.",
} as const;
export const SPEAKER_MODELS_AVAILABLE_METRIC = {
  name: "opengeni_recording_speaker_models_available",
  help: "1 for where this worker's speaker models come from: baked, fetched or none.",
} as const;
const SOURCES = ["baked", "fetched", "none"] as const;
const OUTCOMES = ["success", "failure", "checksum_mismatch"] as const;

export type SpeakerModelsProvisionerOptions = {
  role: "control" | "turn";
  settings: SpeakerModelsSettings;
  observability: Pick<Observability, "info" | "warn" | "incrementCounter" | "setGauge">;
  fetch?: FetchLike;
  /** The pinned files; tests pass small ones. */
  files?: readonly SpeakerModelFile[];
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** The cap once the registry keeps serving bytes that do not match the pins. */
  mismatchBackoffMs?: number;
  /** How often the copy in use is marked so no other worker prunes it. */
  inUseIntervalMs?: number;
};

const CLOSE_GRACE_MS = 2_000;
/** Consecutive downloads with wrong bytes before retries slow to `mismatchBackoffMs`. */
const MISMATCHES_BEFORE_SLOWDOWN = 3;

export type SpeakerModelsProvisioner = {
  /** Settles when the models are in place or the provisioner was closed; never rejects. */
  done: Promise<void>;
  /** Stop, and wait briefly for an interrupted download to clean up. */
  close: () => Promise<void>;
};

/** Exponential backoff with jitter: a random delay in the upper half of the doubled step. */
export function speakerModelsBackoffMs(
  attempt: number,
  random: () => number,
  initialMs: number,
  maxMs: number,
): number {
  const step = Math.min(maxMs, initialMs * 2 ** Math.min(attempt, 30));
  return Math.round(step / 2 + random() * (step / 2));
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

/**
 * Start fetching when this worker should; null when it should not (and the
 * availability gauge says why the models are or are not there).
 */
export function startSpeakerModelsProvisioner(
  options: SpeakerModelsProvisionerOptions,
): SpeakerModelsProvisioner | null {
  const { observability } = options;
  const plan = speakerModelsPlan(options.role, options.settings);
  const setSource = (source: (typeof SOURCES)[number]) => {
    for (const candidate of SOURCES) {
      observability.setGauge({
        ...SPEAKER_MODELS_AVAILABLE_METRIC,
        labels: { source: candidate },
        value: candidate === source ? 1 : 0,
      });
    }
  };
  if (!plan.fetch) {
    if (plan.reason !== "turn_role") setSource(plan.reason === "baked" ? "baked" : "none");
    if (plan.reason === "invalid_reference") {
      observability.warn(
        "recording speaker models are not fetched: OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT is not a digest reference",
        { error: plan.error ?? "" },
      );
    }
    return null;
  }
  for (const outcome of OUTCOMES) {
    observability.incrementCounter({
      ...SPEAKER_MODELS_FETCHES_METRIC,
      labels: { outcome },
      amount: 0,
    });
  }
  setSource("none");
  const controller = new AbortController();
  let settle!: (ready: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    settle = (ready) => {
      if (pendingFetch === pending) pendingFetch = null;
      resolve(ready);
    };
  });
  pendingFetch = pending;
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;
  const initialMs = options.initialBackoffMs ?? 5_000;
  const maxMs = options.maxBackoffMs ?? 10 * 60 * 1_000;
  const mismatchMaxMs = options.mismatchBackoffMs ?? 6 * 60 * 60 * 1_000;
  let mismatches = 0;
  let inUse: ReturnType<typeof setInterval> | undefined;

  const run = async () => {
    observability.info("fetching recording speaker models", { reference: plan.reference });
    for (let attempt = 0; !controller.signal.aborted; attempt += 1) {
      const startedAt = Date.now();
      try {
        const dir = await fetchSpeakerModels({
          reference: plan.reference,
          cacheRoot: plan.cacheRoot,
          privateRoot: plan.privateRoot,
          signal: controller.signal,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.files ? { files: options.files } : {}),
        });
        setFetchedSpeakerModelsDir(dir);
        settle(true);
        // A cache shared with newer workers keeps a copy marked within a day.
        inUse = setInterval(
          () => void markSpeakerModelsInUse(dir),
          options.inUseIntervalMs ?? SPEAKER_MODELS_IN_USE_MS,
        );
        inUse.unref?.();
        observability.incrementCounter({
          ...SPEAKER_MODELS_FETCHES_METRIC,
          labels: { outcome: "success" },
        });
        setSource("fetched");
        observability.info("recording speaker models ready", {
          reference: plan.reference,
          attempts: attempt + 1,
          durationMs: Date.now() - startedAt,
        });
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        const outcome =
          error instanceof SpeakerModelsChecksumError ? "checksum_mismatch" : "failure";
        observability.incrementCounter({ ...SPEAKER_MODELS_FETCHES_METRIC, labels: { outcome } });
        // Only wrong downloaded bytes cost a full download each time.
        mismatches =
          error instanceof SpeakerModelsChecksumError && error.stage === "file"
            ? mismatches + 1
            : 0;
        // Wrong bytes again and again will not fix themselves soon: stop
        // re-downloading hundreds of megabytes every few minutes.
        const delayMs =
          mismatches >= MISMATCHES_BEFORE_SLOWDOWN
            ? speakerModelsBackoffMs(0, random, mismatchMaxMs, mismatchMaxMs)
            : speakerModelsBackoffMs(attempt, random, initialMs, maxMs);
        observability.warn(
          "recording speaker models fetch failed; meeting transcripts wait for it to succeed",
          {
            reference: plan.reference,
            outcome,
            attempt: attempt + 1,
            retryInMs: delayMs,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        await sleep(delayMs, controller.signal);
      }
    }
  };
  // Never rejects: every failure is logged, counted and retried above.
  const done = run()
    .catch((error) => {
      observability.warn("recording speaker models provisioner stopped", {
        error: error instanceof Error ? error.message : String(error),
      });
    })
    // Settled already when the models arrived; otherwise nothing waits on a fetch that ended.
    .finally(() => settle(false));
  const close = async () => {
    controller.abort();
    clearInterval(inUse);
    settle(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_GRACE_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  };
  return { done, close };
}
