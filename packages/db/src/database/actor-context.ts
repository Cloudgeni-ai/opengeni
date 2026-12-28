import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionAttachmentReadAccess } from "../session-file-attachments";

/** The requested tenant no longer exists. Other scope/setup failures stay errors. */
export class WorkspaceNotFoundError extends Error {
  constructor(readonly workspaceId: string) {
    super(`Workspace not found: ${workspaceId}`);
  }
}

export type SessionRlsActorContext = {
  /** Server-authorized session attachment scope; never taken from request JSON. */
  sessionAttachmentReadAccess?: SessionAttachmentReadAccess;
  subjectId: string;
  /** Host-verified personal file ownership, never a request-supplied subject. */
  privateFileOwnerSubjectId?: string | null;
  /**
   * That owner lost access to the workspace: new files stay theirs, but none of
   * their private files can be read by id or listed (`fileReadableById`).
   */
  privateFilesUnreadable?: boolean;
  initiatingHumanSubjectId?: string | null;
  /** Root reconstructed from a verified live agent attempt, never page input. */
  agentRootSessionId?: string | null;
};

/** Request-local proof from the signed published-Site gateway and live viewer cookie. */
export type SiteViewerRlsContext = Readonly<{ siteId: string; principal: string }>;

export const siteViewerRlsContext = new AsyncLocalStorage<SiteViewerRlsContext>();

export function currentSiteViewerRlsContext(): SiteViewerRlsContext | undefined {
  return siteViewerRlsContext.getStore();
}

export function withSiteViewerRlsContext<T>(context: SiteViewerRlsContext, run: () => T): T {
  return siteViewerRlsContext.run(Object.freeze({ ...context }), run);
}

export const sessionRlsActorContext = new AsyncLocalStorage<SessionRlsActorContext>();

export function currentSessionAttachmentReadAccess(): SessionAttachmentReadAccess | undefined {
  return sessionRlsActorContext.getStore()?.sessionAttachmentReadAccess;
}

/**
 * The ambient session RLS actor established by the caller, if any. Read-only:
 * helpers use it to decide whether the caller already owns session access and
 * must never mutate it.
 */
export function currentSessionRlsActorContext(): Readonly<SessionRlsActorContext> | undefined {
  return sessionRlsActorContext.getStore();
}

/** Whether the ambient actor's private files may be made but not read. */
export function currentPrivateFilesUnreadable(): boolean {
  return sessionRlsActorContext.getStore()?.privateFilesUnreadable === true;
}

/**
 * Runs `fn` with no session RLS actor, so its reads see the tenant as the
 * system does (private chats included). Only for narrow reads whose result is
 * never disclosed to the request, or whose disclosure a durable binding
 * already authorizes (a chat's own agent, read for its system prompt); not
 * re-exported from the package.
 */
export async function withoutSessionRlsActor<T>(fn: () => Promise<T>): Promise<T> {
  return await sessionRlsActorContext.exit(() => siteViewerRlsContext.exit(fn));
}

/**
 * Stable identity of the ambient session RLS actor: every field that
 * `setRlsContext` turns into database-visible GUCs or that scoped reads
 * consult. Two callers with equal keys see exactly the same rows, so the key
 * is safe for sharing a read result between them; `null` means no actor, in
 * which case the subject GUC stays empty for every such caller.
 */
export function currentSessionRlsActorIdentityKey(): string | null {
  const actor = sessionRlsActorContext.getStore();
  if (!actor) return null;
  return JSON.stringify([
    actor.subjectId,
    actor.initiatingHumanSubjectId ?? null,
    actor.privateFileOwnerSubjectId ?? null,
    actor.privateFilesUnreadable ?? false,
    actor.sessionAttachmentReadAccess ?? null,
    actor.agentRootSessionId ?? null,
    siteViewerRlsContext.getStore() ?? null,
  ]);
}

/**
 * The ambient session RLS actor's frozen initiating human: `undefined` when
 * there is no actor, `null` when the actor has no human. Reads that must act
 * for the turn's human take it from here, never from a caller argument.
 */
export function currentSessionRlsActorInitiatingHumanSubjectId(): string | null | undefined {
  const actor = sessionRlsActorContext.getStore();
  if (!actor) return undefined;
  return actor.initiatingHumanSubjectId ?? null;
}

export async function withSessionRlsActorContext<T>(
  actor: SessionRlsActorContext,
  fn: () => Promise<T>,
): Promise<T> {
  if (!actor.subjectId.trim()) {
    throw new Error("withSessionRlsActorContext: a non-empty subjectId is required");
  }
  if (
    actor.initiatingHumanSubjectId !== undefined &&
    actor.initiatingHumanSubjectId !== null &&
    !actor.initiatingHumanSubjectId.trim()
  ) {
    throw new Error(
      "withSessionRlsActorContext: initiatingHumanSubjectId must be null or non-empty",
    );
  }
  if (
    actor.privateFileOwnerSubjectId !== undefined &&
    actor.privateFileOwnerSubjectId !== null &&
    !actor.privateFileOwnerSubjectId.trim()
  ) {
    throw new Error(
      "withSessionRlsActorContext: privateFileOwnerSubjectId must be null or non-empty",
    );
  }
  return await sessionRlsActorContext.run(actor, fn);
}
