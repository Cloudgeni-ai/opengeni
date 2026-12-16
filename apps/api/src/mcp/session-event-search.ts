import { z } from "zod";

/** A session_events text-search continuation. It carries the search itself, so
 * `cursor=nextCursor` alone continues it, like every other session_events
 * cursor. The inner message-search cursor still binds query and order. */
const searchCursorSchema = z
  .object({
    search: z
      .object({
        query: z.string().min(1).max(200),
        order: z.enum(["newest", "oldest"]),
        limit: z.number().int().min(1).max(50),
        inner: z.string().min(1).max(2048),
      })
      .strict(),
  })
  .strict();

export type SessionEventSearchCursor = z.infer<typeof searchCursorSchema>["search"];

export function encodeSessionEventSearchCursor(search: SessionEventSearchCursor): string {
  return Buffer.from(JSON.stringify({ search })).toString("base64url");
}

/** The search a cursor continues, or null when it is not a search cursor. */
export function decodeSessionEventSearchCursor(cursor: string): SessionEventSearchCursor | null {
  try {
    const parsed = searchCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data.search : null;
  } catch {
    return null;
  }
}
