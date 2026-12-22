import type { Settings } from "@opengeni/config";
import type {
  GitHubInstallationBindingCandidate,
  GitHubInstallationBindingProof,
} from "@opengeni/contracts";
import { createGitHubAppJwt } from "./app-auth";
import { GitHubAppApiError, GitHubInstallationAuthorityError } from "./errors";
import { asInt, githubGet } from "./http";
import { createInstallationToken } from "./installation-tokens";
import {
  type GitHubAppInstallationSummary,
  installationSummaryFromPayload,
  listInstallations,
} from "./installations";
import { listInstallationRepositories } from "./repositories";
import {
  exchangeGitHubOAuthCodeForUserToken,
  getAuthenticatedGitHubUser,
  listUserAccessibleInstallations,
} from "./user-access";

export async function verifyGitHubInstallationAccessForUser(
  settings: Settings,
  input: {
    code: string;
    installationId: number;
  },
): Promise<GitHubAppInstallationSummary> {
  const token = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const installations = await listUserAccessibleInstallations(token);
  const installation = installations.find(
    (candidate) => candidate.installationId === input.installationId,
  );
  if (!installation) {
    throw new GitHubAppApiError("GitHub installation is not accessible to the installing user");
  }
  return installation;
}

/**
 * Prove current GitHub installation authority without treating repository
 * administration or installation visibility as delegation authority.
 *
 * GitHub exposes an exact personal-account owner through the authenticated
 * user's immutable id. For organizations, GitHub's authenticated membership
 * endpoint exposes active owners as role=admin. GitHub does not expose an
 * equivalent current-authority receipt for App Managers, so that case remains
 * unsupported and fails closed.
 */
export async function authorizeGitHubInstallationBinding(
  settings: Settings,
  input: { code: string; installationId: number },
): Promise<GitHubInstallationBindingProof> {
  const userToken = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const actor = await getAuthenticatedGitHubUser(userToken);
  const visibleInstallations = await listUserAccessibleInstallations(userToken);
  const visible = visibleInstallations.find(
    (installation) => installation.installationId === input.installationId,
  );
  if (!visible) {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "GitHub did not associate this installation with the authorized user",
    );
  }

  const jwt = await createGitHubAppJwt(settings);
  const livePayload = (await listInstallations(jwt)).find(
    (installation) => asInt(installation.id) === input.installationId,
  );
  if (!livePayload) {
    throw new GitHubInstallationAuthorityError(
      "installation_missing",
      "GitHub App installation was deleted or is not owned by this App",
    );
  }
  const installation = installationSummaryFromPayload(livePayload);
  if (
    installation.accountId !== visible.accountId ||
    installation.accountLogin !== visible.accountLogin ||
    installation.accountType !== visible.accountType
  ) {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "GitHub installation identity changed during authorization",
    );
  }
  if (installation.suspended) {
    throw new GitHubInstallationAuthorityError(
      "installation_suspended",
      "GitHub App installation is suspended",
    );
  }

  let authorityKind: GitHubInstallationBindingProof["authorityKind"];
  if (installation.accountType === "User" && actor.id === installation.accountId) {
    authorityKind = "personal_owner";
  } else if (installation.accountType === "Organization" && installation.accountLogin) {
    await assertActiveOrganizationOwner(
      userToken,
      installation.accountId,
      installation.accountLogin,
    );
    authorityKind = "organization_owner";
  } else {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "Only a GitHub personal-account owner or organization owner may bind an installation",
    );
  }

  const installationToken = await createInstallationToken(jwt, {
    installationId: installation.installationId,
  });
  const repositories = await listInstallationRepositories(
    installationToken.token,
    installation.installationId,
    { login: installation.accountLogin, type: installation.accountType },
  );
  if (repositories.length === 0) {
    throw new GitHubInstallationAuthorityError(
      "repository_access_empty",
      "GitHub App installation does not currently grant access to any repositories",
    );
  }
  if (authorityKind === "organization_owner") {
    // Repository enumeration is an async provider boundary. Re-read the live
    // owner tuple after it so a role revoked after the chooser proof cannot be
    // durably bound with a later, misleading authority timestamp.
    await assertActiveOrganizationOwner(
      userToken,
      installation.accountId,
      installation.accountLogin!,
    );
  }
  return {
    actorId: actor.id,
    actorLogin: actor.login,
    authorityKind,
    installation,
    repositories,
  };
}

