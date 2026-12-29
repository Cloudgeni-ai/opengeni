import type { SessionProxyContext } from "./session-proxy";
import type { ComposerDraft, ToolActionReview } from "./types";
import { parseSseStream } from "./sse";
import { projectTextChoiceEvent, textChoiceQuestion } from "./text-choice-event";
import { presentTextChoiceTools, type TextChoiceTools } from "./text-choice-tools";
import { chatFeatures, type TextChoiceRoute } from "./text-choice-routes";
import type { textChoiceFeatures } from "./text-choice-features";
import type { SiteFrameHeaders } from "@opengeni/contracts/site-session-http";
import type { AppTools, PreparedTool } from "./text-choice-app-tools";
export { textChoiceRoute } from "./text-choice-routes";

type MaybePromise<T> = T | Promise<T>;
type Row = Record<string, unknown>;
export type TextChoiceCatalog = {
  choices: readonly { id: string; label: string; available: boolean }[];
  defaultChoiceId: string | null;
};
export type TextChoicePolicy = Pick<ComposerDraft, "model" | "reasoningEffort" | "latencyMode">;
export type TextChoiceInput = {
  action: "create" | "send" | "steer" | "retry" | "save" | "submit";
  /** Null means the caller omitted a choice. Include that fact in the receipt. */
  choiceId: string | null;
  available: boolean;
  sessionId?: string | undefined;
  operationId?: string | undefined;
  revision?: number | undefined;
  /** Parsed public body, including the event envelope, before adding server policy. */
  publicRequest: Readonly<Row>;
};
export type TextChoiceIdentity = {
  kind: "session" | "draft" | "turn";
  sessionId: string;
  turnId?: string | undefined;
  revision?: number | undefined;
  policy: TextChoicePolicy;
};
export type TextChoices = {
  /** The host creates its chats separately. Never forward session creation here. */
  existingSessionsOnly?: true | undefined;
  /** Additional chat projections. Sharing requires existingSessionsOnly. */
  features?: ReturnType<typeof textChoiceFeatures> | undefined;
  /** Public gateway tools and their result projections for embedded apps. Off by default. */
  appTools?: AppTools | undefined;
  /** Server-owned labels and client effects for verified tool connections only. */
  toolPresentation?: TextChoiceTools | undefined;
  /** IDs and selective tool names for these existing approval controls are public. */
  approvalServerIds?: readonly string[] | undefined;
  /** Additional public error codes only for beforeForwardMessage refusals. */
  admissionCodes?: readonly string[] | undefined;
  catalog(context: SessionProxyContext): MaybePromise<TextChoiceCatalog>;
  /**
   * Authorize and bind the public request to a stable policy. Null refuses;
   * inherit preserves omission. Only a matching durable receipt can authorize
   * replay of a retired choice. Never re-resolve retries using today's defaults.
   */
  resolve(
    input: TextChoiceInput,
    context: SessionProxyContext,
  ): MaybePromise<TextChoicePolicy | "inherit" | { replay: true; policy: TextChoicePolicy } | null>;
  /** Read the original public selection. Return null rather than guessing. */
  identify(input: TextChoiceIdentity, context: SessionProxyContext): MaybePromise<string | null>;
};

export function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid record");
  return value as Row;
}

// Selecting a scalar never implicitly admits a new nested object or array.
export function pick(value: unknown, ...names: string[]): Row {
  const source = row(value);
  const result: Row = {};
  for (const name of names) {
    const field = source[name];
    if (
      field === null ||
      typeof field === "string" ||
      typeof field === "number" ||
      typeof field === "boolean"
    )
      result[name] = field;
  }
  return result;
}

export function records(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error("Invalid collection");
  return value.map(row);
}

function nested(value: unknown, ...keys: string[]) {
  return value == null ? value : pick(value, ...keys);
}

/** Only the file bytes are user content. Do not forward API JSON, diagnostics or arbitrary headers. */
function artifactContent(response: Response, headers: Headers) {
  const type = response.headers.get("content-type") ?? "";
  const length = response.headers.get("content-length") ?? "";
  const range = response.headers.get("content-range");
  if (
    (response.status !== 200 && response.status !== 206) ||
    response.headers.get("accept-ranges") !== "bytes" ||
    !/^\d+$/.test(length) ||
    !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/i.test(type) ||
    (response.status === 206 ? !/^bytes \d+-\d+\/\d+$/.test(range ?? "") : range !== null)
  )
    throw new Error("Expected retained file bytes");
  headers.set("accept-ranges", "bytes");
  headers.set("content-length", length);
  headers.set("content-type", type);
  headers.set("content-disposition", "attachment");
  headers.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
  if (range) headers.set("content-range", range);
  headers.set(
    "access-control-expose-headers",
    "accept-ranges, content-range, content-length, content-type",
  );
  return new Response(response.body, { status: response.status, headers });
}

