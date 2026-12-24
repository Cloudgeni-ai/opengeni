export type ResourceScope = "organization" | "workspace" | "user";

export function resourceScopeLabel(scope: ResourceScope): string {
  return scope === "user" ? "Only me" : scope === "organization" ? "Organization" : "Workspace";
}
