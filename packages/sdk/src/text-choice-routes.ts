/** The intersection of the embedded client's methods and the public projections. */
export function textChoiceRoute(method: string, segments: readonly string[]) {
  const [root, workspace, kind, id, sub, item, action] = segments;
  const n = segments.length;
  if (method === "GET" && n === 2 && root === "config" && workspace === "client") return "config";
  if (root !== "workspaces" || !workspace) return null;
  if (method === "GET" && n === 2) return "workspace";
  if (method === "GET" && n === 4 && kind === "live-events" && id === "stream")
    return "workspace-stream";
  if (kind === "model-catalog" && n === 3 && method === "GET") return "catalog";
  if (kind === "published-artifacts" && id) {
    if (method === "GET") {
      if (n === 4) return "app";
      if (n === 5 && sub === "html") return "app-html";
      if (n === 5 && sub === "content") return "app-content";
      if (n === 6 && sub === "data" && item === "syncs") return "app-syncs";
      if (sub === "files" && n === 5) return "app-files";
      if (sub === "files" && n === 6) return "app-file-url";
    }
    if (method === "POST") {
      if (n === 6 && sub === "data") {
        if (item === "query") return "app-query";
        if (item === "get") return "app-get";
        if (item === "write") return "app-write";
      }
      if (n === 7 && sub === "sql" && item === "queries") return "app-sql";
      if (n === 5 && sub === "server") return "app-server";
      if (n === 5 && sub === "notify") return "app-notify";
      if (n === 5 && sub === "files") return "app-upload";
    }
    if (method === "DELETE" && n === 6 && sub === "files") return "app-delete-file";
    return null;
  }
  if (kind === "tools" && n === 4) {
    if (method === "GET" && id === "catalog") return "app-tools";
    if (method === "POST" && ["manifest", "resolve", "invoke", "calls", "readiness"].includes(id!))
      return "app-tools";
    return null;
  }
  if (kind === "connect") {
    if (method === "GET" && n === 4) {
      if (id === "catalog") return "connect-catalog";
      if (id === "accounts") return "connect-accounts";
      if (id === "attempts") return "connect-pending";
    }
    if (id !== "attempts") return null;
    if (method === "GET" && n === 5) return "connect-attempt";
    if (method === "POST") {
      if (n === 5 && sub === "finish") return "connect-pending";
      if (n === 4 || (n === 6 && (item === "advance" || item === "cancel")))
        return "connect-attempt";
    }
    return null;
  }
  if (
    method === "DELETE" &&
    ((kind === "connections" && n === 4) ||
      (kind === "social" && id === "connections" && n === 5) ||
      (kind === "github" && id === "installations" && n === 5))
  )
    return "disconnect";
  if (kind === "interaction-events" && n === 4 && id === "stream" && method === "GET")
    return "interaction-stream";
  if (kind === "interaction-interventions") {
    if (method === "GET" && n === 3) return "interventions";
    if (method === "POST" && n === 5 && sub === "resolve") return "intervention-resolve";
  }
  if (kind === "browser-sessions") {
    if (method === "GET") {
      if (n === 3) return "browsers";
      if (n === 4) return "browser";
      if (n === 5 && sub === "clipboard") return "browser-clipboard";
      if (n === 5 && sub === "targets") return "browser-targets";
      if (n === 7 && sub === "targets" && action === "observation") return "browser-observation";
    }
    if (method === "POST") {
      if (n === 5 && sub === "attachments") return "browser-attach";
      if (n === 5 && sub === "heartbeat") return "browser-heartbeat";
      if (n === 5 && sub === "actions") return "browser-act";
      if (sub === "targets" && (n === 5 || (n === 7 && action === "select")))
        return "browser-observation";
    }
    if (method === "DELETE" && n === 6 && sub === "targets") return "browser-targets";
    return null;
  }
  if (method === "GET") {
    if (kind === "machines" && n === 3) return "machines";
    if (kind === "user-resource-authorities" && n === 3) return "machine-grants";
    if (kind === "artifacts" && id) {
      if (n === 4) return "artifact";
      if (n === 5 && sub === "content") return "artifact-content";
    }
  }
  if (kind === "files") {
    if (method === "POST" && n === 4 && id === "uploads") return "upload";
    if (method === "POST" && n === 6 && id === "uploads" && item === "complete") return "complete";
    if (method === "GET" && n === 4) return "file";
    if (method === "POST" && n === 5 && sub === "download-url") return "download";
    return null;
  }
  if (kind !== "sessions") return null;
  if (n === 3) return method === "GET" ? "list" : method === "POST" ? "create" : null;
  if (!id) return null;
  if (method === "GET") {
    if (n === 4) return "session";
    if (sub === "artifacts" && item) {
      if (n === 6) return "artifact";
      if (n === 7 && action === "content") return "artifact-content";
    }
    if (n === 5 && (sub === "lineage" || sub === "goal" || sub === "human-input-requests"))
      return sub;
    if (n === 5 && (sub === "queue" || sub === "turns" || sub === "events")) return sub;
    if (n === 5 && sub === "composer-draft") return "draft";
    if (n === 6 && sub === "events" && item === "stream") return "stream";
    if (n === 6 && sub === "tool-reviews") return "review";
    if (n === 7 && sub === "tool-reviews" && action === "details") return "details";
  }
  if (
    method === "PATCH" &&
    n === 7 &&
    sub === "mcp-servers" &&
    item &&
    action === "approval-policy"
  )
    return "approval-policy";
  if (method === "PUT" && n === 5) {
    if (sub === "visibility") return "sharing";
    if (sub === "composer-draft") return "save";
    if (sub === "attention" || sub === "pin" || sub === "archive") return "session";
  }
  if (method === "POST") {
    if (n === 6 && sub === "fs" && (item === "read" || item === "read-workspace"))
      return "file-read";
    if (n === 5 && sub === "events") return "send";
    if (n === 5 && (sub === "steer" || sub === "control" || sub === "retry")) return sub;
    if (n === 6 && sub === "composer-draft" && item === "submit") return "submit";
    if (n === 7 && sub === "queue" && ["move", "edit", "steer", "delete"].includes(action!))
      return "queue-action";
  }
  return null;
}