/** The signed headers a storage PUT needs (content type, Azure's blob type
 * and each provider's sha256 metadata header), and nothing else. */
function uploadHeaders(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(row(value)).filter(
      (entry): entry is [string, string] =>
        /^(content-type|x-ms-blob-type|x-ms-meta-sha256|x-goog-meta-sha256|x-amz-meta-sha256)$/i.test(
          entry[0],
        ) && typeof entry[1] === "string",
    ),
  );
}

function control(value: unknown) {
  if (!value) return value;
  const c = row(value);
  const blocker = (b: unknown) =>
    nested(b, "kind", "sessionId", "displayName", "reason", "changedAt", "revision");
  return {
    ...pick(c, "state", "controlVersion", "controlEtag", "directState", "additionalBlockerCount"),
    primaryBlocker: blocker(c.primaryBlocker),
    blockers: records(c.blockers ?? []).map(blocker),
    resumeOptions: records(c.resumeOptions ?? []).map((o) => ({
      ...pick(o, "scope", "targetId", "selectedStateAfter", "impactCopy"),
      remainingPrimaryBlocker: blocker(o.remainingPrimaryBlocker),
    })),
    override: nested(c.override, "rootSessionId", "revision"),
    settlement: nested(
      c.settlement,
      "state",
      "attemptCount",
      "interruptionPendingCount",
      "quiescencePendingCount",
    ),
    backgroundCommandSettlement: nested(c.backgroundCommandSettlement, "state", "commandCount"),
  };
}

function contents(value: Row) {
  return {
    resources: records(value.resources ?? [])
      .filter((r) => r.kind === "file")
      .map((r) => pick(r, "kind", "fileId", "mountPath")),
    annotations: records(value.annotations ?? []).map((a) => ({
      ...pick(a, "id", "quote", "note", "ordinal"),
      source: pick(
        a.source,
        "kind",
        "eventId",
        "eventType",
        "sequence",
        "turnId",
        "startOffset",
        "endOffset",
        "contextBefore",
        "contextAfter",
        "label",
      ),
    })),
  };
}

function file(value: unknown) {
  const f = row(value);
  return {
    ...pick(
      f,
      "id",
      "workspaceId",
      "scope",
      "status",
      "filename",
      "safeFilename",
      "contentType",
      "sizeBytes",
      "sha256",
      "createdAt",
      "updatedAt",
    ),
    access: nested(f.access, "visibility", "whoCanOpen"),
    pastedText: nested(f.pastedText, "lines"),
    appShot: nested(f.appShot, "app", "title", "capturedAt", "platform"),
  };
}

export function strings(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string"))
    throw new Error("Invalid list");
  return value as string[];
}

function review(r: Row) {
  // This is the server's action review, not the model's tool arguments. An
  // access upgrade needs a separate connection flow outside this text mount.
  if (r.accessNeeded) throw new Error("Access upgrade required");
  return {
    ...pick(
      r,
      "version",
      "id",
      "actionDigest",
      "revision",
      "status",
      "title",
      "toolName",
      "consequence",
      "consequenceKind",
      "selectionCount",
      "selectionKind",
      "moreFields",
      "reason",
      "reasonCode",
      "createdAt",
      "updatedAt",
      "approveLabel",
      "approveLabelCode",
      "approvedBy",
      "changedSinceRequested",
      "changeKind",
      "detailsAvailable",
      "approveOnCard",
    ),
    effects: strings(r.effects),
    availableActions: strings(r.availableActions),
    otherFields: strings(r.otherFields),
    fields: records(r.fields).map((f) =>
      pick(f, "path", "label", "key", "preview", "booleanValue", "count", "truncated", "protected"),
    ),
    samples:
      r.samples === undefined
        ? undefined
        : records(r.samples).map((s) => pick(s, "id", "title", "subtitle", "provenance", "unread")),
    ...reviewTimes(r),
    changes:
      r.changes === undefined
        ? undefined
        : records(r.changes).map((c) => pick(c, "key", "label", "format", "before", "after")),
  };
}

/** The exact moments a review's own texts name, so a card can write them in the reader's zone. */
function reviewTimes(r: Row) {
  return r.times === undefined
    ? {}
    : { times: records(r.times).map((time) => pick(time, "text", "start", "end", "zone")) };
}

