import { SiteDataError, WorkspaceArtifactOperationError } from "@opengeni/db";
import { errorMessage } from "@opengeni/contracts/values";
import { SiteSqlError } from "../site-sql/access";

export class AppPackageError extends Error {
  constructor(
    readonly code: "validation" | "too_large" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "AppPackageError";
  }
}

export function reason(error: unknown, context: string): string {
  if (
    error instanceof SiteDataError ||
    error instanceof SiteSqlError ||
    error instanceof AppPackageError ||
    error instanceof WorkspaceArtifactOperationError
  )
    return error.message;
  console.warn(`[app-packages] ${context} failed`, { error: errorMessage(error) });
  return "Something went wrong on our side";
}
