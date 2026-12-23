import type { ChatClient, OpenGeniClient } from "@opengeni/sdk";
import type { ComposerDraft } from "@opengeni/sdk";
import type { EmbeddedSessionClientLike } from "./client";

export type ComposerDraftMapContext = {
  operation: "read" | "save" | "submit";
  workspaceId: string;
  sessionId: string;
};

export type CreateEmbeddedSessionClientOptions<Client extends ChatClient = OpenGeniClient> = {
  /**
   * Explicit host-owned method replacements. Methods inherited from `base`
   * retain `base` as their receiver; overrides retain this object as theirs.
   */
  overrides?: Partial<EmbeddedSessionClientLike<Client>> | undefined;
  /** Presentation/policy projection for every draft entering the React layer. */
  mapComposerDraft?:
    | ((draft: ComposerDraft, context: ComposerDraftMapContext) => ComposerDraft)
    | undefined;
};

const requiredMethods = [
  "getSession",
  "listEvents",
  "streamEvents",
  "getComposerDraft",
  "saveComposerDraft",
  "submitComposerDraft",
  "sendMessage",
  "steerMessage",
  "getQueue",
  "moveQueueItem",
  "editQueueItem",
  "steerQueueItem",
  "deleteQueueItem",
  "pauseSession",
  "resumeSession",
  "sendApprovalDecision",
] as const satisfies readonly (keyof EmbeddedSessionClientLike<ChatClient>)[];

/** Bound when the base or an override provides them; the session works without. */
const optionalMethods = [
  "setWorkspaceInferenceState",
  "updateSessionAttention",
  "listEventPage",
  "stopSession",
] as const satisfies readonly (keyof EmbeddedSessionClientLike<ChatClient>)[];

/**
 * Build the exact client required by `@opengeni/react/session` from a full SDK
 * client or host proxy. The constructor binds every delegated method once,
 * supports a host-owned atomic composer-submit override, and fails at creation
 * time instead of waiting for a missing method to be exercised by a hook.
 */
export function createEmbeddedSessionClient(
  base: EmbeddedSessionClientLike,
  options?: CreateEmbeddedSessionClientOptions,
): EmbeddedSessionClientLike;
export function createEmbeddedSessionClient(
  base: EmbeddedSessionClientLike<ChatClient>,
  options?: CreateEmbeddedSessionClientOptions<ChatClient>,
): EmbeddedSessionClientLike<ChatClient>;
export function createEmbeddedSessionClient(
  base: EmbeddedSessionClientLike<ChatClient>,
  options: CreateEmbeddedSessionClientOptions<ChatClient> = {},
): EmbeddedSessionClientLike<ChatClient> {
  const overrides = options.overrides ?? {};
  const client = {} as EmbeddedSessionClientLike<ChatClient>;
  for (const key of requiredMethods) {
    const override = overrides[key];
    const method = override ?? base[key];
    if (typeof method !== "function") {
      throw new TypeError(`Embedded session client method is required: ${key}`);
    }
    client[key] = method.bind(override === undefined ? base : overrides) as never;
  }

  for (const key of optionalMethods) {
    const override = overrides[key];
    const method = override ?? base[key];
    if (typeof method === "function") {
      client[key] = method.bind(override === undefined ? base : overrides) as never;
    }
  }

  const mapDraft = options.mapComposerDraft;
  if (!mapDraft) return client;

  const getComposerDraft = client.getComposerDraft;
  client.getComposerDraft = async (workspaceId, sessionId) =>
    mapDraft(await getComposerDraft(workspaceId, sessionId), {
      operation: "read",
      workspaceId,
      sessionId,
    });

  const saveComposerDraft = client.saveComposerDraft;
  client.saveComposerDraft = async (workspaceId, sessionId, request, requestOptions) =>
    mapDraft(await saveComposerDraft(workspaceId, sessionId, request, requestOptions), {
      operation: "save",
      workspaceId,
      sessionId,
    });

  const submitComposerDraft = client.submitComposerDraft;
  client.submitComposerDraft = async (workspaceId, sessionId, request) => {
    const response = await submitComposerDraft(workspaceId, sessionId, request);
    return {
      ...response,
      draft: mapDraft(response.draft, {
        operation: "submit",
        workspaceId,
        sessionId,
      }),
    };
  };

  return client;
}
