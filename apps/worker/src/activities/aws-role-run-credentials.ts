import type { Settings } from "@opengeni/config";
import type { RunCredentialsRequest, RunCredentialsResolution } from "@opengeni/contracts";
import { getWorkspaceAwsRole, type Database, type WorkspaceAwsRoleRow } from "@opengeni/db";
import {
  assumeAwsRole,
  awsDeploymentCredentials,
  awsStsEndpoint,
  AwsStsError,
  isAwsRegionName,
  type AwsCredentialProvider,
} from "@opengeni/runtime";
import {
  nextRunCredentialRenewalDelay,
  RUN_CREDENTIAL_MAX_RETRY_MS,
  RUN_CREDENTIAL_MIN_REFRESH_MS,
} from "./run-credential-renewal";

/**
 * `renewAt` (with keys or a failure notice): when to call this resolver
 * again. It is the renewal schedule, separate from the keys' real expiry.
 */
export type WorkspaceAwsRoleResolution = RunCredentialsResolution & { renewAt?: string };

type Echo = { accountId: string; workspaceId: string; sessionId: string };

export type WorkspaceAwsRoleResolver = (
  input: RunCredentialsRequest,
  /** `scheduled`: a timer renewal, which calls STS only when the keys need it. */
  options?: { scheduled?: boolean },
) => Promise<WorkspaceAwsRoleResolution>;

export type WorkspaceAwsRoleResolverDeps = {
  getRole?: typeof getWorkspaceAwsRole;
  /** The identity that signs AssumeRole; defaults to the worker's SDK default chain. */
  credentials?: AwsCredentialProvider;
  fetch?: typeof globalThis.fetch;
  /** Test seam: a mocked STS endpoint. */
  stsEndpoint?: URL;
  /** Region of the STS endpoint when the role names none. */
  defaultRegion?: string;
  now?: () => number;
  /**
   * Test seam: the bound on one AssumeRole attempt (identity lookup
   * included) and on one role read.
   */
  attemptTimeoutMs?: number;
};

const DEFAULT_DURATION_SECONDS = 3600;
const MAX_STS_MESSAGE_CHARS = 800;
// Without usable keys the next attempt comes no sooner than this, so a turn's
// setup never retries STS straight away.
const NO_KEYS_MIN_RETRY_MS = 30_000;
// One AssumeRole attempt, including the worker's identity lookup, never takes
// longer than this.
const ATTEMPT_TIMEOUT_MS = 20_000;
// Nor does one read of the role settings.
const ROLE_READ_TIMEOUT_MS = 10_000;
// Kept keys are withdrawn this long before they expire. The renewal timer's
// 5-second floor, one bounded role read and one bounded attempt fit within
// it, so commands never see expired keys.
const KEEP_MARGIN_MS = 60_000;
// Run-credential notices carry at most 2,048 bytes per field.
const MAX_NOTICE_BYTES = 2_000;

function bounded(text: string): string {
  let value = text;
  while (Buffer.byteLength(value) > MAX_NOTICE_BYTES) value = value.slice(0, -16);
  return value;
}

/**
 * `ogws-<workspace prefix>-<session id>`: within STS's 64 characters, shown in
 * CloudTrail. Never `og-…`, which Bedrock attribution roles trust.
 */
export function awsRoleSessionName(workspaceId: string, sessionId: string): string {
  return `ogws-${workspaceId.slice(0, 8)}-${sessionId}`.replace(/[^\w+=,.@-]/gu, "-").slice(0, 64);
}

/**
 * The STS region: the role's own, else the worker's AWS region. There is no
 * silent default, so STS calls stay in the region the customer chose.
 */
function stsRegion(
  row: WorkspaceAwsRoleRow,
  deps: WorkspaceAwsRoleResolverDeps,
): string | undefined {
  return (
    row.region ??
    deps.defaultRegion ??
    (process.env.AWS_REGION || undefined) ??
    (process.env.AWS_DEFAULT_REGION || undefined)
  );
}

class AwsRegionError extends Error {
  constructor(readonly region: string | undefined) {
    super("no usable AWS region for STS");
    this.name = "AwsRegionError";
  }
}

class AwsRoleTimeoutError extends Error {
  constructor() {
    super("AssumeRole did not finish in time");
    this.name = "TimeoutError";
  }
}

async function withinDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AwsRoleTimeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The AWS SDKs' STS endpoint override (VPC endpoints, FIPS, local emulators).
 * Not the generic AWS_ENDPOINT_URL, which may point at S3-compatible storage.
 */
function stsEndpointOverride(): URL | undefined {
  const configured = process.env.AWS_ENDPOINT_URL_STS;
  return configured ? new URL(configured) : undefined;
}

/** Account ids other than the role's own (the deployment's, for one) stay out of notices. */
function redactOtherAccountIds(text: string, roleArn: string): string {
  const roleAccount = /^arn:[\w-]+:iam::(\d{12}):/u.exec(roleArn)?.[1];
  return text.replace(/(?<!\d)\d{12}(?!\d)/gu, (id) => (id === roleAccount ? id : "<account>"));
}

