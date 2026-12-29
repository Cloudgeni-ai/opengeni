// Typed sandbox-construction errors for the provider registry (module 03 §5.1).
//
// SandboxConfigError is thrown by validateCredentials() and the factory on any
// missing/contradictory provider config — a fail-fast typed error so an
// unknown/misconfigured backend surfaces clearly instead of failing deep inside
// the SDK at create() time.

import type { SandboxBackend } from "@opengeni/contracts";
import { UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE } from "@opengeni/config";

export class SandboxConfigError extends Error {
  readonly backend: SandboxBackend | string;

  constructor(backend: SandboxBackend | string, message: string) {
    super(`[sandbox:${backend}] ${message}`);
    this.name = "SandboxConfigError";
    this.backend = backend;
  }
}

/** A provider create was asked for without the lease admission that licenses
 * it (SandboxCreateAdmission). A programming error, never retried. */
export class SandboxCreateNotAdmittedError extends SandboxConfigError {
  constructor(backend: SandboxBackend | string) {
    super(
      backend,
      `Creating a "${backend}" sandbox requires the lease admission of the holder that won it`,
    );
    this.name = "SandboxCreateNotAdmittedError";
  }
}
export const SANDBOX_BACKEND_NOT_SERVED_CODE = "sandbox_backend_not_served";

/**
 * A box was about to be built on a host backend (`local`, `docker`) that this
 * deployment does not serve: it is not the configured default. Building it
 * would run the box as processes on the worker or API host, so nothing is
 * constructed. A configuration failure: the same answer on every retry, so the
 * turn fails terminally with this user-facing message.
 */
export class SandboxBackendNotServedError extends SandboxConfigError {
  readonly code = SANDBOX_BACKEND_NOT_SERVED_CODE;
  readonly deploymentBackend: SandboxBackend | string;

  constructor(backend: SandboxBackend | string, deploymentBackend: SandboxBackend | string) {
    super(backend, "");
    this.name = "SandboxBackendNotServedError";
    this.deploymentBackend = deploymentBackend;
    // Plain words for the person; the backend IDs stay on the error fields.
    this.message = UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE;
  }
}

/** A resume-only caller was handed a warm lease without a provider identity it
 * can resume. The lease-aware caller must retire that exact epoch and re-enter
 * admission; silently creating here would bypass the single-spawner guard. */
export class SandboxResumeStateUnavailableError extends Error {
  readonly backend: SandboxBackend | string;

  constructor(backend: SandboxBackend | string) {
    super(`Sandbox lease for backend "${backend}" has no resumable provider identity`);
    this.name = "SandboxResumeStateUnavailableError";
    this.backend = backend;
  }
}

/** The Opengeni-owned envelope identity and the SDK's resumed live handle name
 * different physical providers. Neither address may be guessed away: callers
 * must fail closed before issuing a command or publishing readiness. */
export class SandboxResumeIdentityMismatchError extends Error {
  readonly name = "SandboxResumeIdentityMismatchError";

  constructor(
    public readonly backend: SandboxBackend | string,
    public readonly expectedInstanceId: string,
    public readonly actualInstanceId: string,
    options?: ErrorOptions,
  ) {
    super(
      `Sandbox resume identity mismatch for backend "${backend}": expected ${expectedInstanceId}, resumed ${actualInstanceId}`,
      options,
    );
  }
}

/** Exact resume returned a handle whose physical provider identity cannot be
 * observed. Trusting the requested id here would turn an SDK-created
 * replacement into the original provider by assertion. */
export class SandboxResumeIdentityUnavailableError extends Error {
  readonly name = "SandboxResumeIdentityUnavailableError";

  constructor(
    public readonly backend: SandboxBackend | string,
    public readonly expectedInstanceId: string,
  ) {
    super(
      `Sandbox backend "${backend}" returned an unidentifiable handle while exactly resuming ${expectedInstanceId}`,
    );
  }
}

/** An exact resume request proved that the SDK created/resolved a different
 * provider instance. The replacement has already been torn down before this
 * error is emitted, so the originally-addressed instance can be treated as
 * unavailable without ever publishing or snapshotting the replacement. */
export class SandboxExactResumeReplacedError extends Error {
  readonly name = "SandboxExactResumeReplacedError";
  readonly code = "SANDBOX_NOT_FOUND";

