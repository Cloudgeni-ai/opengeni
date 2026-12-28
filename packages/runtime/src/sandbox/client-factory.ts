import type { SandboxClient } from "@openai/agents/sandbox";
import {
  type Settings,
  collectSandboxEnvironment,
  deploymentSandboxBackend,
  hostSandboxBackendRefused,
  parseExposedPorts,
  usesHostManagedAzureIdentity,
} from "@opengeni/config";
import {
  BROWSER_CONTROL_PORT,
  DESKTOP_STREAM_PORT,
  type SandboxBackend,
  TERMINAL_STREAM_PORT,
} from "@opengeni/contracts";
import type { RuntimeMetricsHooks } from "../metrics";
import { withDockerNetwork } from "./docker-network";
import { SandboxBackendNotServedError, SandboxConfigError } from "./errors";
import { instrumentSandboxClientSessionOperations } from "./operation-purpose";
import { PROVIDER_REGISTRY } from "./providers";
import type { ProviderRegistration } from "./providers/types";

/**
 * Construct the raw provider SandboxClient for the configured backend. Registry-
 * driven (the old flat if/else is gone): the backend's ProviderRegistration owns
 * validateCredentials + build, with per-provider units/field-names. Returns
 * undefined for "none".
 *
 * The desktop stream port (6080) is merged into exposedPorts for every desktop-
 * capable (backend, os) when desktop is enabled AND the provider cannot expose
 * ports on demand (modal/runloop/e2b pre-declare; blaxel resolves on demand).
 * Existing modal/docker/local construction is behavior-preserved.
 */
export function createSandboxClient(
  settings: Settings,
  environment = collectSandboxEnvironment(settings),
): unknown {
  return createSandboxClientForBackend(
    settings.sandboxBackend as SandboxBackend,
    settings,
    environment,
  );
}

/**
 * Refuse a host-backed box (`local`, `docker`) unless the deployment serves it,
 * which for a host backend means it is the deployment's configured default
 * (`sandboxBackendServed`, the same rule session creation applies). The
 * deployment default is read from `settings.deploymentSandboxBackend`, which
 * survives the per-session `{...settings, sandboxBackend}` rebinds, so a
 * session's stored backend can never serve itself. A host box runs as
 * processes on this worker or API host, so whether it is allowed is a
 * deployment choice, never a consequence of what happens to be installed on
 * the host image. Remote providers keep their own credential validation.
 */
export function assertHostSandboxBackendServed(settings: Settings, backend: SandboxBackend): void {
  if (hostSandboxBackendRefused(settings, backend)) {
    throw new SandboxBackendNotServedError(backend, deploymentSandboxBackend(settings));
  }
}

/**
 * Construct the raw provider SandboxClient for an EXPLICIT backend, independent
 * of settings.sandboxBackend. This is the resume-by-id builder the per-turn
 * resume path (and the API-direct control plane) call: a lease's box was created
 * on a specific backend (the envelope's backendId / the lease's
 * resume_backend_id), and the client that reattaches to it must be built for
 * THAT backend, not the process's currently-configured default. When the backend
 * equals settings.sandboxBackend this is identical to createSandboxClient
 * (behavior-preserved). Returns undefined for "none". A host backend (`local`,
 * `docker`) that is not the default of `settings` is refused before anything is
 * built (assertHostSandboxBackendServed).
 */
