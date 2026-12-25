import {
  PersonalInstructionChange,
  PersonalInstructionHistory,
  PersonalInstructions,
  PersonalInstructionsSaveRequest,
} from "@opengeni/contracts";
import { requireAccessGrant, type ApiRouteDeps } from "@opengeni/core";
import {
  decidePendingPersonalInstruction,
  getPersonalInstructionChange,
  getPersonalInstructions,
  listPersonalInstructionHistory,
  PersonalInstructionNotFoundError,
  PersonalInstructionsConflictError,
  savePersonalInstructions,
  undoPersonalInstructionChange,
  ownPrivateSubject,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { isAgentActingAsPerson } from "../http/acting-person";
import { parseRequestBody } from "../http/request-body";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Personal instructions (Knowledge > Instructions > Personal): the caller's
 * own text in one workspace. Every route acts on the caller's own subject
 * from the access grant; no route names another person, so nobody, admins
 * included, can read or change someone else's.
 */
export function registerPersonalInstructionRoutes(app: Hono, deps: ApiRouteDeps): void {
  type Grant = Awaited<ReturnType<typeof requireAccessGrant>>;
  function person(c: Context, grant: Grant) {
    return {
      accountId: grant.accountId,
      workspaceId: c.req.param("workspaceId")!,
      subjectId: ownPrivateSubject(grant.subjectId),
    };
  }
  /**
   * Changes are the person's own. An agent changes them only through its
   * instruction tools, which follow the Instructions learning mode, never
   * with its delegated token here.
   */
  function personChanging(c: Context, grant: Grant) {
    if (grant.principalKind === "agent_attempt")
      throw new HTTPException(403, {
        message: "Agents change personal instructions with instruction_policy_save.",
      });
    return person(c, grant);
  }
  function revisionId(c: Context): string {
    const id = c.req.param("revisionId") ?? "";
    if (!UUID.test(id)) throw new HTTPException(404, { message: "Change not found" });
    return id;
  }
  function changeAction(c: Context): "undo" | "apply" | "dismiss" {
    const action = c.req.param("action");
    if (action === "undo" || action === "apply" || action === "dismiss") return action;
    throw new HTTPException(404, { message: "Not found" });
  }
  async function mapErrors<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof PersonalInstructionsConflictError)
        throw new HTTPException(409, { message: error.message });
      if (error instanceof PersonalInstructionNotFoundError)
        throw new HTTPException(404, { message: error.message });
      throw error;
    }
  }

  app.get("/v1/workspaces/:workspaceId/personal-instructions", async (c) => {
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:read");
    const key = person(c, grant);
    return c.json(PersonalInstructions.parse(await getPersonalInstructions(deps.db, key)));
  });

  app.put("/v1/workspaces/:workspaceId/personal-instructions", async (c) => {
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "sessions:create");
    const key = personChanging(c, grant);
    const body = parseRequestBody(PersonalInstructionsSaveRequest, await c.req.json(), {
      status: 400,
      message: "invalid personal instructions",
    });
    await mapErrors(() =>
      savePersonalInstructions(deps.db, {
        ...key,
        content: body.content,
        expectedVersion: body.expectedVersion,
        source: "human",
        status: "applied",
      }),
    );
    return c.json(PersonalInstructions.parse(await getPersonalInstructions(deps.db, key)));
  });

  app.get("/v1/workspaces/:workspaceId/personal-instructions/history", async (c) => {
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:read");
    const key = person(c, grant);
    return c.json(
      PersonalInstructionHistory.parse(await listPersonalInstructionHistory(deps.db, key)),
    );
  });

  app.get("/v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId", async (c) => {
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:read");
    const key = person(c, grant);
    const id = revisionId(c);
    return c.json(
      PersonalInstructionChange.parse(
        await mapErrors(() => getPersonalInstructionChange(deps.db, { ...key, revisionId: id })),
      ),
    );
  });

  async function decide(c: Context, grant: Grant, action: "undo" | "apply" | "dismiss") {
    const key = personChanging(c, grant);
    const id = revisionId(c);
    const change = await mapErrors(() =>
      action === "undo"
        ? undoPersonalInstructionChange(deps.db, {
            ...key,
            revisionId: id,
            byAgent: isAgentActingAsPerson(c),
          })
        : decidePendingPersonalInstruction(deps.db, { ...key, revisionId: id, decision: action }),
    );
    return c.json(PersonalInstructionChange.parse(change));
  }

  // Undo and dismiss have their own routes, so they are app actions of their
  // own. `apply` accepts a suggestion, which an agent must not do for the
  // person, so the route that can do it stays theirs in the action catalog.
  app.post(
    "/v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/undo",
    async (c) => {
      const grant = await requireAccessGrant(
        c,
        deps,
        c.req.param("workspaceId"),
        "sessions:create",
      );
      return await decide(c, grant, "undo");
    },
  );
  app.post(
    "/v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/dismiss",
    async (c) => {
      const grant = await requireAccessGrant(
        c,
        deps,
        c.req.param("workspaceId"),
        "sessions:create",
      );
      return await decide(c, grant, "dismiss");
    },
  );
  app.post(
    "/v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/:action",
    async (c) => {
      const grant = await requireAccessGrant(
        c,
        deps,
        c.req.param("workspaceId"),
        "sessions:create",
      );
      return await decide(c, grant, changeAction(c));
    },
  );
}
