export function slackRowValue(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): unknown {
  return row[camelKey] ?? row[snakeKey];
}

export function slackRowString(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): string {
  const value = slackRowValue(row, camelKey, snakeKey);
  if (typeof value !== "string") throw new Error(`Slack row omitted ${snakeKey}`);
  return value;
}

export function slackRowBoolean(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): boolean {
  const value = slackRowValue(row, camelKey, snakeKey);
  if (typeof value !== "boolean") throw new Error(`Slack row malformed ${snakeKey}`);
  return value;
}

export function slackRowNullableBoolean(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): boolean | null {
  const value = slackRowValue(row, camelKey, snakeKey);
  if (value === null || value === undefined) return null;
  return slackRowBoolean(row, camelKey, snakeKey);
}

export function slackRowNullableString(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): string | null {
  const value = slackRowValue(row, camelKey, snakeKey);
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error(`Slack row malformed ${snakeKey}`);
  return value;
}

export function slackRowNumber(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): number {
  const value = slackRowValue(row, camelKey, snakeKey);
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Slack row malformed ${snakeKey}`);
  return parsed;
}

export function slackRowDate(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): Date {
  const value = slackRowValue(row, camelKey, snakeKey);
  const parsed = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(parsed.getTime())) throw new Error(`Slack row malformed ${snakeKey}`);
  return parsed;
}

export function slackRowNullableDate(
  row: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): Date | null {
  const value = slackRowValue(row, camelKey, snakeKey);
  if (value === null || value === undefined) return null;
  return slackRowDate(row, camelKey, snakeKey);
}
