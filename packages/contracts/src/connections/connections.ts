import { z } from "zod";
import * as primitives from "../primitives";
import { CONNECTION_LABEL_MAX_LENGTH } from "../connection-account-label";
import { defineSchema } from "../define-schema";
import { ConnectedModelListPrice } from "../models/custom-models";

export const ConnectionKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["oauth2", "api_key", "app_install", "delegated"]),
);

export type ConnectionKind = z.infer<typeof ConnectionKind>;

/**
 * Safe diagnostics MCP setup records on an active connection when this
 * deployment refused or could not find the connector's address, shown in
 * connection settings. They describe the address, never the credential: the
 * connection stays active, every later setup tries again, and the first setup
 * that reaches the address clears the diagnostic.
 */
export const MCP_DESTINATION_CONNECTION_ERRORS = {
  blocked:
    "This deployment does not allow the connector’s address. It is tried again each time the connector is used, so it works once the address is allowed.",
  unresolvable:
    "This deployment could not find the connector’s address the last time it tried. It is tried again each time the connector is used, so it works again once the address can be found.",
} as const;

const MCP_SETUP_CONNECTION_REASONS = {
  refused: "the server refused the request",
  forbidden: "the server refused access",
  noEndpoint: "the server has no MCP endpoint at this address",
  limited: "the server is limiting requests",
  failed: "the server had a problem",
} as const;

/**
 * The safe diagnostic MCP setup records on an active connection when the
 * connector's server answered connecting or listing its tools with an HTTP
 * error (other than 401, which renews or asks for sign-in, and a 403 that says
 * the credential isn't accepted, which stops the connection), shown in
 * connection settings. Only the status is kept, never the server's text. The
 * connection stays active, every later setup tries again, and the next setup
 * that lists its tools clears it.
 */
export function mcpSetupConnectionError(status: number): string {
  const reason =
    status === 403
      ? MCP_SETUP_CONNECTION_REASONS.forbidden
      : status === 404 || status === 405 || status === 406 || status === 410 || status === 415
        ? MCP_SETUP_CONNECTION_REASONS.noEndpoint
        : status === 429
          ? MCP_SETUP_CONNECTION_REASONS.limited
          : status >= 500
            ? MCP_SETUP_CONNECTION_REASONS.failed
            : MCP_SETUP_CONNECTION_REASONS.refused;
  return `Couldn’t load its tools: ${reason} (HTTP ${status}).`;
}

/**
 * Whether a connection's last error is a diagnostic `mcpSetupConnectionError`
 * saved. Any known reason with any status counts, so text saved before a
 * status moved to another reason is still shown and cleared; other text never
 * is.
 */
export function isMcpSetupConnectionError(text: string | null | undefined): text is string {
  const match = text ? /^Couldn’t load its tools: (.+) \(HTTP [1-5]\d\d\)\.$/u.exec(text) : null;
  return (
    match !== null &&
    (Object.values(MCP_SETUP_CONNECTION_REASONS) as readonly string[]).includes(match[1]!)
  );
}

export const ConnectionStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "needs_reauth", "revoked", "error"]),
);

export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

export const OPENGENI_PERSONAL_SLACK_MCP_URL = "https://mcp.slack.com/mcp" as const;

export const OPENGENI_SLACK_BOT_CREDENTIAL_ROLE = "opengeni_slack_bot" as const;

// Historical credential discriminator, not a presentation label. Keep its wire value stable.
export const OPENGENI_SLACK_BOT_CREDENTIAL_LABEL = "OpenGeni Slack bot" as const;

export const OPENGENI_SLACK_BOT_SESSION_METADATA_KEY = "opengeniSlackBotConnectionId" as const;

// Accept historical install receipts alongside the current display names.
export const OpenGeniSlackBotDisplayName = /* @__PURE__ */ defineSchema(() =>
  z.enum(["Opengeni", "Opengeni Staging", "OpenGeni", "OpenGeni Staging"]),
);

export type OpenGeniSlackBotDisplayName = z.infer<typeof OpenGeniSlackBotDisplayName>;

export const OpenGeniSlackBotConnectionMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      credentialRole: z.literal(OPENGENI_SLACK_BOT_CREDENTIAL_ROLE),
      credentialLabel: z.literal(OPENGENI_SLACK_BOT_CREDENTIAL_LABEL),
      slackTeamId: z.string().min(1).max(64),
      slackTeamName: z.string().min(1).max(256),
      botUserId: z.string().min(1).max(64),
      botId: z.string().min(1).max(64),
      botDisplayName: OpenGeniSlackBotDisplayName,
      verifiedAt: primitives.string.datetime({ offset: true }),
    })
    .passthrough(),
);

