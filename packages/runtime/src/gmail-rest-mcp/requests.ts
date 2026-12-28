import { boundedPageSize, optionalString } from "./arguments";
import { GmailRestProviderError } from "./errors";

export function addPagination(
  url: URL,
  args: Record<string, unknown>,
  sizeName = "maxResults",
): void {
  url.searchParams.set(sizeName, String(boundedPageSize(args.pageSize)));
  const token = optionalString(args.pageToken, "pageToken", 4096);
  if (token) url.searchParams.set("pageToken", token);
}

export function headersRecord(value: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(value).forEach((headerValue, name) => {
    out[name] = headerValue;
  });
  return out;
}

export async function boundedMap<T, R>(
  values: T[],
  concurrency: number,
  map: (value: T) => Promise<R>,
) {
  const output = new Array<R>(values.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (cursor < values.length) {
        const index = cursor++;
        output[index] = await map(values[index]!);
      }
    }),
  );
  return output;
}

/** A listed item's details, or null when it was deleted after the list was read. */
export async function unlessDeleted<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof GmailRestProviderError && error.status === 404) return null;
    throw error;
  }
}
