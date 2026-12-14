import { OpenGeniApiError } from "./errors";
import type { SessionProxyContext } from "./session-proxy";
import type { ToolActionReview } from "./types";

type Row = Record<string, unknown>;
type MaybePromise<T> = T | Promise<T>;
type Connection = { serverId: string; connectionId: string };
type Reference = { kind: string; id: string };
type Target = Reference & {
  domain?: string;
  parentKind?: string;
  parentId?: string;
  related?: readonly Reference[];
};
type Presentation = {
  title?: string;
  action?: string;
  target?: string;
  /** Public wording for this approval only. The current viewer's decision rights still apply. */
  review?: ToolActionReview;
  refresh?: { all?: boolean; records?: readonly string[]; jobs?: readonly Target[] };
  highlights?: readonly Target[];
  open?: Target;
  /** Inert, host-validated link. Only the sending tab or active call can act on a new event. */
  show?: { link: string; forMessage: string; onCall?: boolean };
};
type Identity = { sessionId: string; turnId: string; eventId: string; callId: string };
type ReviewProjector = (wording: ToolActionReview, saved: ToolActionReview) => Row;
type Binding = Omit<Identity, "sessionId"> & {
  connectionIndex: number;
  toolName: string;
  created: { id: string; sequence: number } | null;
};

/** Runs only on the product server, after authorization and an exact connection match. */
export type TextChoiceTools = {
  connections(context: SessionProxyContext): MaybePromise<readonly Connection[]>;
  project(
    input: Identity & {
      kind: "created" | "approval" | "output";
      connection: Readonly<Connection>;
      toolName: string;
      failed: boolean;
      output: unknown;
      /** Lazy, including for results whose call is outside the current page. */
      readArguments(): Promise<unknown>;
    },
    context: SessionProxyContext,
  ): MaybePromise<Presentation | null>;
  /** Prove from host records that this request is from the initiating device. */
  initiatedHere?(input: Identity, context: SessionProxyContext): MaybePromise<boolean>;
};

