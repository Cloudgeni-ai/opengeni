/** Drops OData bookkeeping. */
export function withoutODataMetadata(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "@odata.context" || key === "@odata.etag") continue;
    out[key] = Array.isArray(value)
      ? value.map((item) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? withoutODataMetadata(item as Record<string, unknown>)
            : item,
        )
      : value && typeof value === "object"
        ? withoutODataMetadata(value as Record<string, unknown>)
        : value;
  }
  return out;
}
