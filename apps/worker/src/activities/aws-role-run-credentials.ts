import type { Settings } from "@opengeni/config";
import {
  getWorkspaceAwsRole,
  identityIssuerBaseUrl,
  mintWorkspaceIdentityToken,
  organizationIdentityIssuerUrl,
  workspaceIdentitySubject,
  type Database,
  type WorkspaceAwsRoleRow,
} from "@opengeni/db";
import type { AwsCredentialProvider } from "@opengeni/runtime";
import {
  AWS_WEB_IDENTITY_AUDIENCE,
  awsRoleFailureMessage,
  awsStsRegion,
  awsWorkspaceCredentials,
} from "@opengeni/core";
import {
  createCloudIdentityResolver,
  type CloudIdentityResolution,
  type CloudIdentityResolver,
} from "./cloud-identity-resolver";

/**
 * `renewAt` (with keys or a failure notice): when to call this resolver
 * again. It is the renewal schedule, separate from the keys' real expiry.
 */
export type WorkspaceAwsRoleResolution = CloudIdentityResolution;

export type WorkspaceAwsRoleResolver = CloudIdentityResolver;

export { AWS_WEB_IDENTITY_AUDIENCE, awsRoleFailureMessage };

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
  /** Test seam: the Opengeni workspace token for `web_identity` roles. */
  mintToken?: (input: { sessionId: string }) => Promise<{ token: string; expiresAt: Date }>;
  /**
   * The role the session's agent chose. Used while it exists (even paused, so
   * pausing it withdraws the keys); otherwise the workspace's default role.
   */
  identityId?: string | null | undefined;
};

const DEFAULT_DURATION_SECONDS = 3600;
// Nor does one read of the role settings.
const ROLE_READ_TIMEOUT_MS = 10_000;

/**
 * `ogws-<workspace prefix>-<session id>`: within STS's 64 characters, shown in
 * CloudTrail. Never `og-…`, which Bedrock attribution roles trust.
 */
export function awsRoleSessionName(workspaceId: string, sessionId: string): string {
  return `ogws-${workspaceId.slice(0, 8)}-${sessionId}`.replace(/[^\w+=,.@-]/gu, "-").slice(0, 64);
}

/**
 * The workspace's AWS role as a run-credential resolver: AssumeRole with the
 * worker's identity and the external ID (`external_id`), or
 * AssumeRoleWithWebIdentity with an Opengeni-signed workspace token
 * (`web_identity`), and deliver the temporary keys to agent commands through
 * the ordinary run-credential lifecycle, which renews them before they
 * expire. Null when the workspace has no enabled role it can use:
 * `external_id` roles also need the deployment's opt-in.
 */
export async function workspaceAwsRoleResolver(
  db: Database,
  settings: Pick<Settings, "awsRoleCredentialsEnabled"> & Partial<Settings>,
  scope: { accountId: string; workspaceId: string },
  deps: WorkspaceAwsRoleResolverDeps = {},
): Promise<WorkspaceAwsRoleResolver | null> {
  const getRole = deps.getRole ?? getWorkspaceAwsRole;
  const externalIdEnabled = settings.awsRoleCredentialsEnabled === true;
  const mintToken =
    deps.mintToken ??
    ((input: { sessionId: string }) =>
      mintWorkspaceIdentityToken(db, settings as Settings, {
        ...scope,
        sessionId: input.sessionId,
        audience: AWS_WEB_IDENTITY_AUDIENCE,
      }));
  let bound: string | null = null;
  const issuerBase = identityIssuerBaseUrl(settings);
  const issuer = issuerBase
    ? organizationIdentityIssuerUrl(issuerBase, scope.accountId)
    : undefined;
  return createCloudIdentityResolver<WorkspaceAwsRoleRow>(
    {
      providerDomain: "aws.amazon.com",
      read: async ({ timeoutMs }) => {
        // The first read binds the role (the chosen one while it exists,
        // else the default); later reads stay on it, so a different default
        // or choice applies from the next turn and removing it withdraws.
        let row: WorkspaceAwsRoleRow | null;
        if (bound) {
          row = await getRole(db, scope, { timeoutMs, identityId: bound });
        } else {
          const chosen = deps.identityId
            ? await getRole(db, scope, { timeoutMs, identityId: deps.identityId })
            : null;
          row = chosen ?? (await getRole(db, scope, { timeoutMs }));
          if (row) bound = row.id;
        }
        // An external-ID role needs the deployment's own AWS identity, which
        // the operator opts in to; a web identity role needs none.
        if (row && row.federation !== "web_identity" && !externalIdEnabled) {
          return { ...row, enabled: false };
        }
        return row;
      },
      fingerprint: (row) =>
        JSON.stringify([
          row.id,
          row.roleArn,
          row.externalId,
          row.region,
          row.durationSeconds,
          row.federation ?? "external_id",
        ]),
      resource: (row) => row.roleArn,
      readFailureMessage: (name) =>
        `Opengeni could not read the workspace's AWS role settings (${name}). It tries again shortly.`,
      issue: async (row, { input, at }) => {
        const durationSeconds = row.durationSeconds ?? DEFAULT_DURATION_SECONDS;
        const credentials = await awsWorkspaceCredentials(db, settings as Settings, scope, row, {
          roleSessionName: awsRoleSessionName(input.workspaceId, input.sessionId),
          durationSeconds,
          sessionId: input.sessionId,
          ...(deps.defaultRegion ? { defaultRegion: deps.defaultRegion } : {}),
          ...(deps.stsEndpoint ? { endpoint: deps.stsEndpoint } : {}),
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          ...(deps.credentials ? { credentials: deps.credentials } : {}),
          webIdentityToken: async () => (await mintToken({ sessionId: input.sessionId })).token,
        });
        return {
          environment: {
            AWS_ACCESS_KEY_ID: credentials.accessKeyId,
            AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
            AWS_SESSION_TOKEN: credentials.sessionToken,
            ...(row.region ? { AWS_REGION: row.region, AWS_DEFAULT_REGION: row.region } : {}),
          },
          expiresAt: credentials.expiration ?? new Date(at + durationSeconds * 1000),
        };
      },
      failureMessage: (row, error) =>
        awsRoleFailureMessage(row, awsStsRegion(row, deps.defaultRegion), error, {
          ...(issuer ? { issuer } : {}),
          subject: workspaceIdentitySubject(scope.workspaceId),
        }),
    },
    {
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: deps.attemptTimeoutMs } : {}),
      readTimeoutMs: deps.attemptTimeoutMs ?? ROLE_READ_TIMEOUT_MS,
      // Without the external-ID opt-in most workspaces have no role at all:
      // an unreadable row then means none, as before web identity roles.
      unreadableAtStart: externalIdEnabled ? "notice" : "absent",
    },
  );
}