// The host names the action and its subjects, not who may decide it. Never
// copy native argument previews onto a host-written card or enable drill-down
// into different fields. A host can further narrow the offered decisions.
function hostReview(wording: ToolActionReview, saved: ToolActionReview) {
  return review({
    ...wording,
    version: saved.version,
    id: saved.id,
    actionDigest: saved.actionDigest,
    revision: saved.revision,
    createdAt: saved.createdAt,
    updatedAt: saved.updatedAt,
    status: saved.status,
    approvedBy: saved.approvedBy,
    changedSinceRequested: saved.changedSinceRequested,
    consequenceKind: saved.consequenceKind ?? wording.consequenceKind,
    approveOnCard: saved.approveOnCard,
    availableActions: saved.availableActions.filter((action) =>
      wording.availableActions.includes(action),
    ),
    detailsAvailable: false,
  });
}

const publicErrors = new Set([
  "invalid_choice",
  "invalid_body",
  "body_too_large",
  "mutation_denied",
  "session_not_found",
  "route_not_allowed",
  "DRAFT_CHANGED",
  "PROMPT_CHANGED",
  "DRAFT_NOT_EMPTY",
  "QUEUE_CHANGED",
  "CONTROL_CHANGED",
  "idempotency_conflict",
  "IDEMPOTENCY_CONFLICT",
  "rate_limited",
  "upstream_unavailable",
]);

async function failure(
  response: Response,
  headers: Headers,
  admissionCodes?: readonly string[],
  route?: TextChoiceRoute,
) {
  const body = (await response.json().catch(() => null)) as Row | null;
  const error = body?.error && typeof body.error === "object" ? (body.error as Row) : body;
  const reason = (error?.details as Row | undefined)?.reason;
  if (
    route === "sharing" &&
    response.status === 409 &&
    error?.code === "conflict" &&
    typeof reason === "string" &&
    [
      "not_quiescent",
      "not_activated",
      "authority_epoch",
      "active_work",
      "stopping_active_work",
    ].includes(reason)
  ) {
    return Response.json(
      {
        error: {
          code: "conflict",
          message: "The sharing change could not be completed.",
          retryable: reason === "stopping_active_work",
          details: { reason },
        },
      },
      { status: 409, headers },
    );
  }
  const detail = (error?.details as Row | undefined)?.code;
  if (
    route === "app-tools" &&
    response.status === 409 &&
    error?.code === "conflict" &&
    error.retryable === true &&
    error.outcomeUnknown !== true &&
    (detail === "catalog_stale" || detail === "tool_definition_stale")
  ) {
    return Response.json(
      {
        error: {
          code: "conflict",
          message: "The tool changed.",
          retryable: true,
          outcomeUnknown: false,
          details: { code: detail },
        },
      },
      { status: 409, headers },
    );
  }
  const code =
    typeof error?.code === "string" &&
    (publicErrors.has(error.code) || admissionCodes?.includes(error.code))
      ? error.code
      : "request_failed";
  const message =
    code === "invalid_choice"
      ? "That option is not available."
      : "The request could not be completed.";
  const unknown =
    error?.outcomeUnknown === true ||
    (route === "app-tools" &&
      error?.outcomeUnknown !== false &&
      (response.status === 408 || response.status === 499 || response.status >= 500));
  return Response.json(
    {
      error: { code, message, ...(unknown ? { outcomeUnknown: true, retryable: false } : {}) },
    },
    { status: response.status, headers },
  );
}

function approvalPolicy(value: unknown) {
  if (typeof value === "boolean") return value;
  if (!Array.isArray(value)) throw new Error("Invalid approval policy");
  return strings(value);
}

/** Only the revision and list invalidations the embedded provider consumes. */
function workspaceHint(value: unknown, workspaceId: string): Row | null {
  const r = row(value);
  const { type, sequence } = r;
  if (type === "workspace.control.cursor" && Number.isSafeInteger(sequence))
    return { type, sequence };
  if (r.workspaceId !== workspaceId) return null;
  switch (type) {
    case "workspace.control.changed":
      return {
        ...pick(
          r,
          "type",
          "workspaceId",
          "id",
          "sequence",
          "revision",
          "scope",
          "rootSessionId",
          "action",
          "automatic",
          "occurredAt",
        ),
        reason: null,
        actor: "",
      };
    case "workspace.interaction.changed":
      return pick(r, "type", "workspaceId", "sequence", "revision", "occurredAt");
    case "workspace.sessions.changed":
      return {
        type,
        workspaceId,
        available: r.available === true,
        sessionIds: r.sessionIds === null ? null : strings(r.sessionIds),
      };
    case "workspace.drafts.changed":
      return {
        type,
        workspaceId,
        sessionIds: strings(r.sessionIds),
        newSession: r.newSession === true,
      };
    default:
      return null;
  }
}