export type OpenGeniSlackBotConnectionMetadata = z.infer<typeof OpenGeniSlackBotConnectionMetadata>;

export const FIKEN_PROVIDER_DOMAIN = "fiken.no" as const;

export const FIKEN_CREDENTIAL_ROLE = "fiken_api_token" as const;

export const FIKEN_CREDENTIAL_LABEL = "Fiken API token" as const;

export const FikenCompanySummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    slug: z.string().min(1).max(128),
    name: z.string().min(1).max(256),
    organizationNumber: z.string().max(64).nullable(),
  }),
);

export type FikenCompanySummary = z.infer<typeof FikenCompanySummary>;

export const FikenConnectionMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      credentialRole: z.literal(FIKEN_CREDENTIAL_ROLE),
      credentialLabel: z.literal(FIKEN_CREDENTIAL_LABEL),
      companies: z.array(FikenCompanySummary).max(100),
      defaultCompanySlug: z.string().min(1).max(128).nullable(),
      verifiedAt: primitives.string.datetime({ offset: true }),
    })
    .passthrough(),
);

export type FikenConnectionMetadata = z.infer<typeof FikenConnectionMetadata>;

export const FikenInstallRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    apiToken: z.string().min(16).max(512),
    defaultCompanySlug: z.string().min(1).max(128).optional(),
    /** Existing Fiken connection to rewrite in place (reconnect). */
    connectionId: primitives.optionalUuid,
  }),
);

export type FikenInstallRequest = z.infer<typeof FikenInstallRequest>;

export const FikenOAuthStartRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Same-origin product route to return to after provider consent. */
    returnPath: z.string().min(1).max(2048).optional(),
    /** Existing Fiken connection to re-authorize in place (reconnect). */
    connectionId: primitives.optionalUuid,
  }),
);

export type FikenOAuthStartRequest = z.infer<typeof FikenOAuthStartRequest>;

export const FikenOAuthStartResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    authorizationUrl: z.string().url(),
    expiresAt: primitives.string.datetime({ offset: true }),
  }),
);

export type FikenOAuthStartResponse = z.infer<typeof FikenOAuthStartResponse>;

/** A person's name for a connection as sent; the server trims it and drops control characters. */
export const ConnectionLabelInput = /* @__PURE__ */ defineSchema(() =>
  z.string().max(CONNECTION_LABEL_MAX_LENGTH),
);

export type ConnectionLabelInput = z.infer<typeof ConnectionLabelInput>;

export const ConnectionMetadata = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    /** Opaque owner-only handle used to manage this personal connection's grants. */
    authorityId: primitives.optionalUuid,
    /** Credential-free generation fence for exact accepted account routing. */
    connectionAuthorityGeneration: z.number().int().positive().optional(),
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    subjectId: primitives.nullableString,
    providerDomain: primitives.string,
    kind: ConnectionKind,
    status: ConnectionStatus,
    grantedScopes: z.array(primitives.string),
    expiresAt: primitives.nullableString,
    lastRefreshAt: primitives.nullableString,
    lastUsedAt: primitives.nullableString,
    lastError: primitives.nullableString,
    version: primitives.positiveInteger,
    verifiedInstallAt: primitives.string.datetime({ offset: true }).nullable().optional(),
    verifiedInstallVersion: z.number().int().positive().nullable().optional(),
    metadata: z.record(primitives.string, z.unknown()),
    /**
     * The name the person gave this connection, such as "Team inbox key".
     * People and agents see it when the provider doesn't say which account a
     * connection is (API keys, services without an identity); a provider
     * identity such as an email always comes first. Absent when unnamed.
     */
    label: z.string().min(1).max(CONNECTION_LABEL_MAX_LENGTH).nullable().optional(),
    /**
     * Who this connection is signed in as: the account's email or name (and
     * its team or workspace, where one is named), read from the connection's
     * metadata. Sign-ins record it from the provider; a connection created
     * directly through the API carries whatever identity its creator supplied.
     * Null when no user is named. Display only, never used to select
     * credentials or as proof of identity. Absent from older servers.
     */
    accountLabel: z.string().min(1).max(512).nullable().optional(),
    /**
     * Whether this OAuth MCP account can be told apart from another account of
     * the same service: `verified` (its account is known), `reconnect` (the
     * service identifies accounts but this one predates that or its check
     * failed; sign in again once before adding another), or `single` (the
     * service doesn't say which account it is, so each person can connect
     * one). Absent for other connections and from older servers.
     */
    accountIdentity: z.enum(["verified", "reconnect", "single"]).optional(),
    /**
     * A workspace's own OpenAI, Azure OpenAI or OpenAI-compatible model key
     * only (those providers report no cost): the price its model was given,
     * or null. Absent for other connections and from older servers.
     */
    listPrice: ConnectedModelListPrice.nullable().optional(),
    /**
     * A workspace's own model key only, in workspace connection lists:
     * whether its model's usage gets a cost estimate. False means its calls
     * are recorded as unpriced and spend limits can't count them.
     */
    listPriceKnown: z.boolean().optional(),
    createdBySubjectId: primitives.nullableString,
    updatedBySubjectId: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
    /**
     * Your own login only: whether it works for your messages in the workspace
     * this list was read from. It does in your Personal workspace and in each
     * shared workspace where it is turned on; it starts on where it was added.
     */
    turnedOnHere: z.boolean().optional(),
    /**
     * The standing grant that turns your own login on here; revoke it to stop
     * using the login here. Null in your Personal workspace, which needs none.
     */
    turnedOnHereGrantId: primitives.uuid.nullable().optional(),
  }),
);

