import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ActionCatalogEntry } from "@opengeni/contracts/app-actions";
import { z } from "zod";
import type { OrganizationActionCallInput } from "../organization-mcp";

const MAX_RESPONSE_BYTES = 256 * 1024;

/** Room left for the status, truncation note and hint around a trimmed body. */
const RESULT_ENVELOPE_BYTES = 2 * 1024;

const STREAM_READ_MS = 2_000;

/** Shown when a 401 or 403 answers an external person: this app doesn't offer it. */
const EXTERNAL_PERSON_REFUSED_HINT =
  "This isn't available to this person here. Tell them plainly, without pointing them to a page.";

export async function toolResult(
  response: Response,
  entry: ActionCatalogEntry,
  query: z.infer<typeof OrganizationActionCallInput>["query"],
  options: {
    /** The caller uses Opengeni through another product: no app page to send them to. */
    externalPerson: boolean;
    /** A fixed note added to a successful result, for the caller's surface. */
    note?: string | undefined;
  },
): Promise<CallToolResult> {
  const status = response.status;
  const location = response.headers.get("location");
  if (status >= 300 && status < 400 && location) {
    await response.body?.cancel();
    return json({
      status,
      openInBrowser: location,
      hint: "Open this link in a browser to finish.",
    });
  }
  const contentType = response.headers.get("content-type") ?? "";
  const result: Record<string, unknown> = { status };
  if (/text\/event-stream/i.test(contentType)) {
    result.events = await readStream(response);
  } else {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const truncated = bytes.byteLength > MAX_RESPONSE_BYTES;
    const kept = truncated ? bytes.slice(0, MAX_RESPONSE_BYTES) : bytes;
    const trimmed =
      truncated && /json/i.test(contentType) ? wholeItemsThatFit(bytes, entry, query) : null;
    if (trimmed) {
      result.body = trimmed.body;
      result.truncated = trimmed.truncated;
      result.hint = trimmed.hint;
    } else if (/json/i.test(contentType) && !truncated) {
      result.body = JSON.parse(new TextDecoder().decode(kept) || "null");
    } else if (/^text\/|json|xml|yaml|javascript/i.test(contentType) || contentType === "") {
      result.body = new TextDecoder().decode(kept);
    } else {
      result.contentType = contentType;
      result.base64 = Buffer.from(kept).toString("base64");
    }
    if (truncated && !trimmed)
      result.truncated = { returnedBytes: MAX_RESPONSE_BYTES, totalBytes: bytes.byteLength };
  }
  if ((status === 401 || status === 403) && options.externalPerson) {
    result.hint = EXTERNAL_PERSON_REFUSED_HINT;
  } else if (
    (status === 401 || status === 403) &&
    /human|browser|cookie|same-origin/i.test(JSON.stringify(result.body ?? ""))
  ) {
    result.hint = "This action has to be done by the person in the web app in a browser.";
  }
  if (options.note && status < 400) result.note = options.note;
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    ...(status >= 400 ? { isError: true } : {}),
  };
}

type TrimmedResult = {
  body: unknown;
  truncated: Record<string, unknown>;
  hint: string;
};

/**
 * A JSON list too large for one result keeps as many whole items as fit, so
 * the body stays valid JSON, with how to fetch the rest: a top-level array,
 * or the largest array in a top-level object (`items`, `sessions`, ...).
 * Anything else, or an item larger than the whole result, gets the plain byte
 * cut instead (null).
 */
function wholeItemsThatFit(
  bytes: Uint8Array,
  entry: ActionCatalogEntry,
  query: Record<string, unknown>,
): TrimmedResult | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  const budget = MAX_RESPONSE_BYTES - RESULT_ENVELOPE_BYTES;
  let field: string | undefined;
  let items: unknown[];
  let fixedBytes = 2;
  if (Array.isArray(value)) {
    items = value;
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const arrays = Object.entries(record).filter(
      (pair): pair is [string, unknown[]] => Array.isArray(pair[1]) && pair[1].length > 0,
    );
    const largest = arrays
      .map(([name, list]) => [name, list, jsonBytes(list)] as const)
      .sort((left, right) => right[2] - left[2])[0];
    if (!largest) return null;
    [field, items] = [largest[0], largest[1]];
    fixedBytes = jsonBytes({ ...record, [field]: [] });
  } else {
    return null;
  }
  let used = fixedBytes;
  let count = 0;
  for (const item of items) {
    const size = jsonBytes(item) + (count > 0 ? 1 : 0);
    if (used + size > budget) break;
    used += size;
    count += 1;
  }
  if (count === 0 || count === items.length) return null;
  const kept = items.slice(0, count);
  return {
    body: field ? { ...(value as Record<string, unknown>), [field]: kept } : kept,
    truncated: {
      returnedItems: count,
      totalItems: items.length,
      ...(field ? { field } : {}),
      returnedBytes: used,
      totalBytes: bytes.byteLength,
    },
    hint: pagingHint(entry, query, count, items.length),
  };
}

function pagingHint(
  entry: ActionCatalogEntry,
  query: Record<string, unknown>,
  count: number,
  total: number,
): string {
  const lead = `Only the first ${count} of the ${total} items in this response fit in one result.`;
  const parameters = new Set(entry.query ?? []);
  if (parameters.has("offset")) {
    const offset = Number(query.offset ?? 0);
    const next = (Number.isSafeInteger(offset) && offset > 0 ? offset : 0) + count;
    return `${lead} Call again with query offset=${next} and limit=${count} for the next items.`;
  }
  if (parameters.has("limit")) {
    const cursor =
      parameters.has("cursor") && query.cursor !== undefined ? " and the same cursor" : "";
    return `${lead} Call again with query limit=${count}${cursor} to get pages that fit, then page on from there; a cursor in this response skips the omitted items.`;
  }
  return `${lead} This action has no paging parameters; narrow the request if it takes filters.`;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null");
}

async function readStream(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + STREAM_READ_MS;
  try {
    while (Date.now() < deadline && text.length < MAX_RESPONSE_BYTES) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(
            () => resolve({ done: true, value: undefined }),
            Math.max(0, deadline - Date.now()),
          ),
        ),
      ]);
      if (next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

export function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export function invalid(error: z.ZodError): CallToolResult {
  return failure(`Invalid input: ${z.prettifyError(error)}`);
}
