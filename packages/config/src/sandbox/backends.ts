import { SandboxBackend, isRetiredSandboxBackend } from "@opengeni/contracts";
import type { z } from "zod";
import type { Settings } from "../settings/schema";

// --- backend-gated required-credential table (the single source of truth) ---
// Each sandbox backend declares ONLY its own required credentials: a deployment
// configured for `sandboxBackend=modal` must carry the Modal token, but a
// daytona/e2b/local/none deployment must NOT be forced to set Modal creds (and
// vice versa). validateSettings() iterates this table for the *active* backend
// only — so the cred a backend doesn't use is never a boot blocker — and the
// deployment package mirrors the same table to drive its env-render + the
// required-env manifest (one table, two consumers).
//
// `field` is the parsed Settings key (boot validation reads the typed value);
// `env` is the OPENGENI_* variable name (deployment renders/requires it). The
// modal token is a both-or-neither pair handled by an extra refine in
// validateSettings — this table holds the hard "must be present when active"
// requirements.
export type SandboxRequiredEnv = {
  field: keyof Settings;
  env: string;
};

export const SANDBOX_REQUIRED_ENV: Record<
  z.infer<typeof SandboxBackend>,
  readonly SandboxRequiredEnv[]
> = {
  // docker/local/none need no credentials (local dev container / in-process / off).
  docker: [],
  local: [],
  none: [],
  modal: [
    { field: "modalAppName", env: "OPENGENI_MODAL_APP_NAME" },
    { field: "modalTokenId", env: "OPENGENI_MODAL_TOKEN_ID" },
    { field: "modalTokenSecret", env: "OPENGENI_MODAL_TOKEN_SECRET" },
  ],
  daytona: [{ field: "daytonaApiKey", env: "OPENGENI_DAYTONA_API_KEY" }],
  runloop: [{ field: "runloopApiKey", env: "OPENGENI_RUNLOOP_API_KEY" }],
  e2b: [{ field: "e2bApiKey", env: "OPENGENI_E2B_API_KEY" }],
  blaxel: [{ field: "blaxelApiKey", env: "OPENGENI_BLAXEL_API_KEY" }],
  cloudflare: [{ field: "cloudflareWorkerUrl", env: "OPENGENI_CLOUDFLARE_WORKER_URL" }],
  vercel: [
    { field: "vercelToken", env: "OPENGENI_VERCEL_TOKEN" },
    { field: "vercelProjectId", env: "OPENGENI_VERCEL_PROJECT_ID" },
  ],
  // Retired: no deployment runs it, so nothing is required and it is never served.
  opensandbox: [],
  // compute also needs the gateway and relay; computeSettingsIssues checks them.
  compute: [
    { field: "computeApiUrl", env: "OPENGENI_COMPUTE_API_URL" },
    { field: "computeApiKey", env: "OPENGENI_COMPUTE_API_KEY" },
  ],
  // selfhosted needs NO per-box credentials: it is the user's own machine reached
  // over the agent's own enrollment. The enrollment-signing + relay-token secrets
  // are deployment-level (a single runtime secret, not per-active-backend creds),
  // wired in the connectivity/enrollment milestones (M4/M5), not here.
  selfhosted: [],
};

/** The required OPENGENI_* env var names for a backend (for the deployment manifest). */
export function requiredSandboxEnvForBackend(backend: z.infer<typeof SandboxBackend>): string[] {
  return (SANDBOX_REQUIRED_ENV[backend] ?? []).map((entry) => entry.env);
}

// Backends whose boxes run directly on the worker or API host (in-process
// processes, or the host's Docker daemon). They carry no credentials, so the
// credential table cannot tell whether an operator chose them: only the
// configured default backend may select one.
const HOST_SANDBOX_BACKENDS: ReadonlySet<z.infer<typeof SandboxBackend>> = new Set([
  "local",
  "docker",
]);

/**
 * Whether boxes on `backend` run directly on the worker or API host (as host
 * processes, or in the host's Docker daemon) rather than on a remote provider.
 * Such a backend is served only as the deployment default.
 */
