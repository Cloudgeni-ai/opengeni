import { normalizeMessageTimeZone } from "@opengeni/contracts/message-time-zone";
import { OpenGeniApiError } from "../errors";
import type { CreateSessionRequest, FileResourceRef } from "../types";
import { reject } from "./rejections";
import type { ProxyClient, SessionProxyCreateInput, SessionProxyMessageExtras } from "./types";

const CREATE_FIELDS: ReadonlySet<string> = new Set([
  "initialMessage",
  "idempotencyKey",
  "resources",
  "startMode",
  "modelContext",
  // The tools the browser's context is for; they travel with that context.
  "modelContextTools",
  // The person's own time zone, so the agent sees their local time.
  "timeZone",
  // Packaged-app bookkeeping; see `browserCreateFields`.
  "visibility",
  "clientEventId",
  "connectionAccounts",
  "expectedNewSessionDraftRevision",
]);

export const MODEL_FIELDS = ["model", "reasoningEffort", "latencyMode"] as const;

export function createInput(
  body: Record<string, unknown> | undefined,
  modelSelection: boolean,
): SessionProxyCreateInput {
  for (const key of Object.keys(body ?? {})) {
    if (!CREATE_FIELDS.has(key) && !(modelSelection && isModelField(key))) {
      reject(
        400,
        "create_field_not_allowed",
        `The server chooses session configuration; "${key}" cannot be set from the browser.`,
      );
    }
  }
  const initialMessage = body?.initialMessage;
  const idempotencyKey = body?.idempotencyKey;
  const startMode = body?.startMode;
  if (startMode !== undefined && startMode !== "realtime") {
    reject(400, "invalid_start_mode", "startMode must be realtime when supplied.");
  }
  if (startMode === "realtime" && initialMessage !== undefined && initialMessage !== "") {
    reject(
      400,
      "initial_message_not_allowed",
      "Voice-first creation does not send an initial message.",
    );
  }
  if (startMode !== "realtime" && (typeof initialMessage !== "string" || !initialMessage.trim())) {
    reject(400, "initial_message_required", "initialMessage is required.");
  }
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !idempotencyKey)) {
    reject(400, "invalid_idempotency_key", "idempotencyKey must be a non-empty string.");
  }
  const resources = createResources(body?.resources);
  if (startMode === "realtime" && resources.length > 0) {
    reject(400, "resource_not_allowed", "Keep attachments in the draft until a message is sent.");
  }
  const policy: Pick<SessionProxyCreateInput, "model" | "reasoningEffort" | "latencyMode"> = {};
  for (const field of MODEL_FIELDS) {
    const value = body?.[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value) {
      reject(400, "invalid_model_policy", `${field} must be a non-empty string.`);
    }
    (policy as Record<string, string>)[field] = value;
  }
  return {
    initialMessage: startMode === "realtime" ? "" : (initialMessage as string),
    ...(startMode === "realtime" ? { startMode } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(resources.length > 0 ? { resources } : {}),
    ...policy,
  };
}

function isModelField(key: string): boolean {
  return (MODEL_FIELDS as readonly string[]).includes(key);
}

/** First-message attachments: file references only, nothing else on them. */
function createResources(value: unknown): FileResourceRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    reject(403, "resource_not_allowed", "Only file attachments may be added from the browser.");
  }
  return value.map((resource: unknown) => {
    const file = resource as Partial<FileResourceRef> | null;
    if (
      !file ||
      typeof file !== "object" ||
      file.kind !== "file" ||
      typeof file.fileId !== "string" ||
      !file.fileId ||
      (file.mountPath !== undefined && typeof file.mountPath !== "string")
    ) {
      reject(403, "resource_not_allowed", "Only file attachments may be added from the browser.");
    }
    return {
      kind: "file",
      fileId: file.fileId,
      ...(file.mountPath !== undefined ? { mountPath: file.mountPath } : {}),
    };
  });
}

/** Browser attachments are added; explicit browser model choices win, as for messages. */
type BrowserCreateFields = {
  modelContext?: string | undefined;
  modelContextTools?: string[] | undefined;
  timeZone?: string | undefined;
  clientEventId?: string | undefined;
  expectedNewSessionDraftRevision?: number | undefined;
};

