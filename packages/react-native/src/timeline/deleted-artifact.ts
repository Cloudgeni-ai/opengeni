/** The API's typed answer for a file that is gone; any other failure can be tried again. */
export function isDeletedArtifactError(error: unknown): boolean {
  const { status, body } = (error ?? {}) as { status?: unknown; body?: unknown };
  if (status !== 404 || typeof body !== "string") return false;
  try {
    return (JSON.parse(body) as { reason?: unknown } | null)?.reason === "deleted";
  } catch {
    return false;
  }
}
