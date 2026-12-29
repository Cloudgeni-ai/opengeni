import type { FileSystemRouteIdentity } from "@opengeni/contracts";
import { WORKSPACE_TRANSFER_LOST_MESSAGE } from "./transfer-messages";

// ── Errors mapped to HTTP status at the route. ───────────────────────────────
export class ChannelAValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAValidationError";
  }
}

/** The requested path itself is a symbolic link, which the confined file API
 * refuses because it cannot prove the target stays inside the workspace. */
export class ChannelASymlinkPathError extends ChannelAValidationError {}

/** A structurally valid Channel-A request could not be completed because the
 * sandbox/provider control plane was temporarily unavailable. Callers may retry
 * this class; it must never be presented as a bad user path. */
export class ChannelAUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAUnavailableError";
  }
}

/** A file transfer job is gone (`absent`) or was lost: its sandbox restarted
 * or its process ended before it finished. A caller that joined a running
 * job checks whether another request already made the result durable before
 * it reports this, since only then is it certain that nothing was saved. */
export class WorkspaceTransferGoneError extends ChannelAUnavailableError {
  constructor(readonly found: "absent" | "lost") {
    super(WORKSPACE_TRANSFER_LOST_MESSAGE);
    this.name = "WorkspaceTransferGoneError";
  }
}

export class ChannelAConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAConflictError";
  }
}

/** A caller used a filesystem identity negotiated for a different active route
 * or effective root. This is retryable after refreshing capabilities; it must
 * never be downgraded to a bad-path response. */
export class ChannelAFileSystemRouteChangedError extends Error {
  readonly retryable = true;

  constructor(
    public readonly expected: FileSystemRouteIdentity,
    public readonly actual: FileSystemRouteIdentity,
  ) {
    super("filesystem route changed; refresh capabilities and retry");
    this.name = "ChannelAFileSystemRouteChangedError";
  }
}

export class ChannelANotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelANotFoundError";
  }
}

export class ChannelAUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAUnsupportedError";
  }
}

/** A logical batch failed after at least one exact workspace mutation was
 * already known to have committed. Callers must settle the physical mutation
 * as applied and must not automatically retry the complete batch. */
export class ChannelAPartialMutationError extends Error {
  readonly retryable = false;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChannelAPartialMutationError";
  }
}
