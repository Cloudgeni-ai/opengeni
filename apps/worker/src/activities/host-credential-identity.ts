import type { TurnInitiator, TurnInitiatorContext } from "@opengeni/contracts";
import { readPrivateSubject, type Database, type PrivateSubjectId } from "@opengeni/db";

/**
 * The person a turn works for, once they left the workspace; null while they
 * have access, or when the turn works for nobody. `start` is what the turn
 * learned when it began and costs nothing; `now` reads it again, for a
 * credential asked for later in the turn.
 */
export type TurnPersonWhoLeft = (when: "start" | "now") => Promise<string | null>;

export function turnPersonWhoLeft(
  db: Database,
  turn: {
    accountId: string;
    workspaceId: string;
    initiatingHumanSubjectId: string | null;
    privateSubject: PrivateSubjectId | null;
  },
): TurnPersonWhoLeft {
  const { accountId, workspaceId, initiatingHumanSubjectId: person, privateSubject } = turn;
  return async (when) => {
    if (person === null || privateSubject === null) return person;
    if (when === "start") return null;
    const current = await readPrivateSubject(db, { accountId, workspaceId, subjectId: person });
    return current === null ? person : null;
  };
}

/** Stands in for the person who left: work of the workspace, for nobody. */
const NOBODY: TurnInitiator = { kind: "service", subjectId: "person-left" };

/**
 * A credential request as a host may see it. A host can mint a person's own
 * credential from their id alone, so once they left it is nowhere in the
 * request: not as the turn's initiator, and not in the chain of turns that led
 * to it. The chain keeps its sessions and turns. The stored turn is unchanged.
 */
export function credentialRequestWithout<
  T extends { initiator?: TurnInitiator; initiatorContext?: TurnInitiatorContext },
>(request: T, personWhoLeft: string | null): T {
  if (personWhoLeft === null) return request;
  const { initiator, initiatorContext = {} } = request;
  const { via } = initiatorContext;
  const context = {
    ...initiatorContext,
    ...(Array.isArray(via) ? { via: via.map((hop) => hopWithout(hop, personWhoLeft)) } : {}),
  };
  if (initiator?.subjectId !== personWhoLeft) return { ...request, initiatorContext: context };
  return { ...request, initiator: NOBODY, initiatorContext: withoutLabel(context) };
}

function hopWithout(hop: unknown, personWhoLeft: string): unknown {
  if (typeof hop !== "object" || hop === null) return hop;
  const { initiator, context } = hop as {
    initiator?: { subjectId?: unknown };
    context?: Record<string, unknown>;
  };
  if (initiator?.subjectId !== personWhoLeft) return hop;
  return { ...hop, kind: "service", initiator: NOBODY, context: withoutLabel(context ?? {}) };
}

/** An initiator's context carries that person's name as `label`. */
function withoutLabel(context: Record<string, unknown>): Record<string, unknown> {
  const { label: _name, ...rest } = context;
  return rest;
}