export type TextChoiceRoute = NonNullable<ReturnType<typeof textChoiceRoute>>;

/** The host opts in, not the client. Omitted features keep the original text-only mount. */
export const chatFeatures = {
  app: "apps",
  "app-html": "apps",
  "app-content": "apps",
  "app-tools": "apps",
  "app-syncs": "apps",
  "app-query": "apps",
  "app-get": "apps",
  "app-write": "apps",
  "app-sql": "apps",
  "app-server": "apps",
  "app-notify": "apps",
  "app-files": "apps",
  "app-file-url": "apps",
  "app-upload": "apps",
  "app-delete-file": "apps",
  artifact: "artifacts",
  "artifact-content": "artifacts",
  "file-read": "fileReads",
  machines: "machines",
  "machine-grants": "machines",
  sharing: "sharing",
  "connect-catalog": "connections",
  "connect-accounts": "connections",
  "connect-pending": "connections",
  "connect-attempt": "connections",
  disconnect: "connections",
  "interaction-stream": "browserViewer",
  interventions: "browserViewer",
  "intervention-resolve": "browserViewer",
  browsers: "browserViewer",
  browser: "browserViewer",
  "browser-clipboard": "browserViewer",
  "browser-targets": "browserViewer",
  "browser-observation": "browserViewer",
  "browser-attach": "browserViewer",
  "browser-heartbeat": "browserViewer",
  "browser-act": "browserViewer",
} as const satisfies Partial<Record<TextChoiceRoute, string>>;
export type ChatFeature = (typeof chatFeatures)[keyof typeof chatFeatures];

export function allowsChatRoute(
  route: TextChoiceRoute,
  features: readonly ChatFeature[] | undefined,
  query: URLSearchParams,
) {
  if (
    Object.hasOwn(chatFeatures, route) &&
    !features?.includes(chatFeatures[route as keyof typeof chatFeatures])
  )
    return false;
  if (route === "machine-grants")
    return (
      query.getAll("scope").length === 1 &&
      query.get("scope") === "user" &&
      query.getAll("resourceKind").length === 1 &&
      query.get("resourceKind") === "connected_machine"
    );
  if (route === "app-content" || route === "app-html")
    return query.getAll("versionId").length === 1 && Boolean(query.get("versionId"));
  return true;
}
