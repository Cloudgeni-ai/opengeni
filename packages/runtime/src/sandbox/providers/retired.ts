import type { RetiredSandboxBackend } from "@opengeni/contracts";
import { CAPABILITY_DESCRIPTORS } from "../capabilities";
import { REPEATABLE_PORTABLE_TAR_WORKSPACE_CAPTURE, type ProviderRegistration } from "./types";

/**
 * A box on a removed backend. Opengeni no longer has a client that can reach
 * it, so it cannot tell whether the box still runs: an older version may still
 * be renewing it during a rollout. This is deliberately not the provider
 * NotFound, so no generic loss path settles the box's open work on it. The
 * reaper alone decides when the box can no longer be running (no unsettled
 * work on it, or the longest TTL it could have left has passed) and then
 * commits the ordinary loss, after which the chat's next turn restores its
 * saved /workspace on the deployment's current backend.
 */
export class RetiredSandboxBackendError extends Error {
  override readonly name = "RetiredSandboxBackendError";
  readonly code = "SANDBOX_BACKEND_RETIRED";
  constructor(readonly backend: RetiredSandboxBackend) {
    super(`The ${backend} sandbox backend was removed; its box can no longer be reached`);
  }
}

export function isRetiredSandboxBackendError(error: unknown): error is RetiredSandboxBackendError {
  return error instanceof RetiredSandboxBackendError;
}

/**
 * The client of a removed backend: it reads stored state, but never creates a
 * box and never reaches an old one. Routes that name the backend are resolved
 * to the deployment's backend before a box is chosen, so only lease cleanup of
 * a box left by an older version ever builds this client.
 */
export class RetiredSandboxClient {
  constructor(readonly backendId: RetiredSandboxBackend) {}

  async deserializeSessionState(state: Record<string, unknown>): Promise<Record<string, unknown>> {
    return state;
  }

  async resume(): Promise<never> {
    throw new RetiredSandboxBackendError(this.backendId);
  }

  async resumeExact(): Promise<never> {
    throw new RetiredSandboxBackendError(this.backendId);
  }

  async delete(): Promise<void> {
    // Nothing Opengeni can reach is left to delete.
  }
}

export function retiredProvider(backend: RetiredSandboxBackend): ProviderRegistration {
  return {
    backend,
    exactResumeMode: "custom",
    // The identity field its boxes were stored under, so a stored lease still
    // names its old box and the loss path can record exactly which one.
    instanceIdFields: ["sandboxId"],
    // Its boxes stored /workspace as portable tars; nothing is captured now.
    workspaceCapturePolicy: () => REPEATABLE_PORTABLE_TAR_WORKSPACE_CAPTURE,
    descriptor: CAPABILITY_DESCRIPTORS[backend],
    sessionSupportsPty: false,
    validateCredentials() {},
    build() {
      return new RetiredSandboxClient(backend);
    },
  };
}
