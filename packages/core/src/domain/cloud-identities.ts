import type { Settings } from "@opengeni/config";
import {
  getWorkspaceAwsRole,
  getWorkspaceCloudIdentity,
  identityIssuerBaseUrl,
  mintWorkspaceIdentityToken,
  organizationIdentityIssuerUrl,
  WorkspaceIdentityUnavailableError,
  workspaceIdentitySubject,
  type Database,
  type WorkspaceAwsRoleRow,
  type WorkspaceCloudIdentityRow,
} from "@opengeni/db";
import {
  assumeAwsRole,
  AZURE_FEDERATION_AUDIENCE,
  azureFederatedAccessToken,
  awsDeploymentCredentials,
  awsStsEndpoint,
  AwsStsError,
  CloudIdentityExchangeError,
  gcpFederatedAccessToken,
  gcpWorkloadIdentityAudience,
  isAwsRegionName,
  type AssumedAwsRoleCredentials,
  type AwsCredentialProvider,
  type CloudAccessToken,
} from "@opengeni/runtime";

/** The Azure Resource Manager scope a workspace identity is checked against. */
export { AZURE_MANAGEMENT_SCOPE, azureSubscriptionReadable } from "@opengeni/runtime";

/* ----------------------------------------------------------------------------
   Workspace cloud identities: one primitive, three thin adapters.

   Opengeni signs a short-lived token naming the workspace
   (`sub = workspace:<id>`) with its organization's identity issuer key. Each
   cloud trusts that issuer for that subject and exchanges the token for its
   own short-lived credential:
   - Azure: workload identity federation on an app registration or
     user-assigned managed identity (client credentials with the token as a
     federated assertion);
   - GCP: a workload identity pool provider (Security Token Service), then
     optionally service account impersonation;
   - AWS: AssumeRoleWithWebIdentity (`web_identity`), or AssumeRole with the
     deployment's own AWS identity and an external ID (`external_id`).
   Agent commands get the material through run credentials; cloud secret
   stores use the same exchange for their API calls.
   -------------------------------------------------------------------------- */

export type WorkspaceCloud = "aws" | "azure" | "gcp";
export type CloudIdentityScope = { accountId: string; workspaceId: string; sessionId?: string };

export type AzureCloudIdentitySettings = {
  tenantId: string;
  clientId: string;
  subscriptionId: string | null;
};
export type GcpCloudIdentitySettings = {
  workloadIdentityProvider: string;
  serviceAccountEmail: string | null;
  projectId: string | null;
};

