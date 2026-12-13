import { createHash } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  azureIdentitySettings,
  azureWorkspaceAccessToken,
  cloudIdentityAudience,
  cloudIdentityFailureMessage,
  gcpIdentitySettings,
  gcpWorkspaceAccessToken,
  workspaceCloudIdentityTrust,
  type CloudExchangeTransport,
} from "@opengeni/core";
import {
  getWorkspaceCloudIdentity,
  listWorkspaceCloudIdentities,
  type Database,
  type WorkspaceCloudIdentityRow,
} from "@opengeni/db";
import { AZURE_MANAGEMENT_SCOPE, GCP_STS_TOKEN_URL } from "@opengeni/runtime";
import {
  RUN_CREDENTIAL_EXPIRY_FILE,
  RUN_CREDENTIAL_FILES_DIRECTORY,
} from "@opengeni/runtime/sandbox";
import {
  createCloudIdentityResolver,
  withinDeadline,
  type CloudIdentityAdapter,
  type CloudIdentityResolver,
  type CloudIdentityResolverOptions,
} from "./cloud-identity-resolver";

const GCP_ATTEMPT_TIMEOUT_MS = 30_000;
// Each binding (an identity and the principal it names) has its own files. A
// later turn with another identity, or after an edit to the principal, never
// writes the files a command started earlier reads, and stops renewing them (a
// session holds one identity per cloud at a time), so pausing, removing,
// replacing or re-pointing an identity always withdraws it from every command.
const azureTokenFile = (binding: string) => `azure/${binding}/federated-token.jwt`;
const gcpTokenFile = (binding: string) => `gcp/${binding}/subject-token.jwt`;
const gcpCredentialsFile = (binding: string) => `gcp/${binding}/credentials.json`;
/** The directory holding one identity binding's files. */
export const cloudIdentityFileDirectory = (cloud: "azure" | "gcp", binding: string) =>
  `${cloud}/${binding}`;
/**
 * When the binding's files expire, next to them: a successor that can't renew
 * them keeps them for background commands only while enough time is left.
 */
const expiryFile = (cloud: "azure" | "gcp", binding: string, expiresAt: Date) => ({
  path: `${cloudIdentityFileDirectory(cloud, binding)}/${RUN_CREDENTIAL_EXPIRY_FILE}`,
  content: String(Math.floor(expiresAt.getTime() / 1_000)),
  mode: "0400" as const,
  renewable: true,
});

/**
 * What a session's files of `row` are bound to: its id and the principal its
 * settings name (Azure tenant and client; GCP provider and service account).
 * An edit to that principal is a new binding; other settings are not.
 */
export function cloudIdentityBinding(
  cloud: "azure" | "gcp",
  row: Pick<WorkspaceCloudIdentityRow, "id" | "settings">,
): string {
  const principal =
    cloud === "azure"
      ? [azureIdentitySettings(row).tenantId, azureIdentitySettings(row).clientId]
      : [
          gcpIdentitySettings(row).workloadIdentityProvider,
          gcpIdentitySettings(row).serviceAccountEmail ?? null,
        ];
  const digest = createHash("sha256").update(JSON.stringify(principal)).digest("hex");
  return `${row.id}-${digest.slice(0, 16)}`;
}
const READ_TIMEOUT_MS = 10_000;

export type CloudIdentityResolverDeps = CloudIdentityResolverOptions & CloudExchangeTransport;

type IssuedMaterial = Awaited<ReturnType<CloudIdentityAdapter<WorkspaceCloudIdentityRow>["issue"]>>;

/** How a resolver is bound: to one identity, and in renewal to one binding. */
type ResolverBinding = {
  identityId: string;
  /** Renewal only: the binding the files on the box come from. */
  exact?: string | undefined;
};

/**
 * The identity a session's resolver was bound to when it started: always the
 * same row, read again at each renewal so changed settings apply and pausing
 * or removing it withdraws its material. A different default or agent choice
 * applies from the session's next turn, never to files commands already read.
 * In renewal, a row that now names another principal reads as none.
 */
async function readIdentity(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  cloud: "azure" | "gcp",
  bound: ResolverBinding,
  timeoutMs: number,
): Promise<WorkspaceCloudIdentityRow | null> {
  const row = await getWorkspaceCloudIdentity(db, scope, cloud, {
    timeoutMs,
    identityId: bound.identityId,
  });
  return row && bound.exact && cloudIdentityBinding(cloud, row) !== bound.exact ? null : row;
}

/**
 * Azure: the Opengeni workspace token as a federated token file, the way AKS
 * workload identity delivers one. Azure SDKs (DefaultAzureCredential /
 * WorkloadIdentityCredential) and Terraform's azurerm provider (ARM_* with
 * OIDC) use it, and the runtime signs the Azure CLI in with it
 * (packages/runtime/src/sandbox/azure-cli-sign-in.ts). The worker first
 * redeems it once, so a misconfigured trust shows up as a notice, not as a
 * failing command.
 */
