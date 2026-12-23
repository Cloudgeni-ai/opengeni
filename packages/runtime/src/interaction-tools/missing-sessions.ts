import type { InteractionPlacement } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import { type InteractionToolContext, onCurrentPlacement } from "./context";

/** An explicit session id that names no session is nearly always mistyped
 * or partly copied: list the open sessions of that kind this chat may use. */
export async function explainMissingSession(
  tools: InteractionToolContext,
  error: unknown,
  kind: InteractionSessionKind,
  requestedId: string | undefined,
  use: MissingSessionUse = "current",
): Promise<unknown> {
  if (requestedId === undefined || !isMissingSessionError(error, kind)) return error;
  const open = await ownOpenSessions(tools, kind).catch(() => null);
  return open === null ? error : missingSessionError(error, kind, open, use, requestedId);
}

/** Run a call that names a session directly, answering a missing id with
 * the open sessions of that kind this chat may use. */
export async function withSessionHint<T>(
  tools: InteractionToolContext,
  kind: InteractionSessionKind,
  requestedId: string | undefined,
  use: MissingSessionUse,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw await explainMissingSession(tools, error, kind, requestedId, use);
  }
}

/** This chat's open sessions of one kind on its current placement, most
 * recently used first: the ones browser and computer tools reuse. */
async function ownOpenSessions(
  tools: InteractionToolContext,
  kind: InteractionSessionKind,
): Promise<Array<{ id: string; name: string }>> {
  const listed =
    kind === "BrowserSession"
      ? tools.input.transport
          .listBrowserSessions(tools.input.workspaceId, {
            associatedSessionId: tools.input.sessionId,
            includeTerminal: false,
          })
          .then(({ sessions }) => sessions)
      : tools.input.transport
          .listComputerSessions(tools.input.workspaceId, {
            associatedSessionId: tools.input.sessionId,
            includeTerminal: false,
          })
          .then(({ sessions }) => sessions);
  return (await onCurrentPlacement<SessionListing>(tools.input, listed))
    .filter(
      (session) =>
        !MISSING_SESSION_HINT_EXCLUDED_LIFECYCLES.has(session.lifecycle) &&
        session.associations.some((association) => association.sessionId === tools.input.sessionId),
    )
    .sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt));
}

type InteractionSessionKind = "BrowserSession" | "ComputerSession";

type SessionListing = {
  id: string;
  name: string;
  lifecycle: string;
  lastUsedAt: string;
  placement: z.infer<typeof InteractionPlacement>;
  associations: Array<{ sessionId: string }>;
};

/** Sessions a missing-id hint never offers: they cannot run work as they are. */
const MISSING_SESSION_HINT_EXCLUDED_LIFECYCLES: ReadonlySet<string> = new Set([
  "ending",
  "ended",
  "failed",
  "lost",
  "repair_required",
]);

/** How the call that named a missing session can carry on without it:
 * - current: omitting the id uses the session this chat used last;
 * - required: the call needs an id, so only the listed ones help;
 * - open: omitting the id opens or reuses a session. */
type MissingSessionUse = "current" | "required" | "open";

/** The most open sessions a missing-id hint lists. */
const MISSING_SESSION_HINT_LIMIT = 5;

/** The API found no session of this kind with the requested id. Read from the
 * API's own refusal in the response body, never the display message: a hint
 * already added to it lists session names, which could contain any text.
 * Opening a browser linked to a computer that does not exist is refused as
 * "Linked ComputerSession not found". */
function isMissingSessionError(
  error: unknown,
  kind: InteractionSessionKind,
): error is OpenGeniApiError {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 404 &&
    new RegExp(`(?:^|: )(?:Linked )?${kind} not found\\b`, "u").test(apiRefusalText(error))
  );
}

/** The refusal text the API sent: the message of its JSON error envelope
 * (nested under "error" or flat), or else the plain-text body. */
function apiRefusalText(error: OpenGeniApiError): string {
  try {
    const decoded: unknown = JSON.parse(error.body);
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      const record = decoded as Record<string, unknown>;
      const envelope =
        record.error && typeof record.error === "object" && !Array.isArray(record.error)
          ? (record.error as Record<string, unknown>)
          : record;
      if (typeof envelope.message === "string") return envelope.message;
    }
  } catch {
    // A plain-text body.
  }
  return error.body.trim();
}