/**
 * The browser's own context and the packaged app's create bookkeeping. Message
 * context is appended after the server's, as on follow-up messages. The app
 * also sends the id of its first message event and the revision of the
 * new-chat draft it sent, which the relay clears once the chat exists. It
 * sends `visibility` and an empty `connectionAccounts` too: the server chooses
 * both, so those are dropped, and any account selection is refused.
 */
export function browserCreateFields(
  body: Record<string, unknown> | undefined,
): BrowserCreateFields {
  const fields: BrowserCreateFields = {};
  const modelContext = body?.modelContext;
  if (modelContext !== undefined && typeof modelContext !== "string") {
    reject(400, "invalid_model_context", "modelContext must be a string.");
  }
  if (modelContext?.trim()) fields.modelContext = modelContext;
  const modelContextTools = body?.modelContextTools;
  if (
    modelContextTools !== undefined &&
    (!Array.isArray(modelContextTools) ||
      modelContextTools.some((name) => typeof name !== "string" || !name))
  ) {
    reject(400, "invalid_model_context_tools", "modelContextTools must be a list of tool names.");
  }
  if (modelContextTools?.length) fields.modelContextTools = modelContextTools as string[];
  const timeZone = normalizeMessageTimeZone(body?.timeZone);
  if (timeZone) fields.timeZone = timeZone;
  const visibility = body?.visibility;
  if (visibility !== undefined && visibility !== "workspace" && visibility !== "private") {
    reject(400, "invalid_visibility", "visibility must be workspace or private.");
  }
  const accounts = body?.connectionAccounts;
  if (accounts !== undefined && (!Array.isArray(accounts) || accounts.length > 0)) {
    reject(
      403,
      "connection_account_not_allowed",
      "The server chooses which connected accounts a chat uses.",
    );
  }
  const clientEventId = body?.clientEventId;
  if (clientEventId !== undefined) {
    if (typeof clientEventId !== "string" || !clientEventId) {
      reject(400, "invalid_client_event_id", "clientEventId must be a non-empty string.");
    }
    fields.clientEventId = clientEventId;
  }
  const revision = body?.expectedNewSessionDraftRevision;
  if (revision !== undefined) {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      reject(
        400,
        "invalid_draft_revision",
        "expectedNewSessionDraftRevision must be a non-negative integer.",
      );
    }
    fields.expectedNewSessionDraftRevision = revision;
  }
  return fields;
}

