import type {
  OrgAgentResponse,
  UpdateOrgAgentRequest,
} from "@opengeni/contracts/organization-agents";
import { type ApiClientOptions, apiErrorMessage, CliApiError, requestJson, UUID } from "./api";

/**
 * `opengeni agents enable` / `disable`: add workspaces to, or remove them
 * from, an organization agent's Available in (`workspaceIds`).
 *
 * The API's `PATCH .../agents/:agentId` replaces the whole list, so each
 * change reads the agent, changes only the named workspaces and writes the
 * result back with the row version it read (`expectedVersion`). A concurrent
 * edit (Console, another deploy) makes the write fail with
 * `agent_version_conflict`; the change then reads again and retries, at most
 * {@link AVAILABILITY_MAX_ATTEMPTS} times, so workspaces added elsewhere are
 * never dropped. A change that is already in place writes nothing.
 */

/** Reads and writes one change tries before giving up on concurrent edits. */
export const AVAILABILITY_MAX_ATTEMPTS = 5;
/** The most workspaces the API keeps in one agent's Available in (`UpdateOrgAgentRequest`). */
export const AVAILABLE_IN_MAX = 1_000;

export type AvailabilityChange = "enable" | "disable";

export type AvailabilityResult =
  | {
      key: string;
      ok: true;
      /** `added`/`removed`: written (or, in a dry run, would be); `unchanged`: already so. */
      outcome: "added" | "removed" | "unchanged";
      /** The workspaces this change added or removed; the requested ones when unchanged. */
      workspaces: string[];
      /** The agent's Available in after the change, as this key may see it. */
      workspaceIds: string[];
    }
  | { key: string; ok: false; error: string; code?: string; status?: number };