function stringSetting(raw: Record<string, unknown>, name: string): string | null {
  const value = raw[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function azureIdentitySettings(
  row: Pick<WorkspaceCloudIdentityRow, "settings">,
): AzureCloudIdentitySettings {
  return {
    tenantId: stringSetting(row.settings, "tenantId") ?? "",
    clientId: stringSetting(row.settings, "clientId") ?? "",
    subscriptionId: stringSetting(row.settings, "subscriptionId"),
  };
}

export function gcpIdentitySettings(
  row: Pick<WorkspaceCloudIdentityRow, "settings">,
): GcpCloudIdentitySettings {
  return {
    workloadIdentityProvider: stringSetting(row.settings, "workloadIdentityProvider") ?? "",
    serviceAccountEmail: stringSetting(row.settings, "serviceAccountEmail"),
    projectId: stringSetting(row.settings, "projectId"),
  };
}

/** The audience each cloud expects in the Opengeni token. */
export function cloudIdentityAudience(
  cloud: WorkspaceCloud,
  gcp?: Pick<GcpCloudIdentitySettings, "workloadIdentityProvider">,
): string {
  return cloud === "aws"
    ? AWS_WEB_IDENTITY_AUDIENCE
    : cloud === "azure"
      ? AZURE_FEDERATION_AUDIENCE
      : gcpWorkloadIdentityAudience(gcp?.workloadIdentityProvider ?? "");
}

/** What a cloud must trust: Opengeni's issuer URL and the workspace's subject. */
export function workspaceCloudIdentityTrust(
  settings: Pick<Settings, "publicBaseUrl"> & Partial<Pick<Settings, "identityIssuerUrl">>,
  scope: { accountId: string; workspaceId: string },
): { issuer: string | null; subject: string } {
  const issuerBase = identityIssuerBaseUrl(settings);
  return {
    issuer: issuerBase ? organizationIdentityIssuerUrl(issuerBase, scope.accountId) : null,
    subject: workspaceIdentitySubject(scope.workspaceId),
  };
}

export type CloudExchangeTransport = { fetch?: typeof globalThis.fetch; now?: () => number };

/** An Azure access token for `resourceScope`, and the assertion it was exchanged from. */
export async function azureWorkspaceAccessToken(
  db: Database,
  settings: Settings,
  scope: CloudIdentityScope,
  azure: AzureCloudIdentitySettings,
  resourceScope: string,
  transport: CloudExchangeTransport = {},
): Promise<CloudAccessToken & { assertion: { token: string; expiresAt: Date } }> {
  const assertion = await mintWorkspaceIdentityToken(db, settings, {
    ...scope,
    audience: AZURE_FEDERATION_AUDIENCE,
  });
  const token = await azureFederatedAccessToken(
    {
      tenantId: azure.tenantId,
      clientId: azure.clientId,
      assertion: assertion.token,
      scope: resourceScope,
    },
    transport,
  );
  return { ...token, assertion };
}

/** A GCP access token (cloud-platform), and the subject token it was exchanged from. */
export async function gcpWorkspaceAccessToken(
  db: Database,
  settings: Settings,
  scope: CloudIdentityScope,
  gcp: GcpCloudIdentitySettings,
  transport: CloudExchangeTransport = {},
): Promise<CloudAccessToken & { subjectToken: { token: string; expiresAt: Date } }> {
  const subjectToken = await mintWorkspaceIdentityToken(db, settings, {
    ...scope,
    audience: gcpWorkloadIdentityAudience(gcp.workloadIdentityProvider),
  });
  const token = await gcpFederatedAccessToken(
    {
      workloadIdentityProvider: gcp.workloadIdentityProvider,
      subjectToken: subjectToken.token,
      serviceAccountEmail: gcp.serviceAccountEmail,
    },
    transport,
  );
  return { ...token, subjectToken };
}

export class AwsRoleNotUsableError extends Error {
  readonly name = "AwsRoleNotUsableError";
}

/**
 * The STS region: the role's own, else this process's AWS region. A web
 * identity role needs no AWS identity here, so off AWS it falls back to its
 * partition's main region, where STS always answers.
 */
export function awsStsRegion(
  role: Pick<WorkspaceAwsRoleRow, "region" | "federation" | "roleArn">,
  defaultRegion?: string,
): string | undefined {
  return (
    role.region ??
    defaultRegion ??
    (process.env.AWS_REGION || undefined) ??
    (process.env.AWS_DEFAULT_REGION || undefined) ??
    (role.federation === "web_identity" ? partitionRegion(role.roleArn) : undefined)
  );
}

function partitionRegion(roleArn: string): string | undefined {
  const partition = roleArn.split(":")[1];
  if (partition === "aws") return "us-east-1";
  if (partition === "aws-cn") return "cn-north-1";
  if (partition === "aws-us-gov") return "us-gov-west-1";
  return undefined;
}

/**
 * Temporary keys of the workspace's AWS role, the same way agent commands get
 * them: AssumeRoleWithWebIdentity with the Opengeni token, or AssumeRole with
 * this process's AWS identity and the external ID (deployment opt-in). The
 * API's checks and vault reads and the worker's run credentials all use it.
 */
export async function awsWorkspaceCredentials(
  db: Database,
  settings: Settings,
  scope: CloudIdentityScope,
  role: WorkspaceAwsRoleRow,
  options: {
    roleSessionName: string;
    fetch?: typeof globalThis.fetch;
    durationSeconds?: number;
    /** Marks the token's session (`sid`), for agent commands. */
    sessionId?: string;
    defaultRegion?: string;
    /** Test seams: STS, the signing identity and the workspace token. */
    endpoint?: URL;
    credentials?: AwsCredentialProvider;
    webIdentityToken?: () => Promise<string>;
  },
): Promise<AssumedAwsRoleCredentials> {
  if (role.federation !== "web_identity" && settings.awsRoleCredentialsEnabled !== true) {
    throw new AwsRoleNotUsableError(
      "this deployment has not turned on AWS roles with an external ID (OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED); use web identity federation instead",
    );
  }
  const region = awsStsRegion(role, options.defaultRegion);
  if (!region || !isAwsRegionName(region)) throw new AwsRegionError(region);
  const endpoint =
    options.endpoint ??
    (process.env.AWS_ENDPOINT_URL_STS
      ? new URL(process.env.AWS_ENDPOINT_URL_STS)
      : awsStsEndpoint(region));
  const common = {
    region,
    roleArn: role.roleArn,
    roleSessionName: options.roleSessionName,
    durationSeconds: options.durationSeconds ?? 900,
    endpoint,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  if (role.federation === "web_identity") {
    const token = options.webIdentityToken
      ? await options.webIdentityToken()
      : (
          await mintWorkspaceIdentityToken(db, settings, {
            ...scope,
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            audience: cloudIdentityAudience("aws"),
          })
        ).token;
    return await assumeAwsRole({ ...common, webIdentityToken: token });
  }
  return await assumeAwsRole({
    ...common,
    externalId: role.externalId,
    credentials: options.credentials ?? awsDeploymentCredentials(),
  });
}

const MAX_STS_MESSAGE_CHARS = 800;

/** The audience of the Opengeni token for AssumeRoleWithWebIdentity. */
export const AWS_WEB_IDENTITY_AUDIENCE = "sts.amazonaws.com";

/** No usable AWS region for STS. */
export class AwsRegionError extends Error {
  constructor(readonly region: string | undefined) {
    super("no usable AWS region for STS");
    this.name = "AwsRegionError";
  }
}

/** Account ids other than the role's own (the deployment's, for one) stay out of notices. */
function redactOtherAccountIds(text: string, roleArn: string): string {
  const roleAccount = /^arn:[\w-]+:iam::(\d{12}):/u.exec(roleArn)?.[1];
  return text.replace(/(?<!\d)\d{12}(?!\d)/gu, (id) => (id === roleAccount ? id : "<account>"));
}

/** Plain, actionable words for why the role could not be assumed. */
export function awsRoleFailureMessage(
  row: Pick<WorkspaceAwsRoleRow, "roleArn" | "externalId"> &
    Partial<Pick<WorkspaceAwsRoleRow, "federation">>,
  region: string | undefined,
  error: unknown,
  /** The Opengeni issuer and subject a `web_identity` role trusts. */
  identity: { issuer?: string; subject?: string } = {},
  /**
   * For a page that already shows the role, issuer, audience and subject:
   * the cloud's reason and the fix, without repeating them.
   */
  options: { valuesShown?: boolean } = {},
): string {
  const shown = options.valuesShown === true;
  const prefix = shown
    ? "Couldn't assume the role"
    : `Opengeni could not assume the workspace's AWS role ${row.roleArn}`;
  const webIdentity = row.federation === "web_identity";
  if (error instanceof Error && error.name === "TimeoutError") {
    return webIdentity
      ? `${prefix}: AWS STS in ${region} did not answer in time. It tries again shortly.`
      : `${prefix}: the Opengeni worker's AWS identity or AWS STS in ${region} did not answer in time. It tries again shortly.`;
  }
  if (error instanceof WorkspaceIdentityUnavailableError) {
    return `${prefix}: Opengeni could not sign the workspace's identity token (${error.message}).`;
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
  const trust = shown
    ? "the issuer, audience and subject above"
    : `${identity.issuer ? `the OIDC provider ${identity.issuer}` : "Opengeni's OIDC provider"} with the conditions aud = "${AWS_WEB_IDENTITY_AUDIENCE}" and sub = "${identity.subject ?? "workspace:<workspace id>"}"`;
  const hint = webIdentity
    ? code === "AccessDenied"
      ? ` Check that the role's trust policy allows sts:AssumeRoleWithWebIdentity for ${trust}.`
      : code === "InvalidIdentityToken" || code === "IDPRejectedClaim"
        ? shown
          ? " Check that the account has an IAM OIDC identity provider with the issuer and audience above."
          : ` Check that the account has an IAM OIDC identity provider for ${identity.issuer ?? "Opengeni's issuer URL"} with the audience "${AWS_WEB_IDENTITY_AUDIENCE}".`
        : code === "IDPCommunicationError"
          ? " AWS could not fetch Opengeni's public signing keys; check that Opengeni's public URL is reachable from the internet."
          : code === "ValidationError"
            ? " Check the role ARN, and that the credential lifetime is not longer than the role's maximum session duration."
            : ""
    : code === "AccessDenied"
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

function sentence(text: string): string {
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/**
 * Whether an identity exchange failed for a reason that passes on its own:
 * the cloud was unreachable, slow or overloaded, or a database or platform
 * blip. Refused trust and known setup problems need an admin.
 */
export function cloudIdentityFailureIsTransient(error: unknown): boolean {
  if (error instanceof Error && error.name === "TimeoutError") return true;
  if (error instanceof AwsStsError || error instanceof CloudIdentityExchangeError) {
    if (error.kind === "network") return true;
    const status = error.details.status;
    return (
      error.kind === "refused" &&
      ((status !== undefined && (status === 429 || status >= 500)) ||
        error.details.code === "Throttling")
    );
  }
  return !(
    error instanceof AwsRoleNotUsableError ||
    error instanceof AwsRegionError ||
    error instanceof WorkspaceIdentityUnavailableError
  );
}

/**
 * Plain, actionable words for why Opengeni could not use a workspace's Azure
 * or GCP identity. Never includes token material.
 */
export function cloudIdentityFailureMessage(
  cloud: "azure" | "gcp",
  error: unknown,
  context: {
    issuer: string | null;
    subject: string;
    azure?: AzureCloudIdentitySettings;
    gcp?: GcpCloudIdentitySettings;
  },
  /**
   * For a page that already shows the identity, issuer, subject and audience:
   * the cloud's reason and the fix, without repeating them.
   */
  options: { valuesShown?: boolean } = {},
): string {
  const shown = options.valuesShown === true;
  const subscription =
    error instanceof CloudIdentityExchangeError && error.details.step === "subscription";
  const prefix = shown
    ? cloud === "azure"
      ? subscription
        ? "Azure accepted the token, but the identity can't use the subscription"
        : "Couldn't sign in to Azure"
      : "Couldn't use the Google Cloud identity"
    : cloud === "azure"
      ? subscription
        ? `Opengeni signed in to the workspace's Azure identity (client ${context.azure?.clientId ?? "unknown"} in tenant ${context.azure?.tenantId ?? "unknown"}), but it cannot use subscription ${context.azure?.subscriptionId ?? "unknown"}`
        : `Opengeni could not sign in to the workspace's Azure identity (client ${context.azure?.clientId ?? "unknown"} in tenant ${context.azure?.tenantId ?? "unknown"})`
      : `Opengeni could not use the workspace's GCP identity (${context.gcp?.serviceAccountEmail ?? context.gcp?.workloadIdentityProvider ?? "unknown"})`;
  const issuer = shown ? "the issuer above" : (context.issuer ?? "Opengeni's issuer URL");
  if (error instanceof WorkspaceIdentityUnavailableError) {
    return `${prefix}: Opengeni could not sign the workspace's identity token (${error.message}).`;
  }
  if (error instanceof AwsStsError || !(error instanceof CloudIdentityExchangeError)) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return `${prefix}: the cloud did not answer in time. It tries again shortly.`;
    }
    return `${prefix} (${error instanceof Error ? error.name : "unknown error"}).`;
  }
  if (error.kind === "network") {
    return `${prefix}: ${cloud === "azure" ? "Microsoft Entra ID" : "Google Cloud"} could not be reached (${error.cause instanceof Error ? error.cause.name : "network error"}). It tries again shortly.`;
  }
  const code = error.details.code ?? `HTTP ${error.details.status ?? "error"}`;
  const said = error.details.detail
    ? ` ${cloud === "azure" ? "Azure" : "Google"} says: ${sentence(error.details.detail)}`
    : "";
  let hint = "";
  if (cloud === "azure") {
    const trust = shown
      ? "a federated credential with the issuer, subject and audience above"
      : `a federated credential with issuer ${issuer}, subject "${context.subject}" and audience "${AZURE_FEDERATION_AUDIENCE}"`;
    hint = subscription
      ? " Check the subscription ID, and give the identity a role on that subscription (Reader or more)."
      : code === "AADSTS700213" ||
          code === "AADSTS70021" ||
          code === "AADSTS700211" ||
          code === "AADSTS700212"
        ? ` Add ${trust} to the app registration or managed identity.`
        : code === "AADSTS700016" || code === "AADSTS7000215" || code === "unauthorized_client"
          ? " Check the client ID: it must be the app registration's application (client) ID, or the managed identity's client ID, in this tenant."
          : code === "AADSTS90002" || code === "invalid_tenant"
            ? " Check the tenant ID."
            : code === "AADSTS50166" || code === "AADSTS90061" || code === "AADSTS50027"
              ? ` Entra ID could not fetch Opengeni's signing keys from ${issuer}; Opengeni's public URL must be reachable from the internet.`
              : "";
  } else {
    const principal = shown
      ? "the principal above"
      : `principal://iam.googleapis.com/${(context.gcp?.workloadIdentityProvider ?? "").replace(/\/providers\/[^/]+$/u, "")}/subject/${context.subject}`;
    hint =
      error.details.step === "impersonation"
        ? ` Grant ${principal} the Workload Identity User role (roles/iam.workloadIdentityUser) on the service account.`
        : code === "invalid_target" || code === "unauthorized_client"
          ? " Check the workload identity provider name, and that the pool and provider are enabled."
          : code === "invalid_grant"
            ? shown
              ? " Check that the provider uses the issuer and attribute mapping above (or that its uploaded keys are current), and that its allowed audience is the provider's default."
              : ` Check that the provider's issuer is ${issuer} (or that its uploaded keys are current), its allowed audience is the provider's default, and its attribute mapping is google.subject=assertion.sub.`
            : code === "PERMISSION_DENIED"
              ? ` Grant ${principal} access to the resources it needs.`
              : "";
  }
  return `${prefix} (${code}).${said}${hint}`;
}

/** The workspace's identity settings for one cloud when enabled; null otherwise. */
export async function enabledWorkspaceCloudIdentity(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  cloud: "azure" | "gcp",
): Promise<WorkspaceCloudIdentityRow | null> {
  const row = await getWorkspaceCloudIdentity(db, scope, cloud);
  return row?.enabled ? row : null;
}

export async function enabledWorkspaceAwsRole(
  db: Database,
  scope: { accountId: string; workspaceId: string },
): Promise<WorkspaceAwsRoleRow | null> {
  const row = await getWorkspaceAwsRole(db, scope);
  return row?.enabled ? row : null;
}