export function isHostSandboxBackend(backend: z.infer<typeof SandboxBackend>): boolean {
  return HOST_SANDBOX_BACKENDS.has(backend);
}

/**
 * The deployment's configured default backend, even when `settings` has been
 * rebound to a session's stored backend for one session's work.
 */
export function deploymentSandboxBackend(
  settings: Pick<Settings, "sandboxBackend" | "deploymentSandboxBackend">,
): z.infer<typeof SandboxBackend> {
  return settings.deploymentSandboxBackend ?? settings.sandboxBackend;
}

/**
 * The startup error for a deployment that still selects a removed backend. The
 * Helm chart refuses the same configuration before an upgrade changes
 * anything; this covers installs that set the environment directly.
 */
export const RETIRED_OPENSANDBOX_BACKEND_MESSAGE =
  "OPENGENI_SANDBOX_BACKEND=opensandbox: OpenSandbox was removed in this version of Opengeni. " +
  "Set OPENGENI_SANDBOX_BACKEND=compute (Opengeni compute; its hosts need /dev/kvm), or " +
  "OPENGENI_SANDBOX_BACKEND=selfhosted to use Connected Machines. See the release notes for " +
  "the switch and for removing the leftover OpenSandbox components.";

/** Throw the actionable startup error when `backend` names a removed backend. */
export function assertSandboxBackendNotRetired(backend: unknown): void {
  const value = typeof backend === "string" ? backend.trim().toLowerCase() : backend;
  if (isRetiredSandboxBackend(value)) throw new Error(RETIRED_OPENSANDBOX_BACKEND_MESSAGE);
}

/**
 * The upgrade check the Helm chart's pre-upgrade migration Job runs before it
 * changes the database: the sandbox backend each enabled workload will get, as
 * the chart passes it (`OPENGENI_UPGRADE_CHECK_*`, see
 * deploy/helm/opengeni/templates/_retired-sandbox-backend.tpl). A workload's
 * own `extraEnv` value wins over the runtime Secret, which wins over the
 * ConfigMap, as in its pods. Throws the startup error, naming the workload,
 * when any of them still selects a removed backend, and refuses a value that
 * uses Kubernetes `$(NAME)` expansion, which only the workload's own pod can
 * resolve. Without the chart's variables (other installers) it checks nothing.
 * The chart's standalone check Job applies the same rule with the image's own
 * Bun (deploy/helm/opengeni/files/retired-sandbox-backend-check.js).
 */
