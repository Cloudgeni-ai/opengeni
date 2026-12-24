import type { Settings } from "@opengeni/config";
import type { ModalCheckpointProviderBinding } from "@opengeni/contracts";
import { createHash } from "node:crypto";
import { resolveModalProviderBindingWithClient } from "./checkpoint-binding";
import { type ModalClientLike, createModalClient } from "./module";

type ModalTurnBindingLookup = Promise<{ key: string; binding: ModalCheckpointProviderBinding }>;

const modalTurnBindings = new Map<string, ModalTurnBindingLookup>();

const failedModalTurnBindings = new Map<string, { at: number; error: unknown }>();

/** How long a turn's failed Modal identity lookup is remembered, so an
 * unreachable Modal API costs one lookup, not one per turn. */
export const MODAL_TURN_BINDING_FAILURE_CACHE_MS = 30_000;

/** A turn's lookup, including client setup and the SDK's own retries, ends
 * by this deadline: the result is shared by every later turn in the process,
 * so a stalled call must fail fast instead of holding them all. Pass only
 * `timeoutMs` to the SDK; Modal 0.9.0 drops the deadline when `retries: 0`
 * is also given. */
export const MODAL_TURN_BINDING_TIMEOUT_MS = 3_000;

async function withModalTurnDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Modal identity lookup timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function modalTurnBindingCacheKey(settings: Settings): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        settings.modalTokenId ?? "",
        settings.modalTokenSecret ?? "",
        settings.modalEnvironment ?? "",
      ]),
    )
    .digest("hex");
}

/**
 * The Modal workspace behind the configured credential, for a turn's Rig
 * provider-image selection. Every turn of a Rig session with a ready Modal
 * image needs it before the session's settings load, so it is resolved once
 * per process and credential (a credential cannot move to another Modal
 * workspace) instead of opening a new client and calling Modal on every turn.
 * The lookup is bounded by `MODAL_TURN_BINDING_TIMEOUT_MS`. A failure or
 * timeout is remembered briefly; the turn then boots the plain image and runs
 * setup. A success is kept until the process restarts (a renamed Modal
 * workspace keeps selecting that same workspace's image until then).
 * Snapshot deletion, adoption and lease probes keep asking through
 * `resolveModalCheckpointProviderBinding`.
 */
export async function resolveModalTurnProviderBinding(
  settings: Settings,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
  now: () => number = Date.now,
  timeoutMs: number = MODAL_TURN_BINDING_TIMEOUT_MS,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  const cacheKey = modalTurnBindingCacheKey(settings);
  const cached = modalTurnBindings.get(cacheKey);
  if (cached) return await cached;
  const failed = failedModalTurnBindings.get(cacheKey);
  if (failed && now() - failed.at < MODAL_TURN_BINDING_FAILURE_CACHE_MS) throw failed.error;
  const pending = withModalTurnDeadline(
    resolveModalProviderBindingWithClient(settings, createClient, { timeoutMs }),
    timeoutMs,
  ).then(({ key, binding }) => Object.freeze({ key, binding: Object.freeze({ ...binding }) }));
  modalTurnBindings.set(cacheKey, pending);
  try {
    const resolved = await pending;
    failedModalTurnBindings.delete(cacheKey);
    return resolved;
  } catch (error) {
    if (modalTurnBindings.get(cacheKey) === pending) {
      modalTurnBindings.delete(cacheKey);
      // Once per failed lookup, not per waiting turn: Rig turns on this
      // process use the plain image and setup for the next 30 s.
      console.warn("[modal] turn provider binding unavailable; using the plain image", {
        error: error instanceof Error ? error.message : String(error),
        retryAfterMs: MODAL_TURN_BINDING_FAILURE_CACHE_MS,
      });
    }
    failedModalTurnBindings.set(cacheKey, { at: now(), error });
    throw error;
  }
}

/** Test-only: forget every turn's resolved or failed Modal identity. */
export function __resetModalTurnProviderBindingsForTest(): void {
  modalTurnBindings.clear();
  failedModalTurnBindings.clear();
}
