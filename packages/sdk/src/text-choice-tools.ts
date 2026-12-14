import type { SessionProxyContext } from "./session-proxy";

type Row = Record<string, unknown>;
type MaybePromise<T> = T | Promise<T>;
type Connection = { serverId: string; connectionId: string };
type Target = { kind: string; id: string; parentId?: string };
type Presentation = {
  title?: string;
  action?: string;
  target?: string;
  refresh?: { all?: boolean; records?: readonly string[]; jobs?: readonly Target[] };
  highlights?: readonly Target[];
  open?: Target;
};
type Identity = { sessionId: string; turnId: string; eventId: string; callId: string };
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

function target(value: Target): Target {
  if (typeof value.kind !== "string" || typeof value.id !== "string")
    throw new Error("Invalid target");
  return {
    kind: value.kind,
    id: value.id,
    ...(typeof value.parentId === "string" ? { parentId: value.parentId } : {}),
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
    if (value.open && (await here())) result.open = target(value.open);
  }
  return result;
}

/** Same path for an HTTP page and an individual SSE frame. No cross-request state. */
export async function presentTextChoiceTools(
  tools: TextChoiceTools,
  context: SessionProxyContext,
  source: Row[],
  projected: Row[],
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
      if (view)
        destination.presentation = await presentation(
          view,
          kind === "output",
          failed,
          async () => (await tools.initiatedHere?.(identity, context)) === true,
        );
    }
  }
}