function azureAdapter(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string },
  deps: CloudIdentityResolverDeps,
  bound: ResolverBinding,
): CloudIdentityAdapter<WorkspaceCloudIdentityRow> {
  const trust = workspaceCloudIdentityTrust(settings, scope);
  return {
    providerDomain: "azure.microsoft.com",
    read: ({ timeoutMs }) => readIdentity(db, scope, "azure", bound, timeoutMs),
    fingerprint: (row) => JSON.stringify(["azure", row.id, row.settings]),
    resource: (row) => azureIdentitySettings(row).clientId,
    readFailureMessage: (name) =>
      `Opengeni could not read the workspace's Azure identity settings (${name}). It tries again shortly.`,
    issue: async (row, { input }) => {
      const azure = azureIdentitySettings(row);
      const binding = cloudIdentityBinding("azure", row);
      const { assertion } = await azureWorkspaceAccessToken(
        db,
        settings,
        { ...scope, sessionId: input.sessionId },
        azure,
        AZURE_MANAGEMENT_SCOPE,
        deps,
      );
      const subscription = azure.subscriptionId
        ? { AZURE_SUBSCRIPTION_ID: azure.subscriptionId, ARM_SUBSCRIPTION_ID: azure.subscriptionId }
        : {};
      const material: IssuedMaterial = {
        environment: {
          AZURE_TENANT_ID: azure.tenantId,
          AZURE_CLIENT_ID: azure.clientId,
          AZURE_AUTHORITY_HOST: "https://login.microsoftonline.com/",
          ARM_TENANT_ID: azure.tenantId,
          ARM_CLIENT_ID: azure.clientId,
          ARM_USE_OIDC: "true",
          ...subscription,
        },
        files: [
          {
            path: azureTokenFile(binding),
            content: assertion.token,
            mode: "0400",
            renewable: true,
          },
          expiryFile("azure", binding, assertion.expiresAt),
        ],
        fileEnvironment: {
          AZURE_FEDERATED_TOKEN_FILE: azureTokenFile(binding),
          ARM_OIDC_TOKEN_FILE_PATH: azureTokenFile(binding),
        },
        expiresAt: assertion.expiresAt,
        binding,
      };
      return material;
    },
    failureMessage: (row, error) =>
      cloudIdentityFailureMessage("azure", error, { ...trust, azure: azureIdentitySettings(row) }),
  };
}

/**
 * GCP: a workload identity federation credential configuration
 * (`external_account`) that reads the Opengeni workspace token from a file.
 * Google client libraries (Application Default Credentials), gcloud
 * (CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE) and Terraform's google provider
 * use it and exchange the token themselves. The worker first exchanges it
 * once, so a misconfigured pool or missing impersonation grant shows up as a
 * notice.
 */
