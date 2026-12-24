import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const GitHubAppManifestCreate = /* @__PURE__ */ defineSchema(() =>
  z.object({
    appName: z.string().optional(),
    organization: z.string().optional(),
    public: primitives.boolean.default(false),
    includeCiPermissions: primitives.boolean.default(true),
  }),
);

export type GitHubAppManifestCreate = z.infer<typeof GitHubAppManifestCreate>;

export const GitHubRepository = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.number().int(),
    installationId: z.number().int(),
    fullName: primitives.string,
    name: primitives.string,
    private: primitives.boolean,
    htmlUrl: primitives.string,
    cloneUrl: primitives.string,
    defaultBranch: primitives.string,
    accountLogin: primitives.string,
    accountType: primitives.nullableString,
    /** GitHub's archived flag, when the provider reported it. */
    archived: primitives.optionalBoolean,
    /**
     * GitHub's reported repository size in kilobytes, when the provider
     * reported it. Zero means GitHub considers the repository empty.
     */
    sizeKb: z.number().int().nonnegative().optional(),
  }),
);

export type GitHubRepository = z.infer<typeof GitHubRepository>;

export const GitHubRepositoryScope = /* @__PURE__ */ defineSchema(() =>
  z.enum(["all", "selected"]),
);

export type GitHubRepositoryScope = z.infer<typeof GitHubRepositoryScope>;

export const GitHubBindingStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["disabled", "unbound", "bound"]),
);

export type GitHubBindingStatus = z.infer<typeof GitHubBindingStatus>;

export const GitHubAppSetupMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["platform", "operator"]),
);

export type GitHubAppSetupMode = z.infer<typeof GitHubAppSetupMode>;

export const GitHubInstallationLifecycle = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "suspended", "deleted", "unverified"]),
);

export type GitHubInstallationLifecycle = z.infer<typeof GitHubInstallationLifecycle>;

/**
 * Why an installation is not active, in terms of the fix: removed or
 * suspended on GitHub, no repositories shared, no owner proof for the link,
 * GitHub could not be checked, or the installation's account changed.
 */
export const GitHubInstallationIssue = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "uninstalled",
    "suspended",
    "no_repositories",
    "owner_unconfirmed",
    "github_unreachable",
    "account_changed",
  ]),
);

export type GitHubInstallationIssue = z.infer<typeof GitHubInstallationIssue>;

export const GitHubInstallationBinding = /* @__PURE__ */ defineSchema(() =>
  z.object({
    installationId: primitives.positiveInteger,
    githubAccountId: z.number().int().positive().nullable(),
    accountLogin: primitives.nullableString,
    accountType: primitives.nullableString,
    lifecycle: GitHubInstallationLifecycle,
    /** Null while active. Older servers omit it. */
    issue: GitHubInstallationIssue.nullable().optional(),
    repositoryScope: GitHubRepositoryScope,
    repositoryCount: primitives.nonnegativeInteger,
    configureUrl: z.string().url().nullable(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type GitHubInstallationBinding = z.infer<typeof GitHubInstallationBinding>;

export const GitHubAppInfo = /* @__PURE__ */ defineSchema(() =>
  z.object({
    configured: primitives.boolean,
    status: GitHubBindingStatus,
    setupMode: GitHubAppSetupMode,
    appId: primitives.nullableString,
    clientId: primitives.nullableString,
    appSlug: primitives.nullableString,
    /**
     * What to write in a pull request or issue comment to mention the GitHub
     * App ("@opengeni-ai"). GitHub neither suggests nor links an App's handle,
     * so clients show it. Null without a configured App. Older servers omit it.
     */
    mentionHandle: primitives.nullableString.optional(),
    installUrl: primitives.nullableString,
    linkUrl: primitives.nullableString,
    installations: z.array(GitHubInstallationBinding),
    missing: z.array(primitives.string),
  }),
);

export type GitHubAppInfo = z.infer<typeof GitHubAppInfo>;

export const GitHubRepositoriesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    repositories: z.array(GitHubRepository),
  }),
);

export type GitHubRepositoriesResponse = z.infer<typeof GitHubRepositoriesResponse>;

export const GitHubActionPolicyDecision = /* @__PURE__ */ defineSchema(() =>
  z.enum(["allow", "ask", "block"]),
);

export type GitHubActionPolicyDecision = z.infer<typeof GitHubActionPolicyDecision>;

export const GitHubActionPolicyEffectiveDecision = /* @__PURE__ */ defineSchema(() =>
  z.enum([...GitHubActionPolicyDecision.options, "mixed"]),
);

export type GitHubActionPolicyEffectiveDecision = z.infer<
  typeof GitHubActionPolicyEffectiveDecision
>;

export const GitHubActionPolicyGroup = /* @__PURE__ */ defineSchema(() =>
  z.enum(["routine", "review", "merge"]),
);

export type GitHubActionPolicyGroup = z.infer<typeof GitHubActionPolicyGroup>;

/**
 * The groups of a personal actor. `sensitive` (Settings and deletions) covers
 * what Your GitHub does through `gh` and Git that is hard to undo: repository
 * settings, secrets, variables and environments, deletions, tag and
 * default-branch rewrites, and requests the gateway does not recognise. It
 * defaults to Ask.
 */
export const PersonalGitHubActionPolicyGroup = /* @__PURE__ */ defineSchema(() =>
  z.enum(["routine", "review", "merge", "sensitive"]),
);

export type PersonalGitHubActionPolicyGroup = z.infer<typeof PersonalGitHubActionPolicyGroup>;

export const GitHubActionPolicyActor = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("workspace_app"),
      installationId: primitives.positiveInteger,
    }),
    z.object({
      kind: z.literal("personal"),
      connectionId: primitives.string.trim().min(1).max(512),
    }),
  ]),
);

export type GitHubActionPolicyActor = z.infer<typeof GitHubActionPolicyActor>;

const GitHubActionPolicyGroups = /* @__PURE__ */ defineSchema(() =>
  z.object({
    routine: GitHubActionPolicyEffectiveDecision,
    review: GitHubActionPolicyEffectiveDecision,
    merge: GitHubActionPolicyEffectiveDecision,
  }),
);

const PersonalGitHubActionPolicyGroups = /* @__PURE__ */ defineSchema(() =>
  GitHubActionPolicyGroups.extend({
    sensitive: GitHubActionPolicyEffectiveDecision,
  }),
);

export const GitHubActionPolicyActorState = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("workspace_app"),
      installationId: primitives.positiveInteger,
      label: z.string().min(1).max(256),
      groups: GitHubActionPolicyGroups,
    }),
    z.object({
      kind: z.literal("personal"),
      connectionId: primitives.string.trim().min(1).max(512),
      label: z.string().min(1).max(256),
      groups: PersonalGitHubActionPolicyGroups,
    }),
  ]),
);

export type GitHubActionPolicyActorState = z.infer<typeof GitHubActionPolicyActorState>;

export const GitHubActionPoliciesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    enabled: primitives.boolean,
    actors: z.array(GitHubActionPolicyActorState).max(128),
  }),
);

export type GitHubActionPoliciesResponse = z.infer<typeof GitHubActionPoliciesResponse>;

export const UpdateGitHubActionPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    actor: GitHubActionPolicyActor,
    /** `sensitive` applies only to personal actors. */
    group: PersonalGitHubActionPolicyGroup,
    decision: GitHubActionPolicyDecision,
  }),
);

export type UpdateGitHubActionPolicyRequest = z.infer<typeof UpdateGitHubActionPolicyRequest>;
