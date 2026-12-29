import { createArchivedSessionImportPersistence } from "../archived-session-imports";
import { getFilesForSubject } from "../files/access";
import { getWorkspaceGrant } from "../workspaces/people";
import { createSessionWithIdempotencyKeyResult } from "./creation";
import {
  SessionCreateIdempotencyConflictError,
  SessionCreateIdempotencyUnavailableError,
} from "./creation-replay";
import { getSession } from "./session-reads";

export const { importArchivedSession, appendArchivedSessionEvents } =
  createArchivedSessionImportPersistence({
    createSessionWithIdempotencyKeyResult,
    getFilesForSubject,
    getSession,
    getWorkspaceGrant,
    isCreateConflict: (error) => error instanceof SessionCreateIdempotencyConflictError,
    isCreateUnavailable: (error) => error instanceof SessionCreateIdempotencyUnavailableError,
  });