/** Plain, actionable words for why the role could not be assumed. */
export function awsRoleFailureMessage(
  row: Pick<WorkspaceAwsRoleRow, "roleArn" | "externalId">,
  region: string | undefined,
  error: unknown,
): string {
  const prefix = `Opengeni could not assume the workspace's AWS role ${row.roleArn}`;
  if (error instanceof AwsRoleTimeoutError) {
    return `${prefix}: the Opengeni worker's AWS identity or AWS STS in ${region} did not answer in time. It tries again shortly.`;
  }
  if (error instanceof AwsRegionError) {
    return error.region
      ? `${prefix}: "${error.region.slice(0, 64)}" is not an AWS region name. Set a region such as eu-north-1 on the workspace's AWS role, or AWS_REGION on the Opengeni worker.`
      : `${prefix}: no AWS region is set. Set a region on the workspace's AWS role, or AWS_REGION on the Opengeni worker.`;
  }
  if (!(error instanceof AwsStsError)) {
    return `${prefix} (${error instanceof Error ? error.name : "unknown error"}).`;
  }
  if (error.kind === "identity") {
    return `${prefix}: the Opengeni worker has no AWS identity to sign with (${error.cause instanceof Error ? error.cause.name : "no credentials"}). Give the worker an IAM role (EC2 instance profile, EKS IRSA or Pod Identity) or AWS credentials in its environment.`;
  }
  if (error.kind === "network") {
    return `${prefix}: AWS STS in ${region} could not be reached (${error.cause instanceof Error ? error.cause.name : "network error"}).`;
  }
  const code = error.details.code ?? `HTTP ${error.details.status ?? "error"}`;
  // STS messages often end without a full stop, right before the hint.
  const said = error.details.stsMessage?.slice(0, MAX_STS_MESSAGE_CHARS).trim();
  const detail = said
    ? ` AWS says: ${redactOtherAccountIds(said, row.roleArn)}${/[.!?]$/u.test(said) ? "" : "."}`
    : "";
  const hint =
    code === "AccessDenied"
      ? ` Check that the role's trust policy allows Opengeni's AWS identity to call sts:AssumeRole with the condition sts:ExternalId = "${row.externalId}", and that the identity's own IAM policy allows sts:AssumeRole on this role.`
      : code === "ValidationError"
        ? " Check the role ARN, and that the credential lifetime is not longer than the role's maximum session duration."
        : code === "RegionDisabledException"
          ? ` Activate STS in ${region} for the account, or set another region.`
          : code === "InvalidClientTokenId" ||
              code === "SignatureDoesNotMatch" ||
              code === "ExpiredToken"
            ? " AWS rejected the Opengeni worker's own credentials; check the IAM role or credentials the worker runs with."
            : "";
  return `${prefix} (${code}).${detail}${hint}`;
}

/**
 * The workspace's AWS role as a run-credential resolver: AssumeRole with the
 * worker's identity and deliver the temporary keys to agent commands through
 * the ordinary run-credential lifecycle, which renews them before they
 * expire. Null when the deployment did not opt in or the workspace has no
 * enabled role.
 */
