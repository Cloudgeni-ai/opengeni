export async function defaultWorkspace(apiUrl: string): Promise<string> {
  const response = await fetch(new URL("/v1/access/me", apiUrl));
  if (!response.ok) throw new Error(`access discovery returned ${response.status}`);
  const value = (await response.json()) as { defaultWorkspaceId?: unknown };
  if (typeof value.defaultWorkspaceId !== "string" || !value.defaultWorkspaceId) {
    throw new Error("access discovery did not return a default workspace");
  }
  return value.defaultWorkspaceId;
}
