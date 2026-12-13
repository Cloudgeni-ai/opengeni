import type {
  RunCredentialFile,
  RunCredentialsRequest,
  RunCredentialsResolution,
} from "@opengeni/contracts";
import {
  nextRunCredentialRenewalDelay,
  RUN_CREDENTIAL_MAX_RETRY_MS,
  RUN_CREDENTIAL_MIN_REFRESH_MS,
} from "./run-credential-renewal";

/**
 * The shared run-credential lifecycle of a workspace cloud identity. Each
 * cloud is an adapter that reads its settings and issues short-lived
 * material; this resolver bounds every read and issue, keeps material of the
 * same settings while a renewal fails, withdraws it shortly before it
 * expires, calls the cloud only when the material is due, and turns failures
 * into plain notices.
 */

/**
 * `renewAt` (with material or a failure notice): when to call this resolver
 * again. It is the renewal schedule, separate from the material's real expiry.
 */
export type CloudIdentityResolution = RunCredentialsResolution & {
  renewAt?: string;
  /** With ok: the binding of the material served (CloudIdentityMaterial.binding). */
  binding?: string;
};

export type CloudIdentityResolver = (
  input: RunCredentialsRequest,
  /** `scheduled`: a timer renewal, which calls the cloud only when the material needs it. */
  options?: { scheduled?: boolean },
) => Promise<CloudIdentityResolution>;

export type CloudIdentityMaterial = {
  environment: Record<string, string>;
  files?: RunCredentialFile[];
  fileEnvironment?: Record<string, string>;
  expiresAt: Date;
  /** Where the files sit (an identity and its principal), carried to the result. */
  binding?: string;
};

export type CloudIdentityAdapter<Row extends { enabled: boolean }> = {
  /** Notices name this domain, e.g. `aws.amazon.com`. */
  providerDomain: string;
  read(options: { timeoutMs: number }): Promise<Row | null>;
  /** Material of other settings is never served. */
  fingerprint(row: Row): string;
  /** The resource a notice names (role ARN, client ID, provider). */
  resource(row: Row): string;
  /** The notice when the settings could not be read. */
  readFailureMessage(errorName: string): string;
  issue(
    row: Row,
    context: { input: RunCredentialsRequest; at: number },
  ): Promise<CloudIdentityMaterial>;
  failureMessage(row: Row, error: unknown): string;
};

export type CloudIdentityResolverOptions = {
  now?: () => number;
  /** The bound on one issue attempt and on one settings read. */
  attemptTimeoutMs?: number;
  readTimeoutMs?: number;
  /**
   * When the first read fails: `notice` (the default) serves a resolver that
   * reports it and reads again; `absent` treats the identity as not set up.
   */
  unreadableAtStart?: "notice" | "absent";
};

// Without usable material the next attempt comes no sooner than this, so a
// turn's setup never retries the cloud straight away.
const NO_MATERIAL_MIN_RETRY_MS = 30_000;
// One issue attempt never takes longer than this.
const ATTEMPT_TIMEOUT_MS = 20_000;
// Nor does one read of the settings.
const READ_TIMEOUT_MS = 10_000;
// Kept material is withdrawn this long before it expires. The renewal
// timer's 5-second floor, one bounded read and one bounded attempt fit within
// it, so commands never see expired credentials.
export const CLOUD_IDENTITY_KEEP_MARGIN_MS = 60_000;
// Run-credential notices carry at most 2,048 bytes per field.
const MAX_NOTICE_BYTES = 2_000;

export function boundedNotice(text: string): string {
  let value = text;
  while (Buffer.byteLength(value) > MAX_NOTICE_BYTES) value = value.slice(0, -16);
  return value;
}

/** A cloud call that did not finish within its bound. */
export class CloudIdentityTimeoutError extends Error {
  constructor() {
    super("the cloud identity exchange did not finish in time");
    this.name = "TimeoutError";
  }
}

export async function withinDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CloudIdentityTimeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Echo = { accountId: string; workspaceId: string; sessionId: string };

/**
 * A run-credential resolver for one cloud identity. Null when the workspace
 * has no enabled settings for it at the start of the turn.
 */