export function createSandboxClientForBackend(
  backend: SandboxBackend,
  settings: Settings,
  environment = collectSandboxEnvironment(settings),
  metrics?: RuntimeMetricsHooks,
): unknown {
  const registration = PROVIDER_REGISTRY[backend];
  if (!registration) {
    throw new SandboxConfigError(backend, `Unknown sandbox backend "${backend}"`);
  }
  if (registration.backend === "none") {
    return undefined;
  }
  assertHostSandboxBackendServed(settings, registration.backend);
  registration.validateCredentials(settings); // fail-fast, typed

  const exposedPorts = parseExposedPorts(settings.dockerExposedPorts);
  // 6080 port-merge: a desktop-capable backend that pre-declares ports (not
  // on-demand) must carry the desktop port at construction so resolveExposedPort
  // (6080) succeeds later. runloop is included (it is desktop-capable but NOT
  // on-demand → must pre-declare). blaxel is on-demand → skipped here.
  const desktop = registration.descriptor.capabilities.DesktopStream;
  if (
    desktop.available &&
    settings.sandboxDesktopEnabled &&
    !registration.descriptor.portExposure.supportsOnDemandPorts &&
    !exposedPorts.includes(DESKTOP_STREAM_PORT)
  ) {
    exposedPorts.push(DESKTOP_STREAM_PORT);
  }
  // 7681 port-merge: the REAL PTY terminal (ttyd) rides the SAME tunnel as the
  // desktop, so a desktop-capable pre-declared-port backend must ALSO carry 7681
  // at construction for resolveExposedPort(7681) to succeed later on a fresh box.
  // Same condition as the 6080 merge (a desktop-capable image bakes ttyd too).
  if (
    desktop.available &&
    settings.sandboxTerminalEnabled &&
    !registration.descriptor.portExposure.supportsOnDemandPorts &&
    !exposedPorts.includes(TERMINAL_STREAM_PORT)
  ) {
    exposedPorts.push(TERMINAL_STREAM_PORT);
  }
  // The browser controller is a placement service baked into both canonical
  // images. Providers that require port declaration must receive its fixed
  // port when the box is created; on-demand providers resolve it lazily.
  if (
    !registration.descriptor.portExposure.supportsOnDemandPorts &&
    !exposedPorts.includes(BROWSER_CONTROL_PORT)
  ) {
    exposedPorts.push(BROWSER_CONTROL_PORT);
  }

  const built = registration.build({
    settings,
    environment,
    exposedPorts,
    ...(metrics ? { metrics } : {}),
  });
  if (metrics?.onSandboxSetupOperation) {
    instrumentSandboxClientSessionOperations(
      built,
      registration.backend,
      metrics.onSandboxSetupOperation,
    );
  }
  const raw = withProviderExactResumeContract(registration, built);
  // Docker network decoration stays backend-specific (only docker).
  return registration.backend === "docker"
    ? withDockerNetwork(raw as SandboxClient, settings.dockerNetwork, {
        requireMetadataBlocked: usesHostManagedAzureIdentity(settings),
      })
    : raw;
}

function withProviderExactResumeContract(
  registration: ProviderRegistration,
  raw: unknown,
): unknown {
  if (!raw || typeof raw !== "object") {
    throw new SandboxConfigError(
      registration.backend,
      `Sandbox backend "${registration.backend}" returned no client`,
    );
  }
  const client = raw as {
    resume?: (state: unknown, options?: unknown) => Promise<unknown>;
    resumeExact?: (state: unknown) => Promise<unknown>;
  };
  if (typeof client.resume !== "function") {
    throw new SandboxConfigError(
      registration.backend,
      `Sandbox backend "${registration.backend}" does not support resume()`,
    );
  }
  if (registration.exactResumeMode === "custom") {
    if (typeof client.resumeExact !== "function") {
      throw new SandboxConfigError(
        registration.backend,
        `Sandbox backend "${registration.backend}" has no non-replacing resumeExact()`,
      );
    }
    return client;
  }
  if (registration.exactResumeMode !== "ordinary") {
    throw new SandboxConfigError(
      registration.backend,
      `Sandbox backend "${registration.backend}" has an invalid exact-resume contract`,
    );
  }
  const resume = client.resume;
  Object.defineProperty(client, "resumeExact", {
    configurable: false,
    enumerable: false,
    writable: false,
    value: async (state: unknown) => await resume.call(client, state),
  });
  return client;
}
