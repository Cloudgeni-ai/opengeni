import type { StoredApiIntegrationRevision } from "./types";

export function storedRevision(value: Record<string, unknown>): StoredApiIntegrationRevision {
  const protocol = value.protocol;
  const tools = value.tools;
  const bindings = value.bindings;
  if (
    (protocol !== "openapi" && protocol !== "graphql") ||
    typeof value.id !== "string" ||
    typeof value.definitionId !== "string" ||
    typeof value.contentSha256 !== "string" ||
    typeof value.title !== "string" ||
    !Array.isArray(tools) ||
    !bindings ||
    typeof bindings !== "object" ||
    Array.isArray(bindings)
  ) {
    throw new Error("Stored API Integration revision is invalid");
  }
  return value as StoredApiIntegrationRevision;
}

export function normalizedStrings(values: string[], limit: number): string[] {
  const normalized = [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
  if (normalized.length > limit) throw new Error(`String selection exceeds ${limit} entries`);
  return normalized;
}

export function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? normalizedStrings(
        value.filter((entry): entry is string => typeof entry === "string"),
        2_000,
      )
    : undefined;
}

export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
