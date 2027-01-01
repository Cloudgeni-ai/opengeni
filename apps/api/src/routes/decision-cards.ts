// The person's decision cards (docs/decision-cards.md): one ordered stack
// across their workspaces. Agents post cards with the `decision_card` tool.
import {
  type AccessGrant,
  type AnsweredDecisionCardRequest,
  AnswerDecisionCardRequest,
  type DecisionCard,
  DecisionCardConflict,
  type DecisionCardPriority,
  DecisionCardSettings,
  ListDecisionCardsResponse,
  UpdateDecisionCardRequest,
} from "@opengeni/contracts";
import {
  answerDecisionCard,
  type ApiRouteDeps,
  decisionCardConflict,
  decisionCardLabels,
  presentDecisionCard,
  presentStackRequest,
  requireAccessContext,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  takeBackDecisionCardAnswer,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorization,
  requireSessionAuthorizations,
} from "@opengeni/core";
import {
  compareInStack,
  DecisionCardAnswerIdError,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
  getDecisionCard,
  getDecisionCardKeeper,
  getStackRequest,
  getStackSkillChange,
  listAnsweredStackRequests,
  listDecisionCardPlaces,
  listStackRequests,
  listStackSkillChanges,
  listWorkspacesWithDecisionCards,
  type PlacedDecisionCardRow,
  readDecisionStack,
  readPlacedDecisionCards,
  readSessionParents,
  requestsInStack,
  setDecisionCardKeeper,
  type StackRequestRow,
  type StackSkillChangeRow,
  updateDecisionCardPlace,
  updateStackRequest,
  updateStackSkillChange,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requireAiProcessingConsent } from "./ai-processing-consent";
import { parseRequestBody } from "../http/request-body";
import { personAccounts, readableWorkspaces, requirePerson } from "./person-scope";
import { commandConflictResponse, sessionAuthorizationHttpError } from "./sessions/http-responses";
import { authorizeSkillScopeMutation } from "./skill-content";

/** Only the cards whose chat the person may open, asking a host that decides that too. */
async function openableCards<Card extends { workspaceId: string; sessionId: string }>(
  deps: ApiRouteDeps,
  readable: ReadonlyMap<string, AccessGrant>,
  cards: readonly Card[],
): Promise<Card[]> {
  const openable = new Set<string>();
  for (const [workspaceId, grant] of readable) {
    const sessionIds = [
      ...new Set(
        cards.filter((card) => card.workspaceId === workspaceId).map((card) => card.sessionId),
      ),
    ];
    if (sessionIds.length === 0) continue;
    const decisions = await requireSessionAuthorizations(deps, grant, {
      sessionIds,
      operation: "session.read",
      surface: "http",
    });
    decisions.forEach((decision, index) => {
      if (decision.status === "fulfilled") openable.add(sessionIds[index]!);
    });
  }
  return cards.filter((card) => openable.has(card.sessionId));
}

/**
 * Which chat each card's chat was started from, as far up as the person may
 * open them: a chat they may not is named neither as a parent nor by its own.
 */
async function openableParents(
  deps: ApiRouteDeps,
  readable: ReadonlyMap<string, AccessGrant>,
  subjectId: string,
  cards: ReadonlyArray<{ workspaceId: string; sessionId: string }>,
): Promise<Record<string, string>> {
  const parents = await openableCards(
    deps,
    readable,
    await readSessionParents(deps.db, subjectId, cards),
  );
  const openable = new Set([...cards, ...parents].map(({ sessionId }) => sessionId));
  return Object.fromEntries(
    parents.filter(({ id }) => openable.has(id)).map(({ id, sessionId }) => [id, sessionId]),
  );
}

/**
 * The chat must be open to the person, asking a host that decides that too,
 * before anything of its card is changed or shown. Otherwise the card is not
 * found.
 */
async function requireOpenChat(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  /** What the person does in the chat, besides reading it. */
  operation?: "session.append",
): Promise<void> {
  for (const each of ["session.read" as const, ...(operation ? [operation] : [])]) {
    await requireSessionAuthorization(deps, grant, { sessionId, operation: each, surface: "http" });
  }
}

