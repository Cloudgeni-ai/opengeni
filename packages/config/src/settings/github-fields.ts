import { z } from "zod";
import { EnvBoolean } from "./env-values";

export const gitHubFields = {
  gitAuthorName: z.string().optional(),
  gitAuthorEmail: z.string().optional(),
  gitCommitterName: z.string().optional(),
  gitCommitterEmail: z.string().optional(),
  githubAppManifestBaseUrl: z.string().optional(),
  // Lets an organization admin create this deployment's GitHub App from the
  // app (GitHub's manifest flow) in managed mode while none is configured.
  // Self-hosted installs set it; the hosted service configures its App.
  githubAppManifestSetupEnabled: EnvBoolean.default(false),
  githubAppManifestStateSecret: z.string().optional(),
  /** The browser-state secret being retired: still accepted when reading a
   * signed state, never used to sign. Unset outside a rotation. */
  githubAppManifestStateSecretPrevious: z.string().optional(),
  githubAppId: z.string().optional(),
  githubClientId: z.string().optional(),
  githubClientSecret: z.string().optional(),
  /** Default-off rollout for the in-process GitHub repository API tool surface. */
  githubRestMcpEnabled: EnvBoolean.default(false),
  githubPersonalOauthEnabled: EnvBoolean.default(false),
  /**
   * Lets people choose "All my repositories" for Your GitHub. Default off
   * until every API and worker runs a release that reads that delegation
   * shape; turning it on is a rollout step, not a permission.
   */
  githubPersonalAllRepositoriesEnabled: EnvBoolean.default(false),
  /**
   * Lets a turn use Your GitHub when the person's access covers only some of
   * the chat's repositories. Default off until every API and worker runs a
   * release that accepts such a turn; turning it on is a rollout step, not a
   * permission. While off, such a turn gets no Your GitHub at all.
   */
  githubPersonalPartialAccessEnabled: EnvBoolean.default(false),
  githubPersonalOauthClientId: z.string().optional(),
  githubPersonalOauthClientSecret: z.string().optional(),
  /**
   * The scopes every Your GitHub connect asks for, space- or comma-separated:
   * `repo`, plus `workflow` so pushes as the person may change
   * `.github/workflows`. Only those two are allowed (`personalGitHubOAuthScopes`).
   */
  githubPersonalOauthScopes: z.string().default("repo workflow"),
  githubAppSlug: z.string().optional(),
  githubWebhookSecret: z.string().optional(),
  githubAppPrivateKey: z.string().optional(),
  /**
   * Optional token for Skill source reads against GitHub (preview and install).
   * Without it those reads are unauthenticated, and GitHub budgets unauthenticated
   * callers per IP — one shared 60-requests/hour pool for the whole deployment.
   * Use a fine-grained token with public-repository read access only; reads with
   * it are still refused for any repository that isn't public.
   */
  skillImportGithubToken: z.string().min(1).optional(),
  // Whether people and agents may search and import public Skills: the
  // skills.sh search, and Skill preview, install and repository sync, which
  // read skills.sh and api.github.com. Off, the API and worker never contact
  // either host and those requests are refused; Skills uploaded directly and
  // the built-in library are unaffected.
  publicSkillSourcesEnabled: EnvBoolean.default(true),
  // Whether the API may fetch images from hosts outside the deployment for the
  // console: the image proxy (pictures a chat links to, logos, site icons),
  // the icon of a link in the sidebar, and the icon a custom MCP server
  // advertises. Off, the API never makes those requests and the console shows
  // its own fallback; the browser still loads images only from the origins
  // its Content-Security-Policy lists.
  remoteImageFetchEnabled: EnvBoolean.default(true),
};