export function assertUpgradeWorkloadsSandboxBackendNotRetired(
  env: Record<string, string | undefined>,
): void {
  const workloads = (env.OPENGENI_UPGRADE_CHECK_WORKLOADS ?? "")
    .split(",")
    .map((workload) => workload.trim())
    .filter(Boolean);
  const base =
    env.OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET ??
    env.OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG;
  for (const workload of workloads) {
    // The catalog import Job has no override of its own, and the migration Job
    // only its separate migration Secret; otherwise they get `base`.
    const value = env[`OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_${workload.toUpperCase()}`] ?? base;
    const label =
      workload === "catalog-import"
        ? "catalog import Job"
        : workload === "migrations"
          ? "migration Job"
          : workload;
    if (value?.includes("$(")) {
      throw new Error(
        `The ${label} sets OPENGENI_SANDBOX_BACKEND through Kubernetes variable expansion, ` +
          "which this check cannot resolve. Set it to a literal value, or read it with valueFrom " +
          "from a ConfigMap or Secret key, then upgrade again.",
      );
    }
    try {
      assertSandboxBackendNotRetired(value);
    } catch (error) {
      throw new Error(`The ${label} would start with ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
}

/**
 * The backend a stored route runs on now. A session, turn or schedule stored
 * before its backend was removed names that backend; it continues on the
 * deployment's backend. Every other stored backend is kept as it is.
 */
export function currentSandboxBackendFor(
  settings: Pick<Settings, "sandboxBackend" | "deploymentSandboxBackend">,
  stored: z.infer<typeof SandboxBackend>,
): z.infer<typeof SandboxBackend> {
  return isRetiredSandboxBackend(stored) ? deploymentSandboxBackend(settings) : stored;
}

/**
 * A stored session or turn with its backend replaced by the one it runs on now
 * (`currentSandboxBackendFor`). Returns the same object when nothing changes.
 */
export function withCurrentSandboxBackend<
  T extends { sandboxBackend: z.infer<typeof SandboxBackend> },
>(settings: Pick<Settings, "sandboxBackend" | "deploymentSandboxBackend">, stored: T): T {
  const current = currentSandboxBackendFor(settings, stored.sandboxBackend);
  return current === stored.sandboxBackend ? stored : { ...stored, sandboxBackend: current };
}

/**
 * Whether a box on `backend` must not be built here: it is a host backend
 * (`local`, `docker`) that this deployment does not serve, judged by
 * `sandboxBackendServed` against the deployment's own default rather than a
 * session's rebound `sandboxBackend`. Remote providers are never refused here;
 * they keep their own credential validation.
 */
export function hostSandboxBackendRefused(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): boolean {
  if (!HOST_SANDBOX_BACKENDS.has(backend)) return false;
  const deploymentBackend = deploymentSandboxBackend(settings);
  return !sandboxBackendServed({ ...settings, sandboxBackend: deploymentBackend }, backend);
}

/** The user-facing reason a session on a refused host backend gets no box. */
export const UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE =
  "This chat is set up to run its sandbox directly on the server, which this deployment " +
  "does not allow, so no sandbox was started and nothing ran. Start a new chat to use " +
  "this deployment's sandbox.";

/**
 * Whether this deployment serves NEW sessions on `backend`. The single source
 * of truth for every session-creation path (REST/SDK, `session_create`,
 * scheduled and event-triggered runs):
 *
 * - the configured default (`OPENGENI_SANDBOX_BACKEND`) is always served;
 * - `none` (a boxless session) is always served, it executes nothing;
 * - `selfhosted` is served when Connected Machines are enabled;
 * - a provider backend is served when the operator configured its credentials
 *   (every `SANDBOX_REQUIRED_ENV` entry is set), the same table that boot
 *   validation requires for the default backend;
 * - a host backend (`local`, `docker`) is served only as the default.
 *
 * Existing sessions and shared-box children keep their stored backend; this
 * gate only decides what a create request may newly select.
 */
export function sandboxBackendServed(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): boolean {
  if (isRetiredSandboxBackend(backend)) return false;
  if (backend === settings.sandboxBackend || backend === "none") return true;
  if (backend === "selfhosted") return settings.sandboxSelfhostedEnabled === true;
  if (HOST_SANDBOX_BACKENDS.has(backend)) return false;
  const required = SANDBOX_REQUIRED_ENV[backend];
  if (!required || required.length === 0) return false;
  return required.every((entry) => {
    const value = settings[entry.field];
    return typeof value === "string"
      ? value.trim().length > 0
      : value !== undefined && value !== null;
  });
}

/** Every backend this deployment serves for new sessions, in enum order. */
export function servedSandboxBackends(settings: Settings): z.infer<typeof SandboxBackend>[] {
  return SandboxBackend.options.filter((backend) => sandboxBackendServed(settings, backend));
}

/** The actionable create-time error for a backend this deployment does not serve. */
export function unservedSandboxBackendMessage(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): string {
  if (isRetiredSandboxBackend(backend)) {
    return (
      `sandboxBackend "${backend}" was removed from Opengeni. ` +
      `Omit sandboxBackend to use the deployment default ("${deploymentSandboxBackend(settings)}").`
    );
  }
  return (
    `sandboxBackend "${backend}" is not available in this deployment. ` +
    `Available: ${servedSandboxBackends(settings).join(", ")}. ` +
    `Omit sandboxBackend to use the deployment default ("${settings.sandboxBackend}").`
  );
}