export async function workspaceAwsRoleResolver(
  db: Database,
  settings: Pick<Settings, "awsRoleCredentialsEnabled">,
  scope: { accountId: string; workspaceId: string },
  deps: WorkspaceAwsRoleResolverDeps = {},
): Promise<WorkspaceAwsRoleResolver | null> {
  if (settings.awsRoleCredentialsEnabled !== true) return null;
  const getRole = deps.getRole ?? getWorkspaceAwsRole;
  const readTimeoutMs = deps.attemptTimeoutMs ?? ROLE_READ_TIMEOUT_MS;
  // One role read at a time. A caller that stops waiting leaves its read
  // running (PostgreSQL ends it at the same bound), so the next caller waits
  // on that read instead of taking another connection.
  let reading: Promise<WorkspaceAwsRoleRow | null> | null = null;
  const readRole = (): Promise<WorkspaceAwsRoleRow | null> => {
    if (!reading) {
      const read = getRole(db, scope, { timeoutMs: readTimeoutMs });
      const clear = () => {
        if (reading === read) reading = null;
      };
      reading = read;
      read.then(clear, clear);
    }
    return withinDeadline(reading, readTimeoutMs);
  };
  // The last role read. An unreadable role never fails the turn: the
  // resolver reads it again and reports what went wrong.
  let known: WorkspaceAwsRoleRow | null = null;
  try {
    known = await readRole();
    if (!known?.enabled) return null;
  } catch {
    known = null;
  }
  const now = deps.now ?? Date.now;
  // The last keys STS issued and the role settings they belong to. A failed
  // renewal of the same settings keeps them until shortly before they expire;
  // other settings never get them.
  let issued: {
    settings: string;
    environment: Record<string, string>;
    expiresAt: Date;
  } | null = null;
  // The last STS outcome and when to call STS next. Until then a renewal
  // only re-reads the role, so a change, disable or removal applies at once
  // without calling STS more often than the keys need.
  let settled: { settings: string; dueAt: number; result: WorkspaceAwsRoleResolution } | null =
    null;
  let retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
  const backoff = (minimumMs = 0): number => {
    const delayMs = Math.max(retryMs, minimumMs);
    retryMs = Math.min(retryMs * 2, RUN_CREDENTIAL_MAX_RETRY_MS);
    return delayMs;
  };
  const usable = (at: number) =>
    issued !== null && issued.expiresAt.getTime() - at > KEEP_MARGIN_MS;
  const kept = (echo: Echo, at: number): WorkspaceAwsRoleResolution => {
    const renewAt = Math.min(at + backoff(), issued!.expiresAt.getTime() - KEEP_MARGIN_MS);
    return {
      status: "ok",
      ...echo,
      environment: issued!.environment,
      expiresAt: issued!.expiresAt.toISOString(),
      renewAt: new Date(renewAt).toISOString(),
    };
  };
  const noKeys = (
    echo: Echo,
    at: number,
    message: string,
    roleArn: string | undefined,
  ): WorkspaceAwsRoleResolution => {
    issued = null;
    return {
      status: "auth_needed",
      ...echo,
      renewAt: new Date(at + backoff(NO_KEYS_MIN_RETRY_MS)).toISOString(),
      authNeeded: [
        {
          reason: "refresh_failed",
          providerDomain: "aws.amazon.com",
          ...(roleArn ? { resource: bounded(roleArn) } : {}),
          message: bounded(message),
        },
      ],
    };
  };
  return async (input, options) => {
    const echo: Echo = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    };
    let row: WorkspaceAwsRoleRow | null;
    try {
      row = await readRole();
    } catch (error) {
      // Keys of the last role read stay while usable; the read is retried.
      const at = now();
      if (input.purpose === "renewal" && usable(at)) return kept(echo, at);
      return noKeys(
        echo,
        at,
        `Opengeni could not read the workspace's AWS role settings (${error instanceof Error ? error.name : "unknown error"}). It tries again shortly.`,
        known?.roleArn,
      );
    }
    known = row;
    if (!row?.enabled) {
      issued = null;
      settled = null;
      retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
      return { status: "not_applicable", ...echo };
    }
    const roleSettings = JSON.stringify([
      row.roleArn,
      row.externalId,
      row.region,
      row.durationSeconds,
    ]);
    if (issued && issued.settings !== roleSettings) issued = null;
    const at = now();
    if (
      options?.scheduled === true &&
      input.purpose === "renewal" &&
      settled?.settings === roleSettings &&
      settled.dueAt - at > RUN_CREDENTIAL_MIN_REFRESH_MS &&
      (settled.result.status !== "ok" || usable(at))
    ) {
      return { ...settled.result, ...echo };
    }
    const remember = (result: WorkspaceAwsRoleResolution): WorkspaceAwsRoleResolution => {
      settled = { settings: roleSettings, dueAt: Date.parse(result.renewAt!), result };
      return result;
    };
    const region = stsRegion(row, deps);
    const durationSeconds = row.durationSeconds ?? DEFAULT_DURATION_SECONDS;
    try {
      if (!region || !isAwsRegionName(region)) throw new AwsRegionError(region);
      const credentials = await withinDeadline(
        assumeAwsRole({
          region,
          roleArn: row.roleArn,
          roleSessionName: awsRoleSessionName(input.workspaceId, input.sessionId),
          externalId: row.externalId,
          durationSeconds,
          credentials: deps.credentials ?? awsDeploymentCredentials(),
          endpoint: deps.stsEndpoint ?? stsEndpointOverride() ?? awsStsEndpoint(region),
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        }),
        deps.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS,
      );
      const issuedAt = now();
      const expiresAt = credentials.expiration ?? new Date(at + durationSeconds * 1000);
      if (expiresAt.getTime() - issuedAt <= KEEP_MARGIN_MS) {
        throw new Error("STS returned credentials that expire at once");
      }
      const environment = {
        AWS_ACCESS_KEY_ID: credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        AWS_SESSION_TOKEN: credentials.sessionToken,
        ...(row.region ? { AWS_REGION: row.region, AWS_DEFAULT_REGION: row.region } : {}),
      };
      issued = { settings: roleSettings, environment, expiresAt };
      retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
      const renewAt = Math.min(
        issuedAt + nextRunCredentialRenewalDelay(expiresAt, issuedAt),
        expiresAt.getTime() - KEEP_MARGIN_MS,
      );
      return remember({
        status: "ok",
        ...echo,
        environment,
        expiresAt: expiresAt.toISOString(),
        renewAt: new Date(renewAt).toISOString(),
      });
    } catch (error) {
      const failedAt = now();
      // Keys of the same settings stay while usable and STS is retried on
      // the backoff. No usable keys never blocks the turn: the agent and the
      // person see why.
      if (input.purpose === "renewal" && usable(failedAt)) return remember(kept(echo, failedAt));
      return remember(
        noKeys(echo, failedAt, awsRoleFailureMessage(row, region, error), row.roleArn),
      );
    }
  };
}
