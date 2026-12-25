export type GitCredentialProvider = "github" | "gitlab" | "azure_devops";

export type GitCredentialBindingId = string;

export type GitRepositoryAccess = "read" | "write";

export type RepositoryResourceRef = {
  kind: "repository";
  uri: string;
  ref: string;
  /** Exact immutable commit that repository materialization must produce. */
  expectedCommitSha?: string | undefined;
  /**
   * Optional workspace-relative override. When omitted, Opengeni persists
   * `repos/<encoded-host>/<owner>/<repo>` so equal names on different Git
   * providers do not collide. Explicit paths are portable, traversal-free, and
   * collision-checked case-insensitively before sandbox execution.
   */
  mountPath?: string | undefined;
  subpath?: string | undefined;
  provider?: GitCredentialProvider | undefined;
  connectionType?: "github_personal" | undefined;
  credentialBindingId?: GitCredentialBindingId | undefined;
  access?: GitRepositoryAccess | undefined;
  repositoryId?: number | string | undefined;
  installationId?: number | string | undefined;
  projectId?: number | string | undefined;
  connectionId?: string | undefined;
  githubInstallationId?: number | undefined;
  githubRepositoryId?: number | undefined;
  /**
   * Best-effort materialization: a failed clone logs a warning and the
   * session continues without this repository instead of failing sandbox
   * setup. Omit it to keep a failed clone fatal.
   */
  optional?: boolean | undefined;
};

/** Value mirror of `@opengeni/contracts`; parity-tested without importing it from ordinary SDK entries. */
export const DEFAULT_FILE_RESOURCE_MOUNT_ROOT = ".opengeni/files" as const;

export type FileResourceRef = {
  kind: "file";
  fileId: string;
  /** Optional workspace-relative override; defaults to `.opengeni/files/<file-id>`. */
  mountPath?: string | undefined;
};

export type ResourceRef = RepositoryResourceRef | FileResourceRef;

export const PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING_VERSION = 1 as const;

export const PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING =
  "Personal resources used in a workspace-shared session may influence outputs visible to other workspace members. The underlying credentials and secret values are not shared by the attachment itself.";

export type PersonalResourceAttachmentIntent = {
  mode: "once" | "session" | "always";
  expectedAuthorityEpoch?: number | undefined;
  workspaceSharedAcknowledged?: boolean | undefined;
  sharedOutputWarningVersion: 1;
  /**
   * An explicit "Allow": the person chose just now to let this chat use its
   * Connected Machine, also where that machine is turned off in this
   * workspace. Without it a `session` consent only renews what the chat already
   * had, like an ordinary message: a machine that is turned off is then left
   * out, and the message waits. Older servers refuse the field, so send it
   * only to one that answers `sessionMachineAccess.turnedOffHere`.
   */
  explicitAllow?: true | undefined;
};

export type PersonalResourceAttachmentSummary = {
  mode: "once" | "session" | "always";
  context: "user_private" | "workspace_shared";
  resourceCount: number;
  resourceKinds: Array<"variable_set" | "rig" | "connected_machine">;
  sharedOutputWarningVersion: 1;
};
