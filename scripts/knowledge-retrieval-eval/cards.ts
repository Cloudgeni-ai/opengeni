export function cardEntryId(card: unknown): string {
  const record = (card ?? {}) as Record<string, unknown>;
  const id = record.id ?? record.entryId;
  return typeof id === "string" ? id : "";
}
