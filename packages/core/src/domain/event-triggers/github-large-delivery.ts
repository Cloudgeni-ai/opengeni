import {
  githubDeliveryInstallationId,
  githubDeliveryRepositoryId,
  readGitHubPayload,
} from "./github-events";
import { WebhookBodyError } from "./webhook-adapters";

/**
 * GitHub sends deliveries of up to 25 MB, nearly all of it objects and text
 * Opengeni never reads. A large delivery is therefore cut down to the fields
 * that are read before anything is kept, once for all workspaces: a valid,
 * smaller GitHub payload that reads, queues and replays like the original.
 *
 * The fields aren't listed here. The real readers run over the payload and
 * what they touch is what is kept, so a field a reader starts to use is kept
 * from then on.
 */

type Json = Record<string, unknown>;

/**
 * Longest `body` (a comment, review, description or release's notes) kept, in
 * UTF-16 units. GitHub limits a comment to 262,144 bytes at most, so it is
 * never cut and a mention in it is always seen.
 */
const BODY_MAX_LENGTH = 262_144;

/**
 * Longest other text kept. Names, titles, refs and URLs are far shorter. Of a
 * commit message, which can be megabytes, only the start is read.
 */
const TEXT_MAX_LENGTH = 4_096;

/** What was read of one object or array: each key's value, or what was read of it. */
type Touched = Map<string, unknown>;

/** Stands for an array element nothing read. */
const UNREAD_ELEMENT = 0;

function cutText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  // Never half of a surrogate pair at the cut.
  return value.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/u, "");
}

class Recorded {
  readonly touched: Touched = new Map();
  readonly view: object;

  constructor(readonly target: object) {
    const { touched } = this;
    const array = Array.isArray(target);
    this.view = new Proxy(target, {
      get(found, key) {
        const value: unknown = Reflect.get(found, key);
        // Methods and an array's length aren't fields.
        if (typeof key === "symbol" || !Object.hasOwn(found, key)) return value;
        if (array && key === "length") return value;
        const seen = touched.get(key);
        if (seen !== undefined) return seen instanceof Recorded ? seen.view : seen;
        const kept =
          typeof value === "string"
            ? cutText(value, key === "body" ? BODY_MAX_LENGTH : TEXT_MAX_LENGTH)
            : value !== null && typeof value === "object"
              ? new Recorded(value)
              : value;
        touched.set(key, kept);
        return kept instanceof Recorded ? kept.view : kept;
      },
    });
  }

  /** The value with only what was read; an array keeps its length and positions. */
  kept(): unknown {
    const value = (entry: unknown) => (entry instanceof Recorded ? entry.kept() : entry);
    if (Array.isArray(this.target)) {
      return Array.from(this.target, (_, index) => {
        const key = String(index);
        return this.touched.has(key) ? value(this.touched.get(key)) : UNREAD_ELEMENT;
      });
    }
    return Object.fromEntries([...this.touched].map(([key, entry]) => [key, value(entry)]));
  }
}

/** What acting on the App's installation and repository events reads (VerifiedGitHubDelivery). */
function readInstallationChange(payload: Json): void {
  void payload.action;
  const removed = payload.repositories_removed;
  if (!Array.isArray(removed)) return;
  for (const repository of removed) {
    if (repository && typeof repository === "object") void (repository as Json).id;
  }
}

/** The payload with only the fields Opengeni reads. Reducing it again changes nothing. */
export function reduceGitHubPayload(headers: Headers, payload: Json): Json {
  const recorded = new Recorded(payload);
  const view = recorded.view as Json;
  githubDeliveryInstallationId(view);
  githubDeliveryRepositoryId(view);
  readInstallationChange(view);
  try {
    // Without own logins the reader looks at everything it could need to tell
    // who acted and whether a comment mentions the App.
    readGitHubPayload({
      headers,
      payload: () => view,
      receivedAt: new Date(0),
      ownLogins: new Set(),
    });
  } catch (error) {
    // It has no event to read, and fails the same way from the reduced payload.
    if (!(error instanceof WebhookBodyError)) throw error;
  }
  return recorded.kept() as Json;
}