function gcpAdapter(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string },
  deps: CloudIdentityResolverDeps,
  bound: ResolverBinding,
): CloudIdentityAdapter<WorkspaceCloudIdentityRow> {
  const trust = workspaceCloudIdentityTrust(settings, scope);
  return {
    providerDomain: "cloud.google.com",
    read: ({ timeoutMs }) => readIdentity(db, scope, "gcp", bound, timeoutMs),
    fingerprint: (row) => JSON.stringify(["gcp", row.id, row.settings]),
    resource: (row) => {
      const gcp = gcpIdentitySettings(row);
      return gcp.serviceAccountEmail ?? gcp.workloadIdentityProvider;
    },
    readFailureMessage: (name) =>
      `Opengeni could not read the workspace's GCP identity settings (${name}). It tries again shortly.`,
    issue: async (row, { input }) => {
      const gcp = gcpIdentitySettings(row);
      const binding = cloudIdentityBinding("gcp", row);
      const { subjectToken } = await gcpWorkspaceAccessToken(
        db,
        settings,
        { ...scope, sessionId: input.sessionId },
        gcp,
        deps,
      );
      const configuration = {
        type: "external_account",
        audience: cloudIdentityAudience("gcp", gcp),
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: GCP_STS_TOKEN_URL,
        credential_source: { file: `${RUN_CREDENTIAL_FILES_DIRECTORY}/${gcpTokenFile(binding)}` },
        ...(gcp.serviceAccountEmail
          ? {
              service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(gcp.serviceAccountEmail)}:generateAccessToken`,
            }
          : {}),
        universe_domain: "googleapis.com",
      };
      const material: IssuedMaterial = {
        environment: gcp.projectId
          ? {
              GOOGLE_CLOUD_PROJECT: gcp.projectId,
              CLOUDSDK_CORE_PROJECT: gcp.projectId,
            }
          : {},
        files: [
          {
            path: gcpTokenFile(binding),
            content: subjectToken.token,
            mode: "0400",
            renewable: true,
          },
          {
            path: gcpCredentialsFile(binding),
            content: `${JSON.stringify(configuration, null, 2)}\n`,
            mode: "0400",
            renewable: true,
          },
          expiryFile("gcp", binding, subjectToken.expiresAt),
        ],
        fileEnvironment: {
          GOOGLE_APPLICATION_CREDENTIALS: gcpCredentialsFile(binding),
          CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: gcpCredentialsFile(binding),
        },
        expiresAt: subjectToken.expiresAt,
        binding,
      };
      return material;
    },
    failureMessage: (row, error) =>
      cloudIdentityFailureMessage("gcp", error, { ...trust, gcp: gcpIdentitySettings(row) }),
  };
}

/** One cloud's resolver, with the identity it renews. */
export type CloudIdentityResolverEntry = {
  cloud: "azure" | "gcp";
  identityId: string;
  /** The binding of the files it issued last (before any, the one it starts on). */
  binding: () => string;
  resolver: CloudIdentityResolver;
};

/**
 * The session's Azure and GCP identities as run-credential resolvers: per
 * cloud, the one `chosen` names (its agent's choice) while it exists,
 * otherwise the workspace default, and none when that identity is paused.
 * Each resolver stays bound to the identity it started with. With `exact`
 * (a renewal for commands that already hold an identity's files), `chosen`
 * names bindings ({@link cloudIdentityBinding}): only those renew, none for a
 * cloud whose identity is gone or names another principal now, and an
 * unreadable list throws instead of reading as none.
 * One bounded read when the workspace has none.
 */
export async function workspaceCloudIdentityResolvers(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string },
  deps: CloudIdentityResolverDeps = {},
  chosen: { azure?: string | undefined; gcp?: string | undefined } = {},
  options: { exact?: boolean } = {},
): Promise<CloudIdentityResolverEntry[]> {
  return (await workspaceCloudIdentitySelection(db, settings, scope, deps, chosen, options))
    .resolvers;
}

/**
 * {@link workspaceCloudIdentityResolvers}, and whether the workspace has an
 * Azure or GCP identity at all (`configured`, false when the list could not
 * be read).
 */
export async function workspaceCloudIdentitySelection(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string },
  deps: CloudIdentityResolverDeps = {},
  chosen: { azure?: string | undefined; gcp?: string | undefined } = {},
  options: { exact?: boolean } = {},
): Promise<{ resolvers: CloudIdentityResolverEntry[]; configured: boolean }> {
  let rows: WorkspaceCloudIdentityRow[];
  try {
    // The statement timeout starts only once a connection is free: the
    // wall-clock bound also covers waiting for one.
    const timeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS;
    rows = await withinDeadline(listWorkspaceCloudIdentities(db, scope, { timeoutMs }), timeoutMs);
  } catch (error) {
    // A renewal for files already on the box must not take this for removal.
    if (options.exact) throw error;
    // Unreadable now: this turn runs without them, as without any.
    return { resolvers: [], configured: false };
  }
  const resolvers: CloudIdentityResolverEntry[] = [];
  for (const cloud of ["azure", "gcp"] as const) {
    const ofCloud = rows.filter((candidate) => candidate.cloud === cloud);
    const choice = ofCloud.find((candidate) =>
      options.exact
        ? cloudIdentityBinding(cloud, candidate) === chosen[cloud]
        : candidate.id === chosen[cloud],
    );
    const row =
      choice ?? (options.exact ? undefined : ofCloud.find((candidate) => candidate.isDefault));
    if (!row?.enabled) continue;
    const bound: ResolverBinding = {
      identityId: row.id,
      exact: options.exact ? chosen[cloud] : undefined,
    };
    const adapter =
      cloud === "azure"
        ? azureAdapter(db, settings, scope, deps, bound)
        : gcpAdapter(db, settings, scope, deps, bound);
    // GCP makes two exchanges in a row (STS, then impersonation).
    const attemptTimeoutMs =
      deps.attemptTimeoutMs ?? (cloud === "gcp" ? GCP_ATTEMPT_TIMEOUT_MS : undefined);
    const resolver = await createCloudIdentityResolver(adapter, {
      ...deps,
      // The longer GCP attempt never stretches the settings read.
      ...(attemptTimeoutMs ? { attemptTimeoutMs, readTimeoutMs: READ_TIMEOUT_MS } : {}),
    });
    if (resolver) {
      // The binding of the files last handed out, which background commands
      // keep: taken from the result the caller accepts (a fresh exchange or
      // kept material), never from an exchange that finished too late.
      let issued = cloudIdentityBinding(cloud, row);
      resolvers.push({
        cloud,
        identityId: row.id,
        binding: () => issued,
        resolver: async (request, resolveOptions) => {
          const { binding, ...result } = await resolver(request, resolveOptions);
          if (result.status === "ok" && binding) issued = binding;
          return result;
        },
      });
    }
  }
  return {
    resolvers,
    configured: rows.some((row) => row.cloud === "azure" || row.cloud === "gcp"),
  };
}