export type AvailabilityOptions = {
  organizationId: string;
  key: string;
  change: AvailabilityChange;
  /** Lowercase workspace ids, without duplicates ({@link parseWorkspaceIds}). */
  workspaceIds: readonly string[];
  dryRun: boolean;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * The workspace ids from repeated `--workspace` values, each one id or a
 * comma- or space-separated list: lowercased, without duplicates, with an
 * error for each value that is not an id.
 */
export function parseWorkspaceIds(values: readonly string[]): { ids: string[]; errors: string[] } {
  const ids: string[] = [];
  const errors: string[] = [];
  for (const value of values) {
    for (const part of value.split(/[\s,]+/u)) {
      if (part === "") continue;
      if (!UUID.test(part)) {
        errors.push(`--workspace takes workspace ids (UUIDs); '${part.slice(0, 80)}' is not one.`);
        continue;
      }
      const id = part.toLowerCase();
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return { ids, errors };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function agentPath(organizationId: string, rest: string): string {
  return `/v1/organizations/${encodeURIComponent(organizationId)}/agents/${rest}`;
}

function failure(
  key: string,
  message: string,
  error?: CliApiError,
): Extract<AvailabilityResult, { ok: false }> {
  return {
    key,
    ok: false,
    error: message,
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.status ? { status: error.status } : {}),
  };
}

/** One failed write as a line that says what to do. */
function writeFailure(
  error: unknown,
  key: string,
  change: AvailabilityChange,
  requested: readonly string[],
): Extract<AvailabilityResult, { ok: false }> {
  if (error instanceof CliApiError) {
    if (error.code === "workspace_not_found") {
      const missing = error.missing ?? requested;
      return failure(
        key,
        `${missing.length === 1 ? "workspace" : "workspaces"} ${missing.join(", ")} ${missing.length === 1 ? "is not a team workspace" : "are not team workspaces"} of this organization. Check the id; workspaces your product manages already have every agent (workspace_not_found).`,
        error,
      );
    }
    if (error.code === "agent_not_found" || (error.status === 404 && !error.code)) {
      return failure(key, `agent '${key}' was archived or removed while changing it.`, error);
    }
    if (error.code === "agent_managed_by_code") {
      // Older APIs refused every change to a code-managed agent.
      return failure(
        key,
        `this Opengeni server doesn't let code agents change Available in; update the server, or add the workspace under Available in in Console (agent_managed_by_code).`,
        error,
      );
    }
  }
  const purpose =
    change === "enable"
      ? "to add workspaces to the agent's Available in"
      : "to remove workspaces from the agent's Available in";
  return failure(key, apiErrorMessage(error, key, purpose).message, error as CliApiError);
}

/**
 * Adds (`enable`) or removes (`disable`) workspaces in one agent's Available
 * in, changing nothing else. See the module comment for how concurrent edits
 * are kept.
 */
export async function changeAvailability(
  api: ApiClientOptions,
  options: AvailabilityOptions,
): Promise<AvailabilityResult> {
  const { key, change, organizationId } = options;
  const requested = options.workspaceIds;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    let agent: OrgAgentResponse["agent"];
    try {
      ({ agent } = await requestJson<OrgAgentResponse>(
        api,
        "GET",
        agentPath(organizationId, `by-key/${encodeURIComponent(key)}`),
      ));
    } catch (error) {
      if (error instanceof CliApiError && error.status === 404) {
        return failure(
          key,
          `agent '${key}' was not found in this organization. Deploy it first with opengeni agents deploy.`,
          error,
        );
      }
      return failure(
        key,
        apiErrorMessage(error, key, "to read where the agent is available").message,
        error as CliApiError,
      );
    }
    if (
      !Array.isArray(agent?.workspaceIds) ||
      !agent.workspaceIds.every((id) => typeof id === "string") ||
      typeof agent.id !== "string" ||
      !Number.isInteger(agent.rowVersion)
    ) {
      // The write replaces the whole list: never send one built from a list we didn't get.
      return failure(
        key,
        "the API didn't return where the agent is available, so nothing was changed. Update the server, or use Console.",
      );
    }
    const current = agent.workspaceIds.map((id) => id.toLowerCase());
    const changed =
      change === "enable"
        ? requested.filter((id) => !current.includes(id))
        : requested.filter((id) => current.includes(id));
    if (changed.length === 0) {
      return {
        key,
        ok: true,
        outcome: "unchanged",
        workspaces: [...requested],
        workspaceIds: current,
      };
    }
    const next =
      change === "enable"
        ? [...current, ...changed]
        : current.filter((id) => !changed.includes(id));
    const outcome = change === "enable" ? "added" : "removed";
    if (next.length > AVAILABLE_IN_MAX) {
      return failure(
        key,
        `an agent can be available in at most ${AVAILABLE_IN_MAX} listed workspaces; '${key}' has ${current.length}.`,
      );
    }
    if (options.dryRun) {
      return { key, ok: true, outcome, workspaces: changed, workspaceIds: next };
    }
    const body: UpdateOrgAgentRequest = { expectedVersion: agent.rowVersion, workspaceIds: next };
    try {
      const response = await requestJson<OrgAgentResponse>(
        api,
        "PATCH",
        agentPath(organizationId, encodeURIComponent(agent.id)),
        body,
      );
      const after = Array.isArray(response.agent?.workspaceIds)
        ? response.agent.workspaceIds.map((id) => id.toLowerCase())
        : next;
      return { key, ok: true, outcome, workspaces: changed, workspaceIds: after };
    } catch (error) {
      if (error instanceof CliApiError && error.code === "agent_version_conflict") {
        if (attempt < AVAILABILITY_MAX_ATTEMPTS) {
          // Someone else changed the agent since the read: read it again.
          await sleep(100 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100));
          continue;
        }
        return failure(
          key,
          `'${key}' kept changing while this ran (agent_version_conflict ${AVAILABILITY_MAX_ATTEMPTS} times); run the command again.`,
          error,
        );
      }
      return writeFailure(error, key, change, changed);
    }
  }
}

/** One output line: key, what happened, and the workspaces. */
export function availabilityLine(
  result: AvailabilityResult,
  change: AvailabilityChange,
  dryRun: boolean,
): string {
  if (!result.ok) return `${result.key}\tfailed\t${result.error}`;
  const verb =
    result.outcome === "unchanged"
      ? change === "enable"
        ? "already in"
        : "not in"
      : `${dryRun ? "would " : ""}${change === "enable" ? (dryRun ? "add to" : "added to") : dryRun ? "remove from" : "removed from"}`;
  return `${result.key}\t${verb}\t${result.workspaces.join(",")}`;
}

/** The JSON form of one result (`--json`). */
export function availabilityJson(result: AvailabilityResult): Record<string, unknown> {
  return result.ok
    ? {
        key: result.key,
        outcome: result.outcome,
        workspaces: result.workspaces,
        workspaceIds: result.workspaceIds,
      }
    : {
        key: result.key,
        error: result.error,
        code: result.code ?? null,
        status: result.status ?? null,
      };
}

type Output = { stdout(text: string): void; stderr(text: string): void };

/** `opengeni agents enable|disable <key>... --workspace <id>...`. */
export async function runAvailability(
  api: ApiClientOptions,
  options: Omit<AvailabilityOptions, "key"> & { keys: readonly string[]; json: boolean },
  out: Output,
): Promise<number> {
  const results: AvailabilityResult[] = [];
  for (const key of options.keys) {
    const result = await changeAvailability(api, { ...options, key });
    results.push(result);
    if (!options.json) out.stdout(`${availabilityLine(result, options.change, options.dryRun)}\n`);
  }
  if (options.json) {
    out.stdout(
      `${JSON.stringify({ dryRun: options.dryRun, agents: results.map(availabilityJson) }, null, 2)}\n`,
    );
  }
  const failed = results.filter((result) => !result.ok).length;
  if (failed > 0)
    out.stderr(`${failed} of ${results.length} agent${results.length === 1 ? "" : "s"} failed.\n`);
  return failed > 0 ? 1 : 0;
}