function stream(
  body: ReadableStream<Uint8Array>,
  project: (value: unknown) => Promise<Row | null>,
  workspace: boolean,
) {
  // Cancelling an idle stream must interrupt the pending read, not queue
  // generator.return() behind it. No upstream comments, event names or errors.
  const abort = new AbortController();
  const events = parseSseStream(
    body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: abort.signal }),
  );
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const next = await events.next();
          if (next.done) return controller.close();
          const frame = next.value;
          const event = await project(JSON.parse(frame.data));
          if (!event) continue;
          // Workspace streams carry two independent cursors in the data, not a session id line.
          const covered = Number(frame.id);
          const id = workspace
            ? ""
            : `id: ${Math.max(
                Number(event.coveredThrough ?? event.sequence),
                Number.isSafeInteger(covered) ? covered : 0,
              )}\n`;
          controller.enqueue(
            encoder.encode(`${id}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
          );
          return;
        }
      } catch {
        abort.abort();
        controller.error(new Error("Conversation stream interrupted"));
      }
    },
    cancel() {
      abort.abort();
      void events.return().catch(() => undefined);
    },
  });
}

/** One instance per authenticated request. Never cache a mapping across actors. */
export class TextChoiceRequest {
  // Inferring the anonymous subclass also exports Node's stack-trace hooks to browsers.
  static readonly Refused: new () => Error = class extends Error {};
  context!: SessionProxyContext;
  frame?: SiteFrameHeaders;
  private tool: PreparedTool | undefined;
  async prepareTool(body: unknown) {
    if (!this.hooks.appTools || !this.hooks.features) return;
    this.tool = await this.hooks.features.prepareAppTool(this.hooks.appTools, this.context, body);
    return this.tool;
  }
  admissionResponse?: Response;
  private catalogRead?: Promise<TextChoiceCatalog>;

  constructor(
    private readonly hooks: TextChoices,
    readonly route: TextChoiceRoute,
    readonly segments: string[],
    private readonly authorizeSession?: (
      sessionId: string,
      context: SessionProxyContext,
    ) => MaybePromise<boolean>,
  ) {}

  private async visible(id: unknown) {
    return (
      typeof id === "string" &&
      (!this.authorizeSession ||
        id === this.context.route?.sessionId ||
        (await this.authorizeSession(id, this.context)))
    );
  }

  private async hint(value: unknown) {
    const hint = workspaceHint(value, this.context.workspaceId);
    if (!hint || !this.authorizeSession) return hint;
    if (Array.isArray(hint.sessionIds)) {
      const ids = [];
      for (const id of hint.sessionIds) if (await this.visible(id)) ids.push(id);
      if (!ids.length && !hint.newSession) return null;
      hint.sessionIds = ids;
    }
    if (hint.rootSessionId && !(await this.visible(hint.rootSessionId)))
      return { type: "workspace.control.cursor", sequence: hint.sequence };
    return hint;
  }

  private catalog() {
    return (this.catalogRead ??= Promise.resolve(this.hooks.catalog(this.context)).then(
      ({ choices, defaultChoiceId }) => {
        const ids = new Set<string>();
        const entries = choices.map(({ id, label, available }) => {
          if (
            typeof id !== "string" ||
            !id ||
            id !== id.trim() ||
            ids.has(id) ||
            typeof label !== "string" ||
            !label.trim() ||
            typeof available !== "boolean"
          )
            throw new Error("Invalid choice catalog");
          ids.add(id);
          return { id, label, available };
        });
        if (
          defaultChoiceId !== null &&
          !entries.some((c) => c.id === defaultChoiceId && c.available)
        )
          throw new Error("Invalid default choice");
        return { choices: entries, defaultChoiceId };
      },
    ));
  }

  async message(body: Row): Promise<Row> {
    const action = this.route;
    if (
      action !== "send" &&
      action !== "create" &&
      action !== "save" &&
      action !== "submit" &&
      action !== "steer" &&
      action !== "retry"
    )
      throw new TextChoiceRequest.Refused();
    if (
      action === "send" &&
      (!body.payload || typeof body.payload !== "object" || Array.isArray(body.payload))
    )
      throw new TextChoiceRequest.Refused();
    const sent = action === "send" ? row(body.payload) : body;
    for (const field of ["model", "reasoningEffort", "latencyMode", "mcpCredentialUpdates"]) {
      if (Object.hasOwn(sent, field) || Object.hasOwn(body, field))
        throw new TextChoiceRequest.Refused();
    }
    if (
      body.startMode !== undefined ||
      body.expectedNewSessionDraftRevision !== undefined ||
      (action === "send" && Object.hasOwn(body, "choiceId"))
    )
      throw new TextChoiceRequest.Refused();
    if (action === "send" && body.type !== "user.message") {
      if (
        Object.hasOwn(sent, "choiceId") ||
        (body.type !== "user.approvalDecision" && body.type !== "user.humanInputResponse")
      )
        throw new TextChoiceRequest.Refused();
      return body;
    }
    const { choiceId = null, ...message } = sent;
    if (choiceId !== null && (typeof choiceId !== "string" || !choiceId.trim()))
      throw new TextChoiceRequest.Refused();
    const key =
      action === "save"
        ? undefined
        : action === "create"
          ? (body.idempotencyKey ?? body.clientEventId)
          : body.clientEventId;
    const revision =
      action === "save"
        ? body.expectedRevision
        : action === "submit"
          ? body.expectedDraftRevision
          : undefined;
    const available =
      choiceId !== null &&
      (await this.catalog()).choices.some((c) => c.id === choiceId && c.available);
    const result = await this.hooks.resolve(
      {
        action,
        choiceId,
        available,
        sessionId: this.segments[3],
        publicRequest: body,
        operationId: typeof key === "string" ? key : undefined,
        revision: typeof revision === "number" ? revision : undefined,
      },
      this.context,
    );
    if (result === "inherit") {
      if (choiceId !== null) throw new TextChoiceRequest.Refused();
    } else {
      if (choiceId === null || !result || typeof result !== "object")
        throw new TextChoiceRequest.Refused();
      const replay = "replay" in result;
      if (replay ? result.replay !== true || typeof key !== "string" || !key.trim() : !available)
        throw new TextChoiceRequest.Refused();
      const policy = replay ? result.policy : result;
      if (!policy || typeof policy !== "object") throw new TextChoiceRequest.Refused();
      const { model, reasoningEffort, latencyMode } = policy;
      if (![model, reasoningEffort, latencyMode].every((v) => typeof v === "string" && v.trim()))
        throw new TextChoiceRequest.Refused();
      Object.assign(message, { model, reasoningEffort, latencyMode });
    }
    return action === "send" ? { ...body, payload: message } : message;
  }

  private async choice(kind: TextChoiceIdentity["kind"], r: Row) {
    const sessionId = kind === "session" ? r.id : kind === "turn" ? r.sessionId : this.segments[3];
    const { model, reasoningEffort, latencyMode } = r;
    if (
      typeof sessionId !== "string" ||
      typeof model !== "string" ||
      typeof reasoningEffort !== "string" ||
      typeof latencyMode !== "string"
    )
      return null;
    const { choices } = await this.catalog();
    if (!choices.length) return null;
    const id = await this.hooks.identify(
      {
        kind,
        sessionId,
        policy: { model, reasoningEffort, latencyMode } as TextChoicePolicy,
        turnId: kind === "turn" && typeof r.id === "string" ? r.id : undefined,
        revision: typeof r.revision === "number" ? r.revision : undefined,
      },
      this.context,
    );
    return choices.some((c) => c.id === id) ? id : null;
  }

  private async session(r: Row) {
    const enabled = this.hooks.approvalServerIds ?? [];
    const inherited = row(r.mcpApprovalPolicies ?? {});
    return {
      ...pick(
        r,
        "id",
        "workspaceId",
        "visibility",
        "initialMessage",
        "title",
        "titleSource",
        "description",
        "status",
        "activeTurnId",
        "initialTurnId",
        "createdAt",
        "updatedAt",
        "queueVersion",
        "queueHeadPosition",
        "queueTailPosition",
        "lastSequence",
        "pinned",
        "pinnedAt",
        "pinVersion",
        "unread",
        "activelyWorking",
        "attentionVersion",
        "archived",
        "archivedAt",
        "archiveVersion",
        "requiresActionSince",
      ),
      ...contents(r),
      ...(this.hooks.features?.enabled.includes("sharing") && r.tenancy
        ? {
            tenancy: {
              ...pick(r.tenancy, "visibility", "authorityEpoch", "ownedByCurrentUser"),
              fork: nested(
                row(r.tenancy).fork,
                "sourceVisibility",
                "sourceAuthorityEpoch",
                "forkedAt",
              ),
            },
          }
        : {}),
      ...(r.parentSessionId === null || (await this.visible(r.parentSessionId))
        ? { parentSessionId: r.parentSessionId }
        : {}),
      ...(r.rootSessionId === null || (await this.visible(r.rootSessionId))
        ? { rootSessionId: r.rootSessionId }
        : {}),
      choiceId: await this.choice("session", r),
      mcpServers: records(r.mcpServers ?? [])
        .filter((s) => typeof s.id === "string" && enabled.includes(s.id))
        .map((s) => ({ id: s.id, requireApproval: approvalPolicy(s.requireApproval) })),
      mcpApprovalPolicies: Object.fromEntries(
        enabled
          .filter((id) => Object.hasOwn(inherited, id))
          .map((id) => [id, approvalPolicy(inherited[id])]),
      ),
      effectiveControl: control(r.effectiveControl),
      waitingOn: nested(r.waitingOn, "source", "person", "reason", "since"),
      inputWait: nested(r.inputWait, "deadlineAt", "reason"),
    };
  }

  private async turn(r: Row) {
    // Scheduled prompts, maintenance and machine input summaries aren't
    // messages from the person chatting and may include runtime details.
    const conversational = r.source === "user" || r.source === "api";
    return {
      ...pick(
        r,
        "id",
        "sessionId",
        "workspaceId",
        "triggerEventId",
        "status",
        "source",
        "position",
        "version",
        "startedAt",
        "finishedAt",
        "createdAt",
        "updatedAt",
      ),
      // Queue recall checks who sent a message. Never include service
      // provenance, the actor's context, or personal connection details.
      ...(r.initiator && row(r.initiator).kind === "subject"
        ? { initiator: pick(r.initiator, "kind", "subjectId") }
        : {}),
      prompt: conversational && typeof r.prompt === "string" ? r.prompt : "",
      ...contents(conversational ? r : {}),
      choiceId: conversational ? await this.choice("turn", r) : null,
    };
  }

  private async draft(r: Row) {
    return {
      ...pick(r, "revision", "text", "sourceTurnId", "sourceTurnVersion", "updatedAt"),
      ...contents(r),
      followsSession: r.policyFollowsSession === true,
      choiceId: await this.choice("draft", r),
    };
  }

  private async queue(r: Row) {
    const attachment = r.pendingInputAttachment == null ? null : row(r.pendingInputAttachment);
    return {
      ...pick(r, "version", "stoppingPreviousAttempt"),
      effectiveControl: control(r.effectiveControl),
      items: await Promise.all(records(r.items).map((t) => this.turn(t))),
      pendingInputs: records(r.pendingInputs ?? []).map((p) =>
        pick(p, "id", "sessionId", "kind", "classification", "createdAt"),
      ),
      pendingInputAttachment: attachment && {
        ...pick(attachment, "turnId"),
        inputIds: strings(attachment.inputIds),
      },
    };
  }

  private event(value: unknown): Row {
    const event = projectTextChoiceEvent(value);
    const source = row(value);
    if (
      source.type === "session.mcp.approval_policy.updated" &&
      (source.turnAssociation ?? "current") === "current" &&
      source.duplicateOfEventId == null
    ) {
      const serverId = row(source.payload ?? {}).serverId;
      if (typeof serverId === "string" && this.hooks.approvalServerIds?.includes(serverId))
        return {
          ...event,
          type: source.type,
          payload: { serverId, effectiveFrom: "next_attempt" },
        };
    }
    return event;
  }

  private async events(source: Row[]) {
    const events = source.map((value) => this.event(value));
    if (this.hooks.toolPresentation)
      await presentTextChoiceTools(
        this.hooks.toolPresentation,
        this.context,
        source,
        events,
        hostReview,
      );
    return events;
  }

  private async project(value: unknown) {
    const feature = chatFeatures[this.route as keyof typeof chatFeatures];
    if (this.route === "app-tools") {
      if (!this.tool) throw new Error("Missing tool binding");
      return this.tool.project(value);
    }
    if (feature === "apps") return this.hooks.features!.projectApp(this.route, value, this.context);
    if (feature === "connections" || feature === "browserViewer") {
      return this.hooks.features!.projectChatCompanion(this.route, value, this.context, (id) =>
        this.visible(id),
      );
    }
    const sessions = async (list: unknown) => {
      const result = [];
      for (const s of records(list))
        if (await this.visible(s.id)) result.push(await this.session(s));
      return result;
    };
    if (this.route === "events") return this.events(records(value));
    if (this.route === "send") return this.event(value);
    if (this.route === "goal" && value === null) return null;
    if (this.route === "turns") return Promise.all(records(value).map((t) => this.turn(t)));
    if (this.route === "list" && Array.isArray(value)) return sessions(value);
    const r = row(value);
    const receipt = () =>
      nested(
        r.receipt,
        "id",
        "action",
        "operationKey",
        "targetSessionId",
        "targetTurnId",
        "appliedControlRevision",
        "appliedQueueVersion",
        "appliedTurnVersion",
        "appliedDraftRevision",
        "createdAt",
      );
    switch (this.route) {
      case "artifact": {
        if (r.artifactId !== this.segments.at(-1)) throw new Error("Unexpected artifact");
        if (r.available === false) return pick(r, "available", "artifactId", "reason");
        const path = `/v1/${this.segments.map(encodeURIComponent).join("/")}/content`;
        if (r.available !== true || row(r.retrieval).path !== path)
          throw new Error("Unexpected retrieval path");
        return {
          ...pick(
            r,
            "available",
            "artifactId",
            "kind",
            "contentType",
            "originalBytes",
            "sha256",
            "retainedAt",
          ),
          ...(r.dimensions ? { dimensions: pick(r.dimensions, "width", "height") } : {}),
          retention: pick(r.retention, "policy", "expiresAt"),
          retrieval: pick(r.retrieval, "method", "path", "acceptRanges", "maxRangeBytes"),
        };
      }
      case "file-read":
        return pick(
          r,
          "path",
          "encoding",
          "content",
          "sizeBytes",
          "truncated",
          "isBinary",
          "revision",
        );
      case "machines":
        return {
          ...pick(r, "activeSandboxId", "activeEpoch", "canConnectOwnMachine"),
          machines: records(r.machines).map((m) =>
            pick(
              m,
              "sandboxId",
              "enrollmentId",
              "scope",
              "generation",
              "name",
              "kind",
              "state",
              "active",
              "isSessionGroup",
              "os",
              "arch",
              "hasDisplay",
              "allowScreenControl",
              "lastSeenAt",
            ),
          ),
        };
      case "machine-grants":
        return {
          scope: "user",
          ...pick(r, "nextCursor"),
          authorities: records(r.authorities)
            .filter((a) => a.resourceKind === "connected_machine")
            .map((a) => ({
              ...pick(a, "resourceKind", "resourceId", "status"),
              grants: records(a.grants)
                .filter(
                  (g) =>
                    g.targetWorkspaceId === this.context.workspaceId &&
                    g.action === "connected_machine.use" &&
                    g.mode === "always" &&
                    g.targetSessionId === null,
                )
                .map((g) =>
                  pick(
                    g,
                    "status",
                    "mode",
                    "action",
                    "targetWorkspaceId",
                    "targetSessionId",
                    "expiresAt",
                  ),
                ),
            })),
        };
      case "sharing":
        return pick(
          r,
          "operationId",
          "eventId",
          "eventSequence",
          "visibility",
          "authorityEpoch",
          "changed",
          "replay",
          "revokedGrantCount",
        );
      case "workspace":
        return {
          id: this.context.workspaceId,
          inferenceControl: {
            ...pick(r.inferenceControl, "state", "revision", "changedAt"),
            reason: null,
            changedBy: null,
          },
        };
      case "goal":
        return pick(
          r,
          "id",
          "workspaceId",
          "sessionId",
          "status",
          "text",
          "successCriteria",
          "version",
          "objectiveRevision",
          "createdAt",
          "updatedAt",
        );
      case "human-input-requests":
        return { requests: records(r.requests).map(textChoiceQuestion).filter(Boolean) };
      case "lineage": {
        const children = async (list: unknown): Promise<Row[]> => {
          const result: Row[] = [];
          for (const item of records(list)) {
            const session = row(item.session);
            if (await this.visible(session.id))
              result.push({
                session: await this.session(session),
                children: await children(item.children),
              });
          }
          return result;
        };
        return {
          ...pick(
            r,
            "truncated",
            "sessionHasSchedules",
            "sessionHasUpcomingSchedules",
            "sessionWaitingForEvents",
          ),
          ancestors: await sessions(r.ancestors),
          children: await children(r.children),
        };
      }
      case "approval-policy": {
        const { id, requireApproval, source } = row(r.server);
        if (id !== this.segments[5] || r.effectiveFrom !== "next_attempt")
          throw new Error("Unexpected approval target");
        return {
          server: {
            id,
            requireApproval: approvalPolicy(requireApproval),
            ...(source === "workspace" ? { source } : {}),
          },
          effectiveFrom: r.effectiveFrom,
        };
      }
      case "catalog":
        return this.catalog();
      case "config":
        return {
          ...pick(r, "apiContractRevision", "workspaceId", "sessionCreation", "chatConnections"),
          ...(this.hooks.existingSessionsOnly
            ? { sessionCreation: false, chatConnections: false }
            : {}),
          ...(this.hooks.features?.enabled.includes("apps") ? { appPreviews: true } : {}),
          ...(this.hooks.features?.enabled.includes("fileReads") ? { sandboxFiles: true } : {}),
          fileUploads: nested(r.fileUploads, "enabled", "maxSizeBytes"),
          ...(await this.catalog()),
        };
      case "list":
        return {
          ...pick(
            r,
            "nextCursor",
            "pinnedTruncated",
            "filtersApplied",
            "sortBy",
            "archiveStatus",
            "sessionIdsApplied",
            "mineOnly",
            "needsYouOnly",
            "contentArchivedOnly",
            "projection",
          ),
          pinned: await sessions(r.pinned),
          sessions: await sessions(r.sessions),
        };
      case "create":
      case "session":
        return this.session(r);
      case "save":
      case "draft":
        return this.draft(r);
      case "queue":
        return this.queue(r);
      case "queue-action":
        return {
          receipt: receipt(),
          snapshot: await this.queue(row(r.snapshot)),
          ...(r.draft ? { draft: await this.draft(row(r.draft)) } : {}),
        };
      case "submit":
      case "steer":
        return {
          ...pick(r, "routing", "interruptionCount", "waitsForMachineOwner", "replay"),
          accepted: projectTextChoiceEvent(r.accepted),
          turn: await this.turn(row(r.turn)),
          receipt: receipt(),
          ...(r.draft ? { draft: await this.draft(row(r.draft)) } : {}),
        };
      case "control":
        return {
          ...pick(
            r,
            "interruptionCount",
            "wakeCount",
            "cancelledSessionCount",
            "cancelledTurnCount",
          ),
          receipt: receipt(),
          effectiveControl: control(r.effectiveControl),
        };
      case "retry":
        return pick(r, "outcome", "turnId", "failureEventId");
      case "file":
        return file(r);
      case "complete":
        return { file: file(r.file) };
      case "upload":
        return {
          ...pick(r, "fileId", "uploadId", "putUrl", "expiresAt", "maxSizeBytes"),
          access: nested(r.access, "visibility", "whoCanOpen"),
          requiredHeaders: uploadHeaders(r.requiredHeaders),
          // A large file uploaded in parts: every part's byte range and its
          // own signed PUT, without which the client could only send one PUT.
          ...(r.parts === undefined
            ? {}
            : {
                parts: records(r.parts).map((part) => ({
                  ...pick(part, "partNumber", "offset", "sizeBytes", "url"),
                  requiredHeaders: uploadHeaders(part.requiredHeaders),
                })),
              }),
        };
      case "download":
        return pick(r, "url", "expiresAt");
      case "review":
        return review(r);
      case "details":
        return {
          ...pick(r, "version", "id", "actionDigest", "path", "total", "nextOffset"),
          items: records(r.items).map((i) =>
            pick(i, "label", "value", "detail", "path", "truncated"),
          ),
          ...reviewTimes(r),
        };
      default:
        throw new Error("Unsupported response");
    }
  }

  async response(
    response: Response,
    heartbeat: (body: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>,
  ) {
    const headers = new Headers({
      "cache-control": "no-store",
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    });
    const { status } = response;
    if (!response.ok)
      return failure(
        response,
        headers,
        response === this.admissionResponse ? this.hooks.admissionCodes : undefined,
        this.route,
      );
    if (!this.context) throw new Error("No authenticated context");
    if (this.route === "app-html") {
      if (
        status !== 200 ||
        !/^text\/html(?:;\s*charset=utf-8)?$/i.test(response.headers.get("content-type") ?? "")
      )
        throw new Error("Expected app HTML");
      headers.set("content-type", "text/html; charset=utf-8");
      headers.set("content-disposition", "attachment");
      headers.set("cross-origin-resource-policy", "same-origin");
      return new Response(response.body, { headers });
    }
    if (this.route === "artifact-content") return artifactContent(response, headers);
    if (status === 204 || status === 205) return new Response(null, { headers, status });
    if (
      this.route === "stream" ||
      this.route === "workspace-stream" ||
      this.route === "interaction-stream"
    ) {
      if (
        !response.body ||
        !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")
      )
        throw new Error("Expected stream");
      headers.set("content-type", "text/event-stream");
      headers.set("cache-control", "no-cache, no-transform");
      const workspace = this.route !== "stream";
      const projected = stream(
        response.body,
        async (data) => {
          if (!workspace) return (await this.events([row(data)]))[0]!;
          if (
            this.route === "interaction-stream" &&
            row(data).type !== "workspace.interaction.changed"
          )
            return null;
          return this.hint(data);
        },
        workspace,
      );
      return new Response(heartbeat(projected), { headers, status });
    }
    const json = JSON.stringify(await this.project(await response.json()));
    headers.set("content-type", "application/json; charset=utf-8");
    const exposed: string[] = [];
    for (const suffix of [
      "session-sequence",
      "conversation-filter",
      "covered-first",
      "covered-last",
      "event-direction",
      "event-mode",
      "has-more",
      "next-after",
      "next-before",
      "page-max-bytes",
      "page-truncated",
      "payload-mode",
      "truncated-by",
    ]) {
      const name = `x-opengeni-${suffix}`;
      const v = response.headers.get(name);
      if (
        v !== null &&
        /^(?:\d+|true|false|before|after|monitoring|forensic|none|summary|full|http_bytes|bytes|count)$/.test(
          v,
        )
      ) {
        headers.set(name, v);
        exposed.push(name);
      }
    }
    if (this.route === "events") {
      headers.set("x-opengeni-forensic-exact", "false");
      headers.set("x-opengeni-page-bytes", String(new TextEncoder().encode(json).length));
      exposed.push("x-opengeni-forensic-exact", "x-opengeni-page-bytes");
    }
    headers.set("access-control-expose-headers", exposed.join(", "));
    return new Response(json, { headers, status });
  }
}
