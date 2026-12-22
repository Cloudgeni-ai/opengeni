import type { z } from "zod";

/** A pinned proxy can be older than the API. On responses only, discard
 * additions identified by the closed contracts, including in nested objects.
 * Revalidate locally; never repeat the request or guess a union variant. */
export function readResponse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const copy = structuredClone(value);
  for (const issue of parsed.error.issues) {
    if (issue.code !== "unrecognized_keys") throw parsed.error;
    let target: unknown = copy;
    for (const key of issue.path) {
      if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) throw parsed.error;
      target = (target as Record<PropertyKey, unknown>)[key];
    }
    if (!target || typeof target !== "object" || Array.isArray(target)) throw parsed.error;
    for (const key of issue.keys) delete (target as Record<string, unknown>)[key];
  }
  return schema.parse(copy);
}