function record(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function reference(value: Reference): Reference {
  if (typeof value.kind !== "string" || typeof value.id !== "string")
    throw new Error("Invalid target");
  return { kind: value.kind, id: value.id };
}

function target(value: Target): Target {
  return {
    ...reference(value),
    ...(typeof value.domain === "string" ? { domain: value.domain } : {}),
    ...(typeof value.parentKind === "string" ? { parentKind: value.parentKind } : {}),
    ...(typeof value.parentId === "string" ? { parentId: value.parentId } : {}),
    ...(value.related ? { related: value.related.map(reference) } : {}),
  };
}

function callId(value: Row) {
  const raw = record(value.rawItem);
  return value.id ?? value.callId ?? raw.callId ?? raw.id;
}

// Shape the host's answer as strictly as the original event. A committed
// write can need invalidation even if the rest of the operation failed.
async function presentation(
  value: Presentation,
  output: boolean,
  failed: boolean,
  here: () => Promise<boolean>,
) {
  const result: Presentation = {};
  for (const key of ["title", "action", "target"] as const) {
    if (typeof value[key] === "string") result[key] = value[key];
  }
  if (output && value.refresh) {
    result.refresh = {
      all: value.refresh.all === true,
      records: (value.refresh.records ?? []).filter((key) => typeof key === "string"),
      jobs: (value.refresh.jobs ?? []).map(target),
    };
  }
  if (output && !failed) {
    if (value.highlights) result.highlights = value.highlights.map(target);
    // The server can recognize a device, not which of its tabs sent a
    // message. Never turn a tab-scoped hint into a device-wide open.
    if (value.show !== undefined) {
      const { link, forMessage, onCall } = record(value.show);
      if (
        typeof link === "string" &&
        link.trim() &&
        typeof forMessage === "string" &&
        forMessage.trim() &&
        (onCall === undefined || typeof onCall === "boolean")
      )
        result.show = { link, forMessage, ...(onCall ? { onCall: true } : {}) };
    } else if (value.open && (await here())) result.open = target(value.open);
  }
  return result;
}

// One review per distinct approval on this page, even when a pause was
// re-emitted. Never share a decision snapshot across viewers or requests.
function pageReviews({ client, request }: SessionProxyContext, path: string) {
  const reviews = new Map<string, ToolActionReview | null>();
  return async (turnId: string, id: string) => {
    const key = `${turnId}:${id}`;
    if (!reviews.has(key)) {
      const saved = await client
        .withSessionResponse("full")
        .requestJson<ToolActionReview>(
          "GET",
          `${path}/tool-reviews/${encodeURIComponent(id)}`,
          undefined,
          { expectedTurnId: turnId },
          { signal: request.signal },
        )
        .catch((error: unknown) => {
          if (error instanceof OpenGeniApiError && error.status === 404) return null;
          throw error;
        });
      reviews.set(key, saved);
    }
    return reviews.get(key);
  };
}

/** Same path for an HTTP page and an individual SSE frame. No cross-request state. */
export async function presentTextChoiceTools(
  tools: TextChoiceTools,
  context: SessionProxyContext,
  source: Row[],
  projected: Row[],
  projectReview: ReviewProjector,
) {
  const { workspaceId, client, request } = context;
  const sessionId = context.route?.sessionId;
  if (!sessionId) return;
  const selected = new Map<string, { event: Row; raw: Row }>();
  for (const [index, event] of projected.entries()) {
    if (
      event.type !== "agent.toolCall.created" &&
      event.type !== "agent.toolCall.output" &&
      event.type !== "session.requiresAction"
    )
      continue;
    if (event.workspaceId !== workspaceId || event.sessionId !== sessionId)
      throw new Error("Unexpected event scope");
    if (typeof event.id === "string" && typeof event.turnId === "string")
      selected.set(event.id, { event, raw: record(source[index]?.payload) });
  }
  if (!selected.size) return;
  const connections = (await tools.connections(context)).map(({ serverId, connectionId }) => ({
    serverId,
    connectionId,
  }));
  if (!connections.length) return;
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`;
  const savedReview = pageReviews(context, path);
  const ids = [...selected.keys()];
  for (let i = 0; i < ids.length; i += 64) {
    const bindings = await client
      .withSessionResponse("full")
      .requestJson<Binding[]>(
        "POST",
        `${path}/tool-event-bindings`,
        { eventIds: ids.slice(i, i + 64), connections },
        {},
        { signal: request.signal },
      );
    for (const binding of bindings) {
      const { eventId, callId: id, turnId, created, toolName } = binding;
      const connection = connections[binding.connectionIndex];
      const pair = selected.get(eventId);
      if (!pair || pair.event.turnId !== turnId || !connection || !id || !toolName) continue;
      const { event, raw } = pair;
      const kind =
        event.type === "session.requiresAction"
          ? "approval"
          : event.type === "agent.toolCall.output"
            ? "output"
            : "created";
      const payload = record(event.payload);
      const item = (r: Row) =>
        kind === "approval"
          ? Array.isArray(r.approvals)
            ? r.approvals.map(record).find((a) => callId(a) === id)
            : undefined
          : r;
      const original = item(raw);
      const destination = item(payload);
      if (!destination || !original || callId(destination) !== id || callId(original) !== id)
        continue;
      const identity = { sessionId, turnId, eventId, callId: id };
      const failed = payload.error === true;
      const readArguments = async () => {
        if (kind !== "output") {
          const args = original.arguments ?? record(original.rawItem).arguments;
          // A large approval can omit its inline copy. Resolve the exact
          // creation event just as on an output-only page.
          if (kind === "created" || args != null) return args;
        }
        if (!created) return undefined;
        const cached = selected.get(created.id);
        if (
          cached?.event.type === "agent.toolCall.created" &&
          cached.event.turnId === turnId &&
          callId(cached.raw) === id &&
          cached.raw.arguments !== undefined
        )
          return cached.raw.arguments;
        const [call] = await client.requestJson<Row[]>(
          "GET",
          `${path}/events`,
          undefined,
          {
            after: String(created.sequence - 1),
            limit: "1",
            mode: "forensic",
            payloadMode: "full",
          },
          { signal: request.signal },
        );
        if (
          call?.id !== created.id ||
          call.type !== "agent.toolCall.created" ||
          call.turnId !== turnId ||
          call.sessionId !== sessionId ||
          call.workspaceId !== workspaceId ||
          call.sequence !== created.sequence ||
          callId(record(call.payload)) !== id
        )
          return undefined;
        return record(call.payload).arguments;
      };
      const view = await tools.project(
        {
          ...identity,
          connection,
          toolName,
          kind,
          failed,
          output: kind === "output" ? original.output : undefined,
          readArguments,
        },
        context,
      );
      if (!view) continue;
      const fields: Row = await presentation(
        view,
        kind === "output",
        failed,
        async () => (await tools.initiatedHere?.(identity, context)) === true,
      );
      if (kind === "approval" && view.review?.id === id && !view.review.accessNeeded) {
        const saved = await savedReview(turnId, id);
        if (saved?.id === id && !saved.accessNeeded)
          fields.review = projectReview(view.review, saved);
      }
      destination.presentation = fields;
    }
  }
}
