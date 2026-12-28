import type { GitStatusResponse } from "@opengeni/contracts";
import type { GitReadLimits } from "./git-limits";
import type {
  PrivateGitIndexLocation,
  PrivateGitIndexReport,
  PrivateGitIndexSkipReason,
} from "../git-capture-reads";

export const REPOSITORY_DISCOVERY_LIMIT = 256;

export type RepositoryDiscoveryDegradedReason =
  | "command_failed"
  | "command_timed_out"
  | "result_limit_exceeded";

export type RepositoryDiscoveryResult = {
  repos: string[];
  complete: boolean;
  degradedReason: RepositoryDiscoveryDegradedReason | null;
  /** Box load when discovery started, when requested and readable. */
  hostPressure?: HostPressure | null;
};

/** Content-free box load: Linux pressure stall averages (percent of time),
 * available memory and load averages. Absent fields were not readable (for
 * example on macOS or where /proc/pressure is not exposed). */
export type HostPressure = {
  cpuSome10?: number;
  cpuSome60?: number;
  ioSome10?: number;
  ioSome60?: number;
  ioFull10?: number;
  memorySome10?: number;
  memoryFull10?: number;
  memAvailableMiB?: number;
  load1?: number;
  load5?: number;
  cpus?: number;
};

/** A repository's private, refreshed copy of its index for one capture read,
 * issued by {@link SandboxChannelAService.gitCaptureStatus}. */
export type PrivateGitIndex = { readonly location: PrivateGitIndexLocation };

/** The capture's status of one repository. `index` says which index status
 * read: the user's (no other Git process held its lock), a private copy (the
 * diffs must then use `privateIndex` and close it), or why no copy was made
 * while the lock was held. */
export type GitCaptureStatusResult = {
  status: GitStatusResponse;
  privateIndex: PrivateGitIndex | null;
  index: "private" | "user" | PrivateGitIndexSkipReason;
  report: PrivateGitIndexReport | null;
};

/** Options for one capture read of a repository. */
export type GitCaptureReadOptions = {
  privateIndex?: PrivateGitIndex | null;
  /** Return what fits within these limits instead of every file or an error.
   * Only for showing changes to a person: a stored review must be complete. */
  limits?: GitReadLimits;
};

export const REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL =
  "__OPENGENI_REPOSITORY_DISCOVERY_TRUNCATED__";
