import { errorMessage } from "@opengeni/contracts/values";
import { type Database, withDatabaseStatementTimeout } from "@opengeni/db";
import { RequestDeadlineError } from "@opengeni/network";
import type { Observability } from "@opengeni/observability";
import { oauthPublicErrorFields } from "./start-deadline";
import type { OAuthStatePayload } from "./types";

type OAuthCallbackStage =
  | "state_verify"
  | "client_lookup"
  | "token_exchange"
  | "tools_list"
  | "reverify"
  | "persist";

export const OAUTH_CALLBACK_DEADLINE_MS = 30_000;

export const OAUTH_CALLBACK_DB_STATEMENT_TIMEOUT_MS = 5_000;

export class OAuthCallbackStageError extends Error {
  constructor(
    readonly stage: OAuthCallbackStage,
    readonly reason: string,
    readonly cause: unknown,
  ) {
    super(errorMessage(cause));
    this.name = "OAuthCallbackStageError";
  }
}

export class OAuthCallbackDeadline {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly expiresAt: number;

  constructor(timeoutMs: number) {
    this.signal = this.controller.signal;
    this.expiresAt = Date.now() + timeoutMs;
    this.timer = setTimeout(() => this.controller.abort(), timeoutMs);
    this.timer.unref?.();
  }

  remainingMs(): number {
    return Math.max(1, this.expiresAt - Date.now());
  }

  async run<T>(
    stage: OAuthCallbackStage,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.signal.aborted) {
      throw new OAuthCallbackStageError(stage, "timeout", new RequestDeadlineError(stage));
    }
    let removeAbortListener = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () =>
        reject(new OAuthCallbackStageError(stage, "timeout", new RequestDeadlineError(stage)));
      this.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => this.signal.removeEventListener("abort", onAbort);
    });
    try {
      return await Promise.race([operation(this.signal), aborted]);
    } catch (error) {
      if (error instanceof OAuthCallbackStageError) throw error;
      if (
        this.signal.aborted ||
        error instanceof RequestDeadlineError ||
        isDatabaseStatementTimeout(error)
      ) {
        throw new OAuthCallbackStageError(stage, "timeout", error);
      }
      throw new OAuthCallbackStageError(stage, oauthCallbackFailureReason(stage, error), error);
    } finally {
      removeAbortListener();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

export async function runCallbackDatabaseStage<T>(
  deadline: OAuthCallbackDeadline,
  stage: "state_verify" | "client_lookup" | "reverify" | "persist",
  db: Database,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await deadline.run(stage, async (signal) => {
    const statementTimeoutMs = Math.min(
      OAUTH_CALLBACK_DB_STATEMENT_TIMEOUT_MS,
      deadline.remainingMs(),
    );
    return await withDatabaseStatementTimeout(db, statementTimeoutMs, async (scopedDb) => {
      throwIfCallbackAborted(signal, stage);
      const result = await fn(scopedDb);
      // If the application deadline won the race while Postgres was finishing,
      // throw inside this outer transaction so the write is rolled back rather
      // than committing after the browser has received a timeout redirect.
      throwIfCallbackAborted(signal, stage);
      return result;
    });
  });
}

function throwIfCallbackAborted(signal: AbortSignal, stage: OAuthCallbackStage): void {
  if (signal.aborted) {
    throw new RequestDeadlineError(stage);
  }
}

export function logOAuthCallbackFailure(
  observability: Observability | undefined,
  error: OAuthCallbackStageError,
  _state: OAuthStatePayload | null,
): void {
  observability?.error("MCP OAuth callback failed", oauthPublicErrorFields(error.cause));
}

function oauthCallbackFailureReason(stage: OAuthCallbackStage, error: unknown): string {
  if (error instanceof RequestDeadlineError || isDatabaseStatementTimeout(error)) return "timeout";
  switch (stage) {
    case "state_verify":
      return "state_invalid";
    case "client_lookup":
      return "client_lookup_failed";
    case "token_exchange":
      return "token_exchange_failed";
    case "tools_list":
      return "tools_list_failed";
    case "reverify":
      return "reverify_failed";
    case "persist":
      return "persist_failed";
  }
}

function isDatabaseStatementTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      candidate.code === "57014" ||
      (typeof candidate.message === "string" &&
        candidate.message.toLowerCase().includes("statement timeout"))
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}
