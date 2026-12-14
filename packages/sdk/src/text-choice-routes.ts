/** The intersection of the embedded text client's methods and the public projections. */
export function textChoiceRoute(method: string, segments: readonly string[]) {
  const [root, workspace, kind, id, sub, item, action] = segments;
  const n = segments.length;
  if (method === "GET" && n === 2 && root === "config" && workspace === "client") return "config";
  if (root !== "workspaces" || !workspace) return null;
  if (method === "GET" && n === 2) return "workspace";
  if (method === "GET" && n === 4 && kind === "live-events" && id === "stream")
    return "workspace-stream";
  if (kind === "model-catalog" && n === 3 && method === "GET") return "catalog";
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
    if (sub === "composer-draft") return "save";
    if (sub === "attention" || sub === "pin" || sub === "archive") return "session";
  }
  if (method === "POST") {
    if (n === 5 && sub === "events") return "send";
    if (n === 5 && (sub === "steer" || sub === "control" || sub === "retry")) return sub;
    if (n === 6 && sub === "composer-draft" && item === "submit") return "submit";
    if (n === 7 && sub === "queue" && ["move", "edit", "steer", "delete"].includes(action!))
      return "queue-action";
  }
  return null;
}

export type TextChoiceRoute = NonNullable<ReturnType<typeof textChoiceRoute>>;
