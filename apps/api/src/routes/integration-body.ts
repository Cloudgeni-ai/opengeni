import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

export async function integrationBody<T extends z.ZodTypeAny>(
  c: Context,
  schema: T,
  invalidStatus: 400 | 422 = 400,
): Promise<z.output<T>> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    throw new HTTPException(invalidStatus, { message: firstIssueMessage(parsed.error.issues) });
  }
  return parsed.data;
}

/** For a union, the message from the shape the body came closest to. */
export function firstIssueMessage(issues: readonly z.core.$ZodIssue[]): string {
  const [issue] = issues;
  if (issue?.code === "invalid_union" && issue.errors.length > 0) {
    const closest = issue.errors.reduce((best, branch) =>
      branch.length > 0 && (best.length === 0 || branch.length < best.length) ? branch : best,
    );
    if (closest.length > 0) return firstIssueMessage(closest);
  }
  return issue?.message ?? "Invalid request";
}