async function requireOpenCard(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  card: { workspaceId: string; cardId: string; subjectId: string },
  operation?: "session.append",
): Promise<void> {
  const found = await getDecisionCard(deps.db, card);
  if (!found) throw new DecisionCardNotFoundError();
  await requireOpenChat(deps, grant, found.sessionId, operation);
}

/** Only the Skill changes the person may approve, by the check their approval gets. */
async function approvableSkillChanges(
  c: Context,
  deps: ApiRouteDeps,
  changes: readonly StackSkillChangeRow[],
): Promise<StackSkillChangeRow[]> {
  const access = new Map(
    await Promise.all(
      [...new Set(changes.map((change) => change.workspaceId))].map(
        async (workspaceId) =>
          [
            workspaceId,
            await requireAccessGrantAuthorization(c, deps, workspaceId, "workspace:read").catch(
              () => null,
            ),
          ] as const,
      ),
    ),
  );
  return changes.filter((change) => {
    const authorization = access.get(change.workspaceId);
    if (!authorization) return false;
    try {
      authorizeSkillScopeMutation(authorization, change.scope);
      return true;
    } catch (error) {
      if (error instanceof HTTPException) return false;
      throw error;
    }
  });
}

/** Cards and requests in the one order of the stack. */
function oneStack(
  cards: readonly DecisionCard[],
  requests: readonly StackRequestRow[],
  now: number,
): DecisionCard[] {
  const waits = ({ state }: DecisionCard) => state === "waiting" || state === "away";
  const asked = requestsInStack(
    requests,
    cards.flatMap((card) => (waits(card) && card.kind === "decision" ? [card.sessionId] : [])),
  );
  const waiting = [...cards.filter(waits), ...asked.map((each) => presentStackRequest(each, now))];
  return [
    ...waiting.sort((a, b) =>
      compareInStack({ ...a, decideBy: dueAt(a) }, { ...b, decideBy: dueAt(b) }),
    ),
    ...cards.filter((card) => !waits(card)),
  ];
}

/** Whichever comes first: the deadline, or when the agent goes on without them. */
function dueAt({ decideBy, assume }: DecisionCard): string | null {
  if (!assume?.at) return decideBy;
  return decideBy && Date.parse(decideBy) <= Date.parse(assume.at) ? decideBy : assume.at;
}

async function presentOne(deps: ApiRouteDeps, card: PlacedDecisionCardRow): Promise<DecisionCard> {
  return presentDecisionCard(card, await decisionCardLabels(deps.db, [card]));
}

/** What an older client's place in the stack means now that a priority orders it. */
async function priorityOfPlace(
  deps: ApiRouteDeps,
  person: { accountId: string; subjectId: string },
  place: UpdateDecisionCardRequest["place"],
): Promise<DecisionCardPriority | undefined> {
  if (place === undefined) return undefined;
  if (place === "top") return 5;
  if (place === "bottom") return 1;
  const other = "before" in place ? place.before : place.after;
  const entries = await readDecisionStack(deps.db, person);
  const found = entries.find((entry) => entry.cardId === other);
  if (!found) throw new HTTPException(422, { message: `Card ${other} is not in this stack` });
  return found.priority;
}