/** The API's refusal for a missing session id, followed by the open sessions
 * of that kind this chat may use, so a mistyped id is corrected in one step.
 * Apart from the listed ids and names, the text is fixed. */
function missingSessionError(
  error: OpenGeniApiError,
  kind: InteractionSessionKind,
  openSessions: ReadonlyArray<{ id: string; name: string }>,
  use: MissingSessionUse,
  requestedId: string,
): OpenGeniApiError {
  // A session the API did not find is never listed as open, even if this
  // chat's listing still shows it (it ended between the call and the
  // listing). An id that nearly matches an open one is named as differing
  // from it: a slip of a few characters in a long id is easy to read past.
  const sent = requestedId.trim().toLowerCase();
  const stillListed = openSessions.some((session) => session.id.toLowerCase() === sent);
  const open = openSessions.filter((session) => session.id.toLowerCase() !== sent);
  const listed = open.slice(0, MISSING_SESSION_HINT_LIMIT);
  const opener = kind === "BrowserSession" ? "browser_open" : "computer_open";
  const parameter = kind === "BrowserSession" ? "browserSessionId" : "computerSessionId";
  const nearMiss = stillListed ? null : nearMissSession(requestedId, listed);
  const sentNote = stillListed
    ? ` ${requestedId} was listed as open in this chat a moment ago, so it may have just ended.`
    : nearMiss
      ? ` The ${parameter} you sent, ${requestedId}, is not ${nearMiss.id}: they differ in ${nearMiss.difference} character${nearMiss.difference === 1 ? "" : "s"}.`
      : "";
  const instead =
    use === "current"
      ? `, or omit ${parameter} to use the one you used last`
      : use === "open"
        ? `, or omit ${parameter} to open or reuse one`
        : "";
  const hint =
    listed.length === 0
      ? use === "open"
        ? `This chat has no open ${kind}; omit ${parameter} to open one.`
        : `This chat has no open ${kind}; call ${opener} to start one.`
      : `This chat's open ${kind}s, most recently used first: ${listed
          .map((session) => `${session.id} ${JSON.stringify(sessionHintLabel(session.name))}`)
          .join(", ")}. Use one of these ids${instead}.`;
  const reference = error.correlationId ? ` Reference: ${error.correlationId}.` : "";
  const refusal =
    reference && error.message.endsWith(reference)
      ? error.message.slice(0, -reference.length)
      : error.message;
  return new OpenGeniApiError(error.status, error.body, {
    code: error.code,
    retryable: false,
    outcomeUnknown: false,
    correlationId: error.correlationId,
    displayMessage: `${refusal}${/[.!?]$/u.test(refusal) ? "" : "."}${sentNote} ${hint}`,
  });
}

/** A session's name as a short one-line label. */
function sessionHintLabel(name: string): string {
  // Cut by code point, so a cut never splits an emoji or other astral
  // character into a lone surrogate.
  const characters = Array.from(name.replace(/\s+/gu, " ").trim());
  return characters.length <= 60 ? characters.join("") : `${characters.slice(0, 59).join("")}…`;
}

/** The most characters a sent id may differ from an open session's id in
 * and still be named as a near miss of it. Two random UUIDs differ in about
 * 34 of their 36 characters; a model copying an id slips on a few. */
const NEAR_MISS_MAX_DIFFERENCE = 8;

/** How many characters must be inserted, removed or changed to turn one
 * string into the other (Levenshtein distance). */
function characterDifference(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

/** The open session whose id the sent one most nearly matches, when it is
 * close enough to be a slip in copying that id. */
function nearMissSession(
  requestedId: string,
  open: ReadonlyArray<{ id: string }>,
): { id: string; difference: number } | null {
  const sent = requestedId.trim().toLowerCase();
  let best: { id: string; difference: number } | null = null;
  for (const session of open) {
    const difference = characterDifference(sent, session.id.toLowerCase());
    if (difference > 0 && difference <= NEAR_MISS_MAX_DIFFERENCE) {
      if (!best || difference < best.difference) best = { id: session.id, difference };
    }
  }
  return best;
}
