import type { SessionProxyContext } from "./session-proxy";
import type { ComposerDraft } from "./types";
import { parseSseStream } from "./sse";
import { projectTextChoiceEvent } from "./text-choice-event";
import type { TextChoiceRoute } from "./text-choice-routes";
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

function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid record");
  return value as Row;
}

// Selecting a scalar never implicitly admits a new nested object or array.
function pick(value: unknown, ...names: string[]): Row {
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

function records(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error("Invalid collection");
  return value.map(row);
}

function nested(value: unknown, ...keys: string[]) {
  return value == null ? value : pick(value, ...keys);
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

function strings(value: unknown) {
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
        : records(r.samples).map((s) => pick(s, "id", "title", "subtitle", "provenance")),
    changes:
      r.changes === undefined
        ? undefined
        : records(r.changes).map((c) => pick(c, "key", "label", "format", "before", "after")),
  };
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

async function failure(response: Response, headers: Headers) {
  const body = (await response.json().catch(() => null)) as Row | null;
  const error = body?.error && typeof body.error === "object" ? (body.error as Row) : body;
  const code =
    typeof error?.code === "string" && publicErrors.has(error.code) ? error.code : "request_failed";
  const message =
    code === "invalid_choice"
      ? "That option is not available."
      : "The request could not be completed.";
  return Response.json(
    {
      error: { code, message, ...(error?.outcomeUnknown === true ? { outcomeUnknown: true } : {}) },
    },
    { status: response.status, headers },
  );
}

function stream(body: ReadableStream<Uint8Array>) {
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
        const next = await events.next();
        if (next.done) return controller.close();
        const frame = next.value;
        const event = projectTextChoiceEvent(JSON.parse(frame.data));
        const covered = Number(frame.id);
        const id = Math.max(
          Number(event.coveredThrough ?? event.sequence),
          Number.isSafeInteger(covered) ? covered : 0,
        );
        controller.enqueue(
          encoder.encode(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
        );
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
  static readonly Refused = class extends Error {};
  context!: SessionProxyContext;
  private catalogRead?: Promise<TextChoiceCatalog>;

  constructor(
    private readonly hooks: TextChoices,
    readonly route: TextChoiceRoute,
    readonly segments: string[],
  ) {}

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
    return {
      ...pick(
        r,
        "id",
        "workspaceId",
        "initialMessage",
        "title",
        "titleSource",
        "description",
        "status",
        "activeTurnId",
        "initialTurnId",
        "createdAt",
        "updatedAt",
        "parentSessionId",
        "rootSessionId",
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
      choiceId: await this.choice("session", r),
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

  private async project(value: unknown) {
    const sessions = (list: unknown) => Promise.all(records(list).map((s) => this.session(s)));
    if (this.route === "events") return records(value).map(projectTextChoiceEvent);
    if (this.route === "send") return projectTextChoiceEvent(value);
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
      case "catalog":
        return this.catalog();
      case "config":
        return {
          ...pick(r, "apiContractRevision", "workspaceId", "sessionCreation", "chatConnections"),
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
          requiredHeaders: Object.fromEntries(
            Object.entries(row(r.requiredHeaders)).filter(
              ([key, v]) =>
                /^(content-type|x-ms-blob-type|x-ms-meta-sha256|x-goog-meta-sha256)$/i.test(key) &&
                typeof v === "string",
            ),
          ),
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
    if (!response.ok) return failure(response, headers);
    if (!this.context) throw new Error("No authenticated context");
    if (status === 204 || status === 205) return new Response(null, { headers, status });
    if (this.route === "stream") {
      if (
        !response.body ||
        !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")
      )
        throw new Error("Expected stream");
      headers.set("content-type", "text/event-stream");
      headers.set("cache-control", "no-cache, no-transform");
      return new Response(heartbeat(stream(response.body)), { headers, status });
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