  constructor(
    public readonly backend: SandboxBackend | string,
    public readonly expectedInstanceId: string,
    public readonly replacementInstanceId: string,
  ) {
    super(
      `Sandbox backend "${backend}" could not exactly resume ${expectedInstanceId}; ` +
        `the SDK returned replacement ${replacementInstanceId}, which was discarded`,
    );
  }
}

/** A provider-specific exact-resume preflight proved the addressed execution
 * wrapper absent before an SDK could silently create a replacement. */
export class SandboxExactResumeInstanceUnavailableError extends Error {
  readonly name = "SandboxExactResumeInstanceUnavailableError";
  readonly code = "SANDBOX_NOT_FOUND";

  constructor(
    public readonly backend: SandboxBackend | string,
    public readonly expectedInstanceId: string,
  ) {
    super(`Sandbox backend "${backend}" instance ${expectedInstanceId} is not running`);
  }
}

/** The elected same-workspace recovery could not re-establish its execution
 * wrapper. Callers must retire the continuity receipt before retrying an
 * archive restore (or declaring the workspace unrecoverable). */
export class SandboxProviderContinuityUnavailableError extends Error {
  readonly name = "SandboxProviderContinuityUnavailableError";

  constructor(
    public readonly backend: SandboxBackend | string,
    public readonly sourceInstanceId: string,
    public readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(
      `Sandbox backend "${backend}" could not recover workspace continuity from ${sourceInstanceId}`,
      options,
    );
  }
}

/** The elected continuity owner proved the lost workspace itself is gone: the
 * provider that held it (for Docker: the same daemon that ran the exact
 * container) reports the box missing and the durable workspace it owned no
 * longer exists. Only this, never a NotFound alone, lets the lease record that
 * the workspace is dead rather than temporarily unreachable. */
export class SandboxProviderWorkspaceAbsentError extends SandboxProviderContinuityUnavailableError {
  readonly workspaceAbsent = true;

  constructor(backend: SandboxBackend | string, sourceInstanceId: string) {
    super(backend, sourceInstanceId, false);
  }
}

// Thrown by a provider's build() when its SDK client class is genuinely not
// available in the installed @openai/agents-extensions. Per the P0.3 ruling we
// NEVER fake a build body; if a provider cannot be constructed we register the
// descriptor and make build() throw this. (As of @openai/agents-extensions
// 0.14.3 every provider ships a concrete client, so this is currently unused —
// it is the documented contract for a future drop that loses a provider.)
export class SandboxProviderUnavailableError extends Error {
  readonly backend: SandboxBackend | string;

  constructor(backend: SandboxBackend | string) {
    super(`provider ${backend} not available in installed @openai/agents-extensions`);
    this.name = "SandboxProviderUnavailableError";
    this.backend = backend;
  }
}

/** A numeric Modal SDK session id names an adapter-local handle, not a durable
 * process. Only missing_handle is a reopenable PTY conflict; other observation
 * failures retain their unknown outcome and must not request input replay. */
export class ModalProcessObservationUnavailableError extends Error {
  readonly name = "ModalProcessObservationUnavailableError";
  readonly reason: "missing_handle" | "unsupported_handle_map" | "terminal_recovery_failed";
  constructor(
    providerSessionId: number,
    options?: ErrorOptions & {
      reason?: "missing_handle" | "unsupported_handle_map" | "terminal_recovery_failed";
    },
  ) {
    super(
      `Modal command ${providerSessionId} observation unavailable; its SDK handle is missing or terminal output could not be recovered. Do not replay the command or treat it as exited.`,
      options,
    );
    this.reason = options?.reason ?? "terminal_recovery_failed";
  }
}

/** Observation failure is not operation failure or permission to start again.
 * The message reaches agents as a tool error. Its `sessionId` is an internal
 * provider locator, never a session background command, so the text must not
 * suggest a running command the agent could read. */
export class SynchronousCommandOutcomeUnknownError extends Error {
  readonly code = "synchronous_command_outcome_unknown";
  constructor(
    readonly sessionId: number | null,
    readonly output: { stdout: string; stderr: string },
    cause?: unknown,
  ) {
    super(
      "The outcome of an internal filesystem step is unknown, and it was not repeated. It is not a background command and has no handle to read; check the affected files before relying on this result.",
      { cause },
    );
    this.name = "SynchronousCommandOutcomeUnknownError";
  }
}
