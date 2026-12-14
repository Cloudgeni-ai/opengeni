import type { FetchLike } from "./client";
import type { TextChoiceCatalog } from "./text-choices";
import { textChoiceRoute, type TextChoiceRoute } from "./text-choice-routes";
import type { WorkspaceModelCatalogModel } from "./types";

type Row = Record<string, unknown>;

// These are local values for the existing composer's one-option controls.
// Neither value is sent to the host or used to make a routing decision.
const local = { reasoningEffort: "low", latencyMode: "standard" } as const;

function encodeMessage(r: Row) {
  const { model, reasoningEffort: _effort, latencyMode: _speed, ...body } = r;
  if (model !== undefined && typeof model !== "string") throw new TypeError("Invalid selection");
  return model ? { ...body, choiceId: model } : body;
}

function encodeBody(route: TextChoiceRoute, r: Row) {
  if (route === "send" && r.type === "user.message")
    return { ...r, payload: encodeMessage(r.payload as Row) };
  if (
    route === "save" ||
    route === "submit" ||
    route === "create" ||
    route === "retry" ||
    route === "steer"
  )
    return encodeMessage(r);
  return r;
}

function catalog({ choices, defaultChoiceId }: TextChoiceCatalog) {
  const models: WorkspaceModelCatalogModel[] = choices.map(({ id, label, available }) => ({
    id,
    label,
    provider: "",
    providerLabel: "",
    api: "chat",
    availability: {
      status: available ? "available" : "unavailable",
      selectable: available,
      reason: null,
      checkedAt: null,
    },
    // The picker omits rows without credentials. Retired options must still
    // have a name in history; availability alone decides selectability.
    credentialReadiness: { status: "ready", reason: null, basis: "configuration", checkedAt: null },
  }));
  return {
    models,
    ...(defaultChoiceId
      ? {
          defaultSelection: {
            model: defaultChoiceId,
            reasoningEffort: local.reasoningEffort,
            source: "workspace",
          },
        }
      : {}),
  };
}

const selected = (r: Row) => ({ ...r, model: r.choiceId ?? "", ...local });
const server = (r: Row) => ({
  ...r,
  name: null,
  url: "",
  headerNames: [],
  credentialVersion: 0,
  connectionRef: null,
});
const session = (r: Row) => ({
  ...selected(r),
  metadata: {},
  tools: [],
  skills: [],
  mcpServers: ((r.mcpServers ?? []) as Row[]).map(server),
  firstPartyMcpTools: [],
});
function lineageNode(r: Row): Row {
  return { session: session(r.session as Row), children: (r.children as Row[]).map(lineageNode) };
}
const turn = (r: Row) => ({ ...selected(r), metadata: {}, tools: [], lineage: {} });
const draft = (r: Row) => ({ ...selected(r), policyFollowsSession: r.followsSession });
const queue = (r: Row) => ({
  ...r,
  items: (r.items as Row[]).map(turn),
  pendingInputs: (r.pendingInputs as Row[]).map((input) => ({
    ...input,
    summary: "",
    sourceId: "",
  })),
  activePersonalConnections: [],
});

function decode(route: TextChoiceRoute, value: unknown) {
  const r = value as Row;
  switch (route) {
    case "workspace":
      return { ...r, settings: {} };
    case "approval-policy": {
      const target = r.server as Row;
      return { ...r, server: target.source === "workspace" ? target : server(target) };
    }
    case "lineage":
      return {
        ...r,
        ancestors: (r.ancestors as Row[]).map(session),
        children: (r.children as Row[]).map(lineageNode),
      };
    case "catalog":
      return catalog(r as TextChoiceCatalog);
    case "config": {
      const { models } = catalog(r as TextChoiceCatalog);
      return {
        ...r,
        models,
        defaultModel: r.defaultChoiceId ?? "",
        allowedModels: models.filter((m) => m.availability.selectable).map((m) => m.id),
        defaultReasoningEffort: local.reasoningEffort,
        allowedReasoningEfforts: [local.reasoningEffort],
        modelSelection: models.length > 0,
        mcpServers: [],
        sandboxFiles: false,
        artifacts: false,
        realtimeVoice: false,
      };
    }
    case "list":
      return Array.isArray(value)
        ? value.map(session)
        : {
            ...r,
            pinned: (r.pinned as Row[]).map(session),
            sessions: (r.sessions as Row[]).map(session),
          };
    case "session":
    case "create":
      return session(r);
    case "turns":
      return (value as Row[]).map(turn);
    case "draft":
    case "save":
      return draft(r);
    case "queue":
      return queue(r);
    case "queue-action":
      return {
        ...r,
        snapshot: queue(r.snapshot as Row),
        ...(r.draft ? { draft: draft(r.draft as Row) } : {}),
      };
    case "steer":
    case "submit":
      return {
        ...r,
        turn: turn(r.turn as Row),
        ...(r.draft ? { draft: draft(r.draft as Row) } : {}),
      };
    default:
      return value;
  }
}

/**
 * Fetch adapter for an OpenGeniBrowserClient with a textChoices relay. Pass
 * the same baseUrl to both. The public choice id occupies the composer's model
 * slot only in memory. The server, not this adapter, owns the public boundary.
 */
export function createTextChoiceFetch(options: {
  baseUrl: string;
  fetch?: FetchLike | undefined;
}): FetchLike {
  const prefix = `${options.baseUrl.replace(/\/+$/, "")}/v1/`;
  const send: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    // An SDK upload PUT goes to the signed storage URL, never to the relay.
    if (method === "PUT" && init?.credentials === "omit" && !url.startsWith(prefix))
      return send(input, init);
    if (!url.startsWith(prefix) || (typeof input !== "string" && !(input instanceof URL)))
      throw new TypeError("Expected an SDK text request");
    const path = url.slice(prefix.length);
    const route = textChoiceRoute(method, path.split("?")[0]!.split("/").map(decodeURIComponent));
    if (!route) throw new TypeError("Unsupported text conversation route");
    if (init?.body != null && typeof init.body !== "string")
      throw new TypeError("Expected a JSON request");
    const response = await send(
      `${prefix}text-choices/${path}`,
      init?.body
        ? { ...init, body: JSON.stringify(encodeBody(route, JSON.parse(init.body))) }
        : init,
    );
    if (
      !response.ok ||
      response.status === 204 ||
      response.status === 205 ||
      route === "stream" ||
      route === "workspace-stream" ||
      route === "events" ||
      route === "send"
    )
      return response;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(decode(route, await response.json())), {
      status: response.status,
      headers,
    });
  };
}