export function withBrowserCreateChoices(
  created: CreateSessionRequest,
  input: SessionProxyCreateInput,
  browser: BrowserCreateFields = {},
): CreateSessionRequest {
  const existing = created.resources ?? [];
  const attached = new Set(
    existing.flatMap((resource) => (resource.kind === "file" ? [resource.fileId] : [])),
  );
  const added = (input.resources ?? []).filter((resource) => !attached.has(resource.fileId));
  return {
    ...created,
    // Preserve browser retry identity even when a simple host hook omits it;
    // an explicit server-owned key continues to take precedence.
    ...(created.idempotencyKey === undefined && input.idempotencyKey
      ? { idempotencyKey: input.idempotencyKey }
      : {}),
    ...(input.startMode === "realtime" ? { startMode: "realtime", initialMessage: undefined } : {}),
    ...(added.length > 0 ? { resources: [...existing, ...added] } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
    ...(created.clientEventId === undefined && browser.clientEventId
      ? { clientEventId: browser.clientEventId }
      : {}),
    // The person's zone unless the host chose one for this create.
    ...(created.timeZone === undefined && browser.timeZone && input.startMode !== "realtime"
      ? { timeZone: browser.timeZone }
      : {}),
  };
}

/**
 * Clear the new-chat draft the packaged app just sent. The API can clear it
 * during create only when the create request is that draft, and the
 * `createSession` hook decides the request, so the relay clears it after the
 * chat exists: the same text-free next draft, one revision on. A draft that
 * changed meanwhile is left alone, and a failure here never fails the create.
 */
export async function clearSentNewSessionDraft(
  client: ProxyClient,
  workspaceId: string,
  revision: number,
): Promise<void> {
  try {
    const draft = await client.getNewSessionDraft(workspaceId);
    if (draft.revision !== revision) return;
    const {
      revision: _revision,
      selectionHistory: _history,
      updatedAt: _updatedAt,
      ...rest
    } = draft;
    await client.saveNewSessionDraft(workspaceId, {
      ...rest,
      text: "",
      resources: draft.resources.filter((resource) => resource.kind === "repository"),
      expectedRevision: revision,
    });
  } catch (error) {
    if (!(error instanceof OpenGeniApiError)) throw error;
  }
}

/**
 * A browser create cannot pick an organization agent (an `agent` key or id,
 * or an object with `ref`) or `agentOverrides`; the host names one from its
 * `createSession` hook. They are dropped, like a locked model. Today's agent
 * object passes through unchanged.
 */
export function withoutBrowserOrgAgent(created: Record<string, unknown>): void {
  const agent = created.agent;
  if (
    typeof agent === "string" ||
    (agent !== null &&
      typeof agent === "object" &&
      !Array.isArray(agent) &&
      Object.hasOwn(agent, "ref"))
  ) {
    delete created.agent;
  }
  delete created.agentOverrides;
}

/** Browser payloads cannot supply server-owned credential rotations. */
export function browserPayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    reject(400, "invalid_body", "A JSON object body is required.");
  }
  const input = { ...(value as Record<string, unknown>) };
  if (Object.hasOwn(input, "mcpCredentialUpdates")) {
    reject(403, "credential_update_not_allowed", "MCP credentials are server-owned.");
  }
  return input;
}

/** Browser message/draft input: no credential rotation, file resources only, optional model lock. */
export function sanitizeMessage(value: unknown, modelSelection: boolean): Record<string, unknown> {
  const input = browserPayload(value);
  if (input.resources !== undefined) {
    if (
      !Array.isArray(input.resources) ||
      input.resources.some(
        (resource) =>
          !resource ||
          typeof resource !== "object" ||
          (resource as { kind?: unknown }).kind !== "file",
      )
    ) {
      reject(403, "resource_not_allowed", "Only file attachments may be added from the browser.");
    }
  }
  if (!modelSelection) {
    for (const field of MODEL_FIELDS) delete input[field];
  }
  return input;
}

/** The browser's model context as hook input, when it sent some. */
export function withBrowserContext(context: unknown): { browserContext?: string } {
  if (context === undefined) return {};
  if (typeof context !== "string") {
    reject(400, "invalid_model_context", "modelContext must be a string.");
  }
  return context.trim() ? { browserContext: context } : {};
}

/** The browser's context is forwarded as sent (the host neither replaced nor dropped it). */
export function keepsBrowserContext(
  extras: SessionProxyMessageExtras | undefined,
  sent: string | undefined,
): boolean {
  return Boolean(sent?.trim()) && extras?.browserContext === undefined;
}

/** The browser's context as the host decided: kept (absent), replaced (a string) or dropped (`null`). */
export function decidedBrowserContext(
  extras: SessionProxyMessageExtras | undefined,
  sent: string | undefined,
): string | undefined {
  if (extras?.browserContext === undefined) return sent;
  return extras.browserContext ?? undefined;
}

export function joinContext(...parts: Array<string | undefined>): string | undefined {
  const joined = parts
    .map((part) => part?.trim())
    .filter(Boolean)
    .join("\n\n");
  return joined || undefined;
}

/** The key Opengeni accepts an action once under: `clientEventId`, else `idempotencyKey`. */
export function actionKey(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const body = value as { clientEventId?: unknown; idempotencyKey?: unknown };
  for (const key of [body.clientEventId, body.idempotencyKey]) {
    if (typeof key === "string" && key.trim()) return key.trim();
  }
  return undefined;
}

export function keyed(key: string | undefined): { clientEventId?: string } {
  return key ? { clientEventId: key } : {};
}
