import { isNull, type SQL } from "drizzle-orm";
import * as schema from "./schema";

/**
 * The one rule for reading a file by its id. A file whose only read
 * authority is a chat (`files.read_through_session_id`, set when a recording
 * excerpt is cut) is never served by id: not by the file routes, download
 * URLs, lists, message attachments, Office copies, Knowledge sources,
 * publication, pins or Slack shares. Only that chat's retained-artifact routes
 * read it, after checking that the caller may read the chat. SQL routines use
 * the same predicate, `read_through_session_id IS NULL` (migrations 2057 and 2071).
 */
export function fileReadableById(): SQL {
  return isNull(schema.files.readThroughSessionId);
}
