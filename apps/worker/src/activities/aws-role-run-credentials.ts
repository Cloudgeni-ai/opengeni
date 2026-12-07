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
  RUN_CREDENTIAL_EXPIRY_LEAD_MS,
  RUN_CREDENTIAL_MAX_RETRY_MS,
  RUN_CREDENTIAL_MIN_REFRESH_MS,
} from "./run-credential-renewal";

export type WorkspaceAwsRoleResolver = (
  input: RunCredentialsRequest,
) => Promise<RunCredentialsResolution>;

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
};

const DEFAULT_DURATION_SECONDS = 3600;
const MAX_STS_MESSAGE_CHARS = 800;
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
  const initial = await getRole(db, scope);
  if (!initial?.enabled) return null;
  const now = deps.now ?? Date.now;
  // The last keys STS issued: a failed renewal keeps them while they are
  // valid and retries on its own backoff, so it never holds back the renewal
  // of other run credentials.
  let lastIssued: { environment: Record<string, string>; expiresAt: Date } | null = null;
  let retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
  return async (input) => {
    const echo = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    };
    let row: WorkspaceAwsRoleRow | null = initial;
    let region: string | undefined;
    try {
      // Changing, disabling or removing the role applies at the next renewal.
      row = await getRole(db, scope);
      if (!row?.enabled) {
        lastIssued = null;
        return { status: "not_applicable", ...echo };
      }
      region = stsRegion(row, deps);
      const durationSeconds = row.durationSeconds ?? DEFAULT_DURATION_SECONDS;
      if (!region || !isAwsRegionName(region)) throw new AwsRegionError(region);
      const issuedAt = now();
      const credentials = await assumeAwsRole({
        region,
        roleArn: row.roleArn,
        roleSessionName: awsRoleSessionName(input.workspaceId, input.sessionId),
        externalId: row.externalId,
        durationSeconds,
        credentials: deps.credentials ?? awsDeploymentCredentials(),
        endpoint: deps.stsEndpoint ?? stsEndpointOverride() ?? awsStsEndpoint(region),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      const expiresAt = credentials.expiration ?? new Date(issuedAt + durationSeconds * 1000);
      if (expiresAt.getTime() <= now()) throw new Error("STS returned expired credentials");
      const environment = {
        AWS_ACCESS_KEY_ID: credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        AWS_SESSION_TOKEN: credentials.sessionToken,
        ...(row.region ? { AWS_REGION: row.region, AWS_DEFAULT_REGION: row.region } : {}),
      };
      lastIssued = { environment, expiresAt };
      retryMs = RUN_CREDENTIAL_MIN_REFRESH_MS;
      return { status: "ok", ...echo, environment, expiresAt: expiresAt.toISOString() };
    } catch (error) {
      // `row` is the last one read: the failed read leaves the bound one.
      const failedRow = row ?? initial;
      const message = bounded(awsRoleFailureMessage(failedRow, region, error));
      const at = now();
      if (input.purpose === "renewal" && lastIssued && lastIssued.expiresAt.getTime() > at) {
        // Keep the still-valid keys; the expiry only schedules the retry.
        const retryAt = new Date(at + RUN_CREDENTIAL_EXPIRY_LEAD_MS + retryMs);
        retryMs = Math.min(retryMs * 2, RUN_CREDENTIAL_MAX_RETRY_MS);
        return {
          status: "ok",
          ...echo,
          environment: lastIssued.environment,
          expiresAt: retryAt.toISOString(),
        };
      }
      // No usable keys: never block the turn. The agent and the person see
      // why, and the next renewal tries again.
      lastIssued = null;
      return {
        status: "auth_needed",
        ...echo,
        authNeeded: [
          {
            reason: "refresh_failed",
            providerDomain: "aws.amazon.com",
            resource: bounded(failedRow.roleArn),
            message,
          },
        ],
      };
    }
  };
}
