import { adoptXaiClientVersionFloor, currentXaiClientVersion } from "./client-version";
import { readBoundedXaiErrorText } from "./errors";

const REFUSAL_MAX_BYTES = 64 * 1024;

/**
 * Send one request presenting the current Grok client version. When xAI
 * refuses that version and names a newer minimum, adopt it for the rest of
 * the process and send the request once more presenting it: the refusal is
 * definite, so nothing ran. Any other response is returned as it came, with
 * an error body already read into memory (at most 64 KB of it).
 *
 * `send` builds the whole request, including a body that can be read only
 * once, and is called again for the retry.
 */
export async function sendWithXaiClientVersion(
  send: (clientVersion: string) => Promise<Response>,
  requested?: string | null,
): Promise<Response> {
  const presented = currentXaiClientVersion(requested);
  const response = await send(presented);
  if (response.status < 400) return response;
  const text = await readBoundedXaiErrorText(response, REFUSAL_MAX_BYTES);
  if (adoptXaiClientVersionFloor(text, presented)) {
    return await send(currentXaiClientVersion(requested));
  }
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