export async function createCloudIdentityResolver<Row extends { enabled: boolean }>(
  adapter: CloudIdentityAdapter<Row>,
  options: CloudIdentityResolverOptions = {},
): Promise<CloudIdentityResolver | null> {
  const readTimeoutMs = options.readTimeoutMs ?? options.attemptTimeoutMs ?? READ_TIMEOUT_MS;
  // One read at a time. A caller that stops waiting leaves its read running
  // (PostgreSQL ends it at the same bound), so the next caller waits on that
  // read instead of taking another connection.
  let reading: Promise<Row | null> | null = null;
  const readRow = (): Promise<Row | null> => {
    if (!reading) {
      const read = adapter.read({ timeoutMs: readTimeoutMs });
      const clear = () => {
        if (reading === read) reading = null;
      };
      reading = read;
      read.then(clear, clear);
    }
    return withinDeadline(reading, readTimeoutMs);
  };
  // The last read. An unreadable row never fails the turn: the resolver
  // reads it again and reports what went wrong.
  let known: Row | null = null;
  try {
    known = await readRow();
    if (!known?.enabled) return null;
  } catch {
    if (options.unreadableAtStart === "absent") return null;
    known = null;
  }
  const now = options.now ?? Date.now;
  // The last material the cloud issued and the settings it belongs to. A
  // failed renewal of the same settings keeps it until shortly before it
  // expires; other settings never get it.
  let issued: { settings: string; material: CloudIdentityMaterial } | null = null;
  // The last outcome and when to call the cloud next. Until then a renewal
  // only re-reads the settings, so a change, disable or removal applies at
  // once without calling the cloud more often than the material needs.
  let settled: { settings: string; dueAt: number; result: CloudIdentityResolution } | null = null;
  let retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
  const backoff = (minimumMs = 0): number => {
    const delayMs = Math.max(retryMs, minimumMs);
    retryMs = Math.min(retryMs * 2, RUN_CREDENTIAL_MAX_RETRY_MS);
    return delayMs;
  };
  const usable = (at: number) =>
    issued !== null && issued.material.expiresAt.getTime() - at > CLOUD_IDENTITY_KEEP_MARGIN_MS;
  const ok = (echo: Echo, material: CloudIdentityMaterial, renewAt: number) =>
    ({
      status: "ok",
      ...echo,
      environment: material.environment,
      ...(material.files?.length ? { files: material.files } : {}),
      ...(material.fileEnvironment && Object.keys(material.fileEnvironment).length
        ? { fileEnvironment: material.fileEnvironment }
        : {}),
      expiresAt: material.expiresAt.toISOString(),
      renewAt: new Date(renewAt).toISOString(),
      ...(material.binding ? { binding: material.binding } : {}),
    }) satisfies CloudIdentityResolution;
  const kept = (echo: Echo, at: number): CloudIdentityResolution =>
    ok(
      echo,
      issued!.material,
      Math.min(
        at + backoff(),
        issued!.material.expiresAt.getTime() - CLOUD_IDENTITY_KEEP_MARGIN_MS,
      ),
    );
  const noMaterial = (
    echo: Echo,
    at: number,
    message: string,
    resource: string | undefined,
  ): CloudIdentityResolution => {
    issued = null;
    return {
      status: "auth_needed",
      ...echo,
      renewAt: new Date(at + backoff(NO_MATERIAL_MIN_RETRY_MS)).toISOString(),
      authNeeded: [
        {
          reason: "refresh_failed",
          providerDomain: adapter.providerDomain,
          ...(resource ? { resource: boundedNotice(resource) } : {}),
          message: boundedNotice(message),
        },
      ],
    };
  };
  return async (input, resolveOptions) => {
    const echo: Echo = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    };
    let row: Row | null;
    try {
      row = await readRow();
    } catch (error) {
      // Material of the last read stays while usable; the read is retried.
      const at = now();
      if (input.purpose === "renewal" && usable(at)) return kept(echo, at);
      return noMaterial(
        echo,
        at,
        adapter.readFailureMessage(error instanceof Error ? error.name : "unknown error"),
        known ? adapter.resource(known) : undefined,
      );
    }
    known = row;
    if (!row?.enabled) {
      issued = null;
      settled = null;
      retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
      return { status: "not_applicable", ...echo };
    }
    const fingerprint = adapter.fingerprint(row);
    if (issued && issued.settings !== fingerprint) issued = null;
    const at = now();
    if (
      resolveOptions?.scheduled === true &&
      input.purpose === "renewal" &&
      settled?.settings === fingerprint &&
      settled.dueAt - at > RUN_CREDENTIAL_MIN_REFRESH_MS &&
      (settled.result.status !== "ok" || usable(at))
    ) {
      return { ...settled.result, ...echo };
    }
    const remember = (result: CloudIdentityResolution): CloudIdentityResolution => {
      settled = { settings: fingerprint, dueAt: Date.parse(result.renewAt!), result };
      return result;
    };
    try {
      const material = await withinDeadline(
        adapter.issue(row, { input, at }),
        options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS,
      );
      const issuedAt = now();
      if (material.expiresAt.getTime() - issuedAt <= CLOUD_IDENTITY_KEEP_MARGIN_MS) {
        throw new Error("the cloud returned credentials that expire at once");
      }
      issued = { settings: fingerprint, material };
      retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
      return remember(
        ok(
          echo,
          material,
          Math.min(
            issuedAt + nextRunCredentialRenewalDelay(material.expiresAt, issuedAt),
            material.expiresAt.getTime() - CLOUD_IDENTITY_KEEP_MARGIN_MS,
          ),
        ),
      );
    } catch (error) {
      const failedAt = now();
      // Material of the same settings stays while usable and the cloud is
      // retried on the backoff. No usable material never blocks the turn:
      // the agent and the person see why.
      if (input.purpose === "renewal" && usable(failedAt)) return remember(kept(echo, failedAt));
      return remember(
        noMaterial(echo, failedAt, adapter.failureMessage(row, error), adapter.resource(row)),
      );
    }
  };
}
