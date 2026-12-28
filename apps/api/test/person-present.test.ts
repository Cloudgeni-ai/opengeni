import { expect, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { Hono } from "hono";
import { organizationSkillPresence } from "../src/http/person-present";
import { createSessionAdminReach } from "../src/mcp/session-admin-access-tools";
import { runOrganizationAction } from "../src/organization-mcp/run";

const accountId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();
const subjectId = `user:${crypto.randomUUID()}`;
const grant = { accountId, workspaceId, subjectId, permissions: [] } as unknown as AccessGrant;

test("an app action carries whether the person is there, and only when they are", async () => {
  const app = new Hono();
  app.post("*", (c) => c.json({ presence: organizationSkillPresence(c, grant) ?? null }));
  const reach = createSessionAdminReach({
    db: {} as Database,
    grant,
    sessionId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    inWorkspaceOnly: false,
    access: {
      origin: "http://opengeni.test",
      dispatch: async (request: Request) => await app.request(request),
    },
    authorize: async () => {},
  });
  const presenceOf = async (authority: Parameters<typeof reach.actAs>[0]) => {
    const outcome = await runOrganizationAction(reach.actAs(authority), {
      id: "saveWorkspaceSkill",
      pathParameters: { workspaceId },
      query: {},
      body: {},
    });
    if ("refused" in outcome) throw new Error("The action was refused");
    return ((await outcome.response.json()) as { presence: string | null }).presence;
  };
  expect(await presenceOf({ kind: "full_access", subjectId, sentByPerson: true })).toBe(
    "full_access",
  );
  // A schedule, a goal, a continued turn or another agent's message.
  expect(await presenceOf({ kind: "full_access", subjectId })).toBe("absent");
  // Runs only after they confirmed this exact change.
  expect(await presenceOf({ kind: "confirm", subjectId, permissions: ["documents:manage"] })).toBe(
    "confirmed",
  );
  // The person's own request.
  const own = await app.request("http://opengeni.test/", { method: "POST" });
  expect(await own.json()).toEqual({ presence: null });
});