export type ConnectionMetadata = z.infer<typeof ConnectionMetadata>;

/** Verified bot metadata available in the requested workspace. Credentials
 * remain in the installation workspace; personal accounts are excluded. */
export const AvailableOpenGeniSlackBots = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connections: z.array(ConnectionMetadata),
    organizationSharedConnectionIds: z.array(primitives.uuid),
  }),
);

export type AvailableOpenGeniSlackBots = z.infer<typeof AvailableOpenGeniSlackBots>;

/** "Create Slack app" for a self-hosted install's admins. `open` only while
 * the deployment opted in and has no Slack app: `createUrl` opens Slack's
 * create-from-manifest page with this deployment's manifest. */
export const OpenGeniSlackAppSetup = /* @__PURE__ */ defineSchema(() =>
  z.object({
    open: primitives.boolean,
    createUrl: z.string().url().nullable(),
    manifest: z.string().nullable(),
    missingSettings: z.array(z.string()),
  }),
);

export type OpenGeniSlackAppSetup = z.infer<typeof OpenGeniSlackAppSetup>;

export const UpdateOpenGeniSlackBotOrganizationAccess = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      enabled: primitives.boolean,
      workspaceIds: z.array(primitives.uuid).max(1000).nullable().optional(),
    })
    .strict(),
);

export type UpdateOpenGeniSlackBotOrganizationAccess = z.infer<
  typeof UpdateOpenGeniSlackBotOrganizationAccess
>;

export const OpenGeniSlackBotOrganizationAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    enabled: primitives.boolean,
    workspaceIds: z.array(primitives.uuid).nullable().optional(),
    generation: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
  }),
);

export type OpenGeniSlackBotOrganizationAccess = z.infer<typeof OpenGeniSlackBotOrganizationAccess>;

type PersonalSlackCanonicalConnection = Pick<
  ConnectionMetadata,
  "id" | "status" | "createdAt" | "updatedAt"
>;

const PERSONAL_SLACK_CONNECTION_STATUS_RANK = {
  active: 0,
  needs_reauth: 1,
  error: 2,
  revoked: 3,
} as const satisfies Record<ConnectionStatus, number>;

/**
 * Canonical ordering for duplicate subject-owned Personal Slack rows.
 *
 * PostgreSQL broker lookup mirrors this exact sequence: usable status first,
 * then newest update, newest creation, and immutable UUID descending.
 */
export function comparePersonalSlackCanonicalConnections(
  left: PersonalSlackCanonicalConnection,
  right: PersonalSlackCanonicalConnection,
): number {
  const statusDelta =
    PERSONAL_SLACK_CONNECTION_STATUS_RANK[left.status] -
    PERSONAL_SLACK_CONNECTION_STATUS_RANK[right.status];
  if (statusDelta !== 0) return statusDelta;

  const updatedAtDelta = compareDescending(
    canonicalConnectionTimestamp(left.updatedAt),
    canonicalConnectionTimestamp(right.updatedAt),
  );
  if (updatedAtDelta !== 0) return updatedAtDelta;

  const createdAtDelta = compareDescending(
    canonicalConnectionTimestamp(left.createdAt),
    canonicalConnectionTimestamp(right.createdAt),
  );
  if (createdAtDelta !== 0) return createdAtDelta;

  return compareDescending(left.id, right.id);
}

export function selectCanonicalPersonalSlackConnection<T extends PersonalSlackCanonicalConnection>(
  connections: readonly T[],
): T | null {
  let selected: T | null = null;
  for (const connection of connections) {
    if (!selected || comparePersonalSlackCanonicalConnections(connection, selected) < 0) {
      selected = connection;
    }
  }
  return selected;
}

function canonicalConnectionTimestamp(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function compareDescending(left: number | string, right: number | string): number {
  if (left === right) return 0;
  return left > right ? -1 : 1;
}