/**
 * Discover existing installations that the freshly authorized GitHub human
 * can bind as an exact personal owner or active organization owner.
 *
 * `GET /user/installations` is discovery input only. Every candidate is
 * cross-checked against the App's live installation inventory and an
 * organization candidate requires a live `state=active, role=admin`
 * membership proof. The later exact authorization still re-runs the complete
 * proof immediately before the durable bind.
 */
export async function discoverGitHubInstallationBindingCandidates(
  settings: Settings,
  input: { code: string },
): Promise<GitHubInstallationBindingCandidate[]> {
  const userToken = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const actor = await getAuthenticatedGitHubUser(userToken);
  const visibleInstallations = await listUserAccessibleInstallations(userToken);
  const jwt = await createGitHubAppJwt(settings);
  const liveInstallations = new Map(
    (await listInstallations(jwt)).map((payload) => {
      const installation = installationSummaryFromPayload(payload);
      return [installation.installationId, installation] as const;
    }),
  );
  const candidates: GitHubInstallationBindingCandidate[] = [];

  for (const visible of visibleInstallations) {
    const installation = liveInstallations.get(visible.installationId);
    if (
      !installation ||
      installation.suspended ||
      installation.accountId !== visible.accountId ||
      installation.accountLogin !== visible.accountLogin ||
      installation.accountType !== visible.accountType
    ) {
      continue;
    }
    if (installation.accountType === "User" && actor.id === installation.accountId) {
      candidates.push({ installation, authorityKind: "personal_owner" });
      continue;
    }
    if (installation.accountType !== "Organization" || !installation.accountLogin) {
      continue;
    }
    try {
      await assertActiveOrganizationOwner(
        userToken,
        installation.accountId,
        installation.accountLogin,
      );
      candidates.push({ installation, authorityKind: "organization_owner" });
    } catch (error) {
      if (
        error instanceof GitHubInstallationAuthorityError &&
        error.reason === "authority_unavailable"
      ) {
        continue;
      }
      if (
        error instanceof GitHubInstallationAuthorityError &&
        error.reason === "authority_denied"
      ) {
        continue;
      }
      throw error;
    }
  }

  return candidates.sort((left, right) =>
    (left.installation.accountLogin ?? "").localeCompare(right.installation.accountLogin ?? ""),
  );
}

async function getAuthenticatedOrganizationMembership(
  token: string,
  organizationLogin: string,
): Promise<{ organizationId: number; role: string; state: string }> {
  let payload: any;
  try {
    payload = await githubGet(
      `/user/memberships/orgs/${encodeURIComponent(organizationLogin)}`,
      token,
    );
  } catch (error) {
    if (error instanceof GitHubAppApiError) {
      throw new GitHubInstallationAuthorityError(
        "authority_unavailable",
        "GitHub could not prove current organization-owner membership",
        error.status,
      );
    }
    throw error;
  }
  const organization =
    payload && typeof payload === "object" && payload.organization ? payload.organization : null;
  const organizationId =
    organization && typeof organization === "object" ? asInt(organization.id) : null;
  if (
    organizationId === null ||
    typeof payload?.role !== "string" ||
    typeof payload?.state !== "string"
  ) {
    throw new GitHubInstallationAuthorityError(
      "authority_unavailable",
      "GitHub returned an invalid organization membership proof",
    );
  }
  return { organizationId, role: payload.role, state: payload.state };
}

async function assertActiveOrganizationOwner(
  token: string,
  organizationId: number,
  organizationLogin: string,
): Promise<void> {
  const membership = await getAuthenticatedOrganizationMembership(token, organizationLogin);
  if (
    membership.organizationId !== organizationId ||
    membership.state !== "active" ||
    membership.role !== "admin"
  ) {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "Only an active GitHub organization owner may bind this installation",
    );
  }
}
