import type { Settings } from "@opengeni/config";
import { TranscriptionServiceError } from "../../transcription";
import {
  subscriptionCoreOperationConnections,
  type Database,
  type SubscriptionCoreConnectionToken,
  type SubscriptionCoreFetch,
  type SubscriptionCoreProvider,
} from "@opengeni/db";
import { fetchError, responseError } from "./openai";
import { checkOwnSubscriptionPlan } from "../../billing/limits";

/** Voice/recording operations obey the same app-only, paid-plan rule as chat. */
export async function assertSubscriptionTranscriptionAllowed(input: {
  db: Database;
  settings: Settings;
  accountId: string;
}): Promise<void> {
  const decision = await checkOwnSubscriptionPlan(input, input.accountId);
  if (!decision.allowed) {
    throw new TranscriptionServiceError({
      subscriptionCode:
        decision.code === "subscription_api_unavailable"
          ? "subscription_api_unavailable"
          : "subscription_plan_required",
      code: decision.code === "subscription_api_unavailable" ? "permission_denied" : "unavailable",
      message: decision.message,
      status: decision.code === "subscription_api_unavailable" ? 403 : 402,
      fallbackSafe: false,
    });
  }
}

/**
 * Once a shared-core provider is selected, its failures are final for that
 * audio: provider ordering chose the initial provider only (design 6.5). The
 * one exception is a subscription out of credit, which heard nothing and
 * charged nothing (see `coreTranscriptionResult`).
 */
export function coreTranscriptionUnavailable(): TranscriptionServiceError {
  return new TranscriptionServiceError({
    fallbackSafe: false,
    code: "unavailable",
    message: "Transcription is unavailable.",
  });
}

export function withoutFallback(error: TranscriptionServiceError): TranscriptionServiceError {
  return new TranscriptionServiceError({
    code: error.code,
    message: error.message,
    status: error.status,
    retryable: error.retryable,
    fallbackSafe: false,
    providerCode: error.providerCode,
    subscriptionCode: error.subscriptionCode,
  });
}

/** Parse a `{ text, language }` transcription body (response already buffered by custody). */
export async function coreTranscriptionResult(
  response: Response,
): Promise<{ text: string; languages: string[] }> {
  if (!response.ok) {
    // The body says why: a subscription out of credit is not a broken service.
    const error = responseError(response.status, await response.json().catch(() => null));
    // Out of credit, the provider refused before hearing anything, so the
    // workspace's "try another provider" setting may send the audio on.
    // Any other refusal stays final for this audio.
    throw error.providerCode === "quota_exceeded" ? error : withoutFallback(error);
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body.text !== "string") throw withoutFallback(responseError(502));
  return {
    text: body.text,
    languages: typeof body.language === "string" && body.language ? [body.language] : [],
  };
}

/**
 * Transcription on the shared subscription core for any provider (the M3
 * Codex rule, EP-N01..N04): a sessionless `transcription` operation for the
 * authenticated caller in an explicit account/workspace context, on a shared
 * organization- or workspace-scoped connection only, under its own operation
 * lease and the per-connection refresh lease. One forced refresh and one
 * retry when the provider refuses the bearer; nothing is retried through
 * another provider once a connection was selected, unless the subscription
 * is out of credit.
 */
export async function transcribeOnSubscriptionCore(input: {
  db: Database;
  settings: Settings;
  provider: SubscriptionCoreProvider;
  fetch: SubscriptionCoreFetch;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  requestId: string;
  send: (
    token: SubscriptionCoreConnectionToken,
    fetchImpl: SubscriptionCoreFetch,
  ) => Promise<Response>;
  /** The provider refused the bearer (refresh once and retry). */
  unauthorized: (response: Response) => Promise<boolean>;
}): Promise<{ text: string; languages: string[] }> {
  await assertSubscriptionTranscriptionAllowed(input);
  const scope = {
    kind: "workspace" as const,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
  };
  const connections = subscriptionCoreOperationConnections(input.provider);
  const candidates = await connections.listSubscriptionCoreOperationCandidates(input.db, scope);
  const ran = await connections.runSubscriptionCoreOperation(
    input.db,
    input.settings,
    scope,
    {
      candidates: candidates.map((candidate) => candidate.connectionId),
      operationKind: "transcription",
      holderId: `transcription:${input.requestId}`,
      requestId: `transcription:${input.requestId}`,
      fetchImpl: input.fetch,
    },
    async ({ resolver, fetch: requestFetch, fence }) => {
      const dispatch = async (force: boolean): Promise<Response> => {
        let token: SubscriptionCoreConnectionToken;
        try {
          token = force ? await resolver.refresh() : await resolver.getToken();
        } catch {
          throw coreTranscriptionUnavailable();
        }
        // Pre-dispatch fence: the exact operation lease must still be live.
        if (!(await fence())) throw coreTranscriptionUnavailable();
        return await input.send(token, requestFetch);
      };
      let response: Response;
      try {
        response = await dispatch(false);
        if (await input.unauthorized(response)) {
          await response.arrayBuffer().catch(() => undefined);
          response = await dispatch(true);
        }
      } catch (error) {
        if (error instanceof TranscriptionServiceError) throw error;
        // A provider transport failure keeps its classification but is never
        // replayed through another provider.
        throw withoutFallback(fetchError(error));
      }
      // Keep operation custody through parsing, not just response headers.
      return await coreTranscriptionResult(response);
    },
  );
  if (ran.kind === "unavailable") throw coreTranscriptionUnavailable();
  return ran.value;
}