export function registerDecisionCardRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/decision-cards", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context, "decision cards");
    // An older client would answer a request as if it were a card, so it asks for them.
    const withRequests = c.req.query("requests") === "true";
    // One from before Skill changes stood here couldn't answer them.
    const withSkillChanges = withRequests && c.req.query("skillChanges") === "true";
    const accounts = await personAccounts(deps, context);
    const readable = await readableWorkspaces(
      c,
      deps,
      (
        await Promise.all(
          accounts.map((accountId) => listWorkspacesWithDecisionCards(deps.db, accountId)),
        )
      ).flat(),
    );
    c.header("cache-control", "private, no-store");
    if (readable.size === 0) {
      return c.json(ListDecisionCardsResponse.parse({ enabled: false, cards: [] }));
    }
    const cards: PlacedDecisionCardRow[] = [];
    const requests: StackRequestRow[] = [];
    const answered: AnsweredDecisionCardRequest[] = [];
    if (withRequests) {
      answered.push(
        ...(await listAnsweredStackRequests(deps.db, subjectId, new Set(readable.keys()))),
      );
    }
    for (const accountId of accounts) {
      if (withRequests) {
        requests.push(
          ...(await listStackRequests(deps.db, { accountId, subjectId }, new Set(readable.keys()))),
        );
      }
      if (withSkillChanges) {
        const here = [...readable].flatMap(([workspaceId, grant]) =>
          grant.accountId === accountId ? [workspaceId] : [],
        );
        requests.push(
          ...(await approvableSkillChanges(
            c,
            deps,
            await listStackSkillChanges(deps.db, { accountId, subjectId }, new Set(here)),
          )),
        );
      }
      const places = await listDecisionCardPlaces(deps.db, { accountId, subjectId });
      cards.push(
        ...(await readPlacedDecisionCards(
          deps.db,
          subjectId,
          places.filter((place) => readable.has(place.workspaceId)),
        )),
      );
    }
    const shown = await openableCards(deps, readable, cards);
    const labels = await decisionCardLabels(deps.db, shown);
    const now = Date.now();
    const presented = shown.map((card) => presentDecisionCard(card, labels, now));
    const stack = withRequests
      ? oneStack(presented, await openableCards(deps, readable, requests), now)
      : presented;
    const earlier = withRequests ? await openableCards(deps, readable, answered) : [];
    return c.json(
      ListDecisionCardsResponse.parse({
        enabled: true,
        cards: stack,
        ...(withRequests ? { answered: earlier } : {}),
        sessionParents: await openableParents(deps, readable, subjectId, [...stack, ...earlier]),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/decision-cards/:cardId/answers", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const subjectId = requirePerson(await requireAccessContext(c, deps), "decision cards");
    const workspaceId = c.req.param("workspaceId");
    const cardId = c.req.param("cardId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const request = parseRequestBody(
      AnswerDecisionCardRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "Invalid answer" },
    );
    try {
      await requireOpenCard(
        deps,
        authorization.grant,
        { workspaceId, cardId, subjectId },
        "session.append",
      );
      const card = await answerDecisionCard(deps, authorization, {
        workspaceId,
        cardId,
        request,
      });
      return c.json(await presentOne(deps, card));
    } catch (error) {
      return await cardErrorResponse(c, deps, error, { workspaceId, subjectId });
    }
  });

  app.post(
    "/v1/workspaces/:workspaceId/decision-cards/:cardId/answers/:answerId/take-back",
    async (c) => {
      await requireAiProcessingConsent(c, deps);
      const subjectId = requirePerson(await requireAccessContext(c, deps), "decision cards");
      const workspaceId = c.req.param("workspaceId");
      const cardId = c.req.param("cardId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      try {
        await requireOpenCard(
          deps,
          authorization.grant,
          { workspaceId, cardId, subjectId },
          "session.append",
        );
        const card = await takeBackDecisionCardAnswer(deps, authorization, {
          workspaceId,
          cardId,
          answerId: c.req.param("answerId"),
        });
        return c.json(await presentOne(deps, card));
      } catch (error) {
        return await cardErrorResponse(c, deps, error, { workspaceId, subjectId });
      }
    },
  );

  app.patch("/v1/workspaces/:workspaceId/decision-cards/:cardId", async (c) => {
    const subjectId = requirePerson(await requireAccessContext(c, deps), "decision cards");
    const workspaceId = c.req.param("workspaceId");
    const cardId = c.req.param("cardId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const change = parseRequestBody(
      UpdateDecisionCardRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "Invalid card change" },
    );
    const awayUntil =
      typeof change.awayUntil === "string" ? new Date(change.awayUntil) : change.awayUntil;
    if (awayUntil && awayUntil.getTime() <= Date.now()) {
      throw new HTTPException(422, { message: "Choose a time in the future" });
    }
    try {
      const person = { accountId: grant.accountId, subjectId };
      const request = await getStackRequest(deps.db, { ...person, workspaceId, id: cardId });
      if (request) {
        await requireOpenChat(deps, grant, request.sessionId);
        const { dismissed } = change;
        if (dismissed && request.kind !== "access" && request.kind !== "goal_paused") {
          throw new HTTPException(422, { message: "Answer this one instead of dismissing it" });
        }
        const priority = change.priority ?? (await priorityOfPlace(deps, person, change.place));
        await updateStackRequest(deps.db, person, request, { awayUntil, priority, dismissed });
        // Gone from the stack, so there is nothing to read again.
        if (dismissed) {
          return c.json({ ...presentStackRequest(request), state: "withdrawn" });
        }
        const changed = await getStackRequest(deps.db, { ...person, workspaceId, id: cardId });
        if (!changed) throw new DecisionCardNotFoundError();
        return c.json(presentStackRequest(changed));
      }
      if (change.dismissed) {
        throw new HTTPException(422, { message: "Answer this one instead of dismissing it" });
      }
      const readSkillChange = async () => {
        const found = await getStackSkillChange(deps.db, { ...person, workspaceId, id: cardId });
        return found && (await approvableSkillChanges(c, deps, [found]))[0];
      };
      const skillChange = await readSkillChange();
      if (skillChange) {
        await requireOpenChat(deps, grant, skillChange.sessionId);
        const priority = change.priority ?? (await priorityOfPlace(deps, person, change.place));
        await updateStackSkillChange(deps.db, person, skillChange, { awayUntil, priority });
        const changed = await readSkillChange();
        if (!changed) throw new DecisionCardNotFoundError();
        return c.json(presentStackRequest(changed));
      }
      await requireOpenCard(deps, grant, { workspaceId, cardId, subjectId });
      await updateDecisionCardPlace(deps.db, {
        ...person,
        workspaceId,
        cardId,
        awayUntil,
        priority: change.priority ?? (await priorityOfPlace(deps, person, change.place)),
      });
      const card = await getDecisionCard(deps.db, { workspaceId, cardId, subjectId });
      if (!card) throw new DecisionCardNotFoundError();
      return c.json(await presentOne(deps, card));
    } catch (error) {
      return await cardErrorResponse(c, deps, error, { workspaceId, subjectId });
    }
  });

  // Kept for older clients: the keeper it stores no longer does anything.
  app.get("/v1/workspaces/:workspaceId/decision-card-settings", async (c) => {
    const subjectId = requirePerson(await requireAccessContext(c, deps), "decision cards");
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "sessions:read");
    c.header("cache-control", "private, no-store");
    return c.json(
      DecisionCardSettings.parse({
        keeper: await getDecisionCardKeeper(deps.db, { accountId: grant.accountId, subjectId }),
      }),
    );
  });

  app.put("/v1/workspaces/:workspaceId/decision-card-settings", async (c) => {
    const subjectId = requirePerson(await requireAccessContext(c, deps), "decision cards");
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const settings = parseRequestBody(DecisionCardSettings, await c.req.json().catch(() => null), {
      status: 422,
      message: "Invalid card settings",
    });
    const { keeper } = settings;
    if (keeper) {
      if (keeper.workspaceId !== workspaceId) {
        throw new HTTPException(422, { message: "Set the keeper from its own workspace" });
      }
      const [decision] = await requireSessionAuthorizations(deps, grant, {
        sessionIds: [keeper.sessionId],
        operation: "session.read",
        surface: "http",
      });
      if (decision?.status !== "fulfilled") {
        throw new HTTPException(404, { message: "Session not found" });
      }
    }
    await setDecisionCardKeeper(deps.db, { accountId: grant.accountId, subjectId }, keeper);
    return c.json(DecisionCardSettings.parse(settings));
  });
}

async function cardErrorResponse(
  c: Context,
  deps: ApiRouteDeps,
  error: unknown,
  person: { workspaceId: string; subjectId: string },
): Promise<Response> {
  if (
    error instanceof DecisionCardNotFoundError ||
    error instanceof SessionAuthorizationDeniedError
  ) {
    throw new HTTPException(404, { message: new DecisionCardNotFoundError().message });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    throw sessionAuthorizationHttpError(error);
  }
  if (error instanceof DecisionCardAnswerIdError) {
    return c.json({ code: "DECISION_CARD_ANSWER_ID_USED", message: error.message }, 409);
  }
  if (error instanceof DecisionCardConflictError) {
    const conflict = await decisionCardConflict(deps.db, error, person);
    return c.json({ message: error.message, ...DecisionCardConflict.parse(conflict) }, 409);
  }
  return commandConflictResponse(c, error);
}
