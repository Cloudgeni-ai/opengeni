import type { FetchLike } from "./client";
import type { TextChoiceCatalog } from "./text-choices";
import { textChoiceRoute, type TextChoiceRoute } from "./text-choice-routes";
import type { LatencyMode, WorkspaceModelCatalogModel } from "./types";

type Row = Record<string, unknown>;

// These are local display values, never sent to the host.
const local = { reasoningEffort: "low", latencyMode: "standard" } as const;

type SpeedChoice = {
  /** Plain choice in the picker, or null for a speed-only edit on the implicit default. */
  levelId: string | null;
  /** Distinct public choice, authorized and identified exactly as any other. */
  choiceId: string;
  speed: Exclude<LatencyMode, "standard">;
};

// A choice is always one public ID on the wire. Keep the mapping independent
// of catalog fetches: reopen, offline resend and retry can all precede a read.
function speedIndex(input: readonly SpeedChoice[]) {
  const variants = new Map<string, SpeedChoice>();
  const levels = new Map<string | null, Map<string, SpeedChoice>>();
  for (const { levelId, choiceId, speed } of input) {
    const speeds = levels.get(levelId) ?? new Map<string, SpeedChoice>();
    if (
      (levelId !== null && (!levelId || levelId.trim() !== levelId || variants.has(levelId))) ||
      !choiceId ||
      choiceId.trim() !== choiceId ||
      levelId === choiceId ||
      !["priority", "fast", "ultrafast"].includes(speed) ||
      variants.has(choiceId) ||
      levels.has(choiceId) ||
      speeds.has(speed)
    )
      throw new TypeError("Invalid speed choices");
    const variant = { levelId, choiceId, speed };
    variants.set(choiceId, variant);
    speeds.set(speed, variant);
    levels.set(levelId, speeds);
  }
  return { variants, levels };
}
type Speeds = ReturnType<typeof speedIndex>;

function encodeMessage(r: Row, speeds: Speeds) {
  const { model, reasoningEffort: _effort, latencyMode, ...body } = r;
  if (model !== undefined && typeof model !== "string") throw new TypeError("Invalid selection");
  if (speeds.variants.size && latencyMode !== undefined && latencyMode !== "standard") {
    const id =
      typeof latencyMode === "string" &&
      speeds.levels.get(model || null)?.get(latencyMode)?.choiceId;
    if (!id) throw new TypeError("Expected a speed choice for this level");
    return { ...body, choiceId: id };
  }
  return model ? { ...body, choiceId: model } : body;
}

function encodeBody(route: TextChoiceRoute, r: Row, speeds: Speeds) {
  if (route === "send" && r.type === "user.message")
    return { ...r, payload: encodeMessage(r.payload as Row, speeds) };
  if (
    route === "save" ||
    route === "submit" ||
    route === "create" ||
    route === "retry" ||
    route === "steer"
  )
    return encodeMessage(r, speeds);
  return r;
}

function catalog({ choices, defaultChoiceId }: TextChoiceCatalog, speeds: Speeds) {
  const availableIds = new Set(choices.filter((c) => c.available).map((c) => c.id));
  const modes = (id: string): LatencyMode[] => {
    const offered: LatencyMode[] = ["standard"];
    for (const variant of speeds.levels.get(id)?.values() ?? []) {
      if (availableIds.has(variant.choiceId)) offered.push(variant.speed);
    }
    return offered;
  };
  if (defaultChoiceId && speeds.variants.has(defaultChoiceId))
    throw new TypeError("Expected a level as the default choice");
  const models: WorkspaceModelCatalogModel[] = choices
    .filter((c) => !speeds.variants.has(c.id))
    .map(({ id, label, available }) => ({
      id,
      label,
      ...(speeds.levels.has(id) ? { choiceSpeeds: modes(id) } : {}),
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
      credentialReadiness: {
        status: "ready",
        reason: null,
        basis: "configuration",
        checkedAt: null,
      },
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

const server = (r: Row) => ({
  ...r,
  name: null,
  url: "",
  headerNames: [],
  credentialVersion: 0,
  connectionRef: null,
});
function decoder(speeds: Speeds) {
  const selected = (r: Row) => {
    const variant = typeof r.choiceId === "string" ? speeds.variants.get(r.choiceId) : undefined;
    return {
      ...r,
      model: variant ? (variant.levelId ?? "") : (r.choiceId ?? ""),
      reasoningEffort: local.reasoningEffort,
      latencyMode: variant?.speed ?? local.latencyMode,
    };
  };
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

  return function decode(route: TextChoiceRoute, value: unknown) {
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
        return catalog(r as TextChoiceCatalog, speeds);
      case "config": {
        const { models, defaultSelection } = catalog(r as TextChoiceCatalog, speeds);
        const { appPreviews, ...config } = r;
        return {
          ...config,
          models,
          defaultModel: defaultSelection?.model ?? "",
          allowedModels: models.filter((m) => m.availability.selectable).map((m) => m.id),
          defaultReasoningEffort: local.reasoningEffort,
          allowedReasoningEfforts: [local.reasoningEffort],
          modelSelection: models.length > 0,
          mcpServers: [],
          sandboxFiles: config.sandboxFiles === true,
          // The stock conversation offers inline previews unless explicitly
          // disabled. Never supply the live editor's socket or cache identity.
          ...(appPreviews === true ? {} : { artifacts: false }),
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
  };
}

/**
 * Fetch adapter for an OpenGeniBrowserClient with a textChoices relay. Pass
 * the same baseUrl to both. The public choice id occupies the composer's model
 * slot only in memory. The server, not this adapter, owns the public boundary.
 */
export function createTextChoiceFetch(options: {
  baseUrl: string;
  fetch?: FetchLike | undefined;
  /** Group public choices as speeds of one level. Keep retired IDs for history and retries. */
  speedChoices?: readonly SpeedChoice[] | undefined;
}): FetchLike {
  const speeds = speedIndex(options.speedChoices ?? []);
  const decode = decoder(speeds);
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
    if (route !== "app-upload" && init?.body != null && typeof init.body !== "string")
      throw new TypeError("Expected a JSON request");
    const response = await send(
      `${prefix}text-choices/${path}`,
      typeof init?.body === "string" && init.body && route !== "app-upload"
        ? { ...init, body: JSON.stringify(encodeBody(route, JSON.parse(init.body), speeds)) }
        : init,
    );
    if (
      !response.ok ||
      response.status === 204 ||
      response.status === 205 ||
      route === "artifact-content" ||
      route === "app-html" ||
      route === "interaction-stream" ||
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
