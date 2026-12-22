// `agent_setup_plan_save`: a ready-made agent's guided setup chat saves the
// plan it proposed, which the person reviews and Turn on adds to the agent's
// Instructions (docs/agents.md, "Agent setup kept on its chat"). Only such a
// chat lists it (see `PolicyMcpServer`); it changes that chat's setup alone
// and never turns anything on.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AGENT_SETUP_PLAN_MAX_LENGTH,
  agentSetupPlanTextIssue,
  agentSetupRecordOf,
  type AccessGrant,
} from "@opengeni/contracts";
import { agentSetupAgentId, agentTemplateByKey, type ApiRouteDeps } from "@opengeni/core";
import {
  getAgent,
  getSessionTurn,
  sessionToolFacts,
  updateSessionAgentSetupWithEvent,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import * as z from "zod/v4";
import { ToolRefusal } from "./tool-refusal";

type JsonResult = (value: unknown) => { content: { type: "text"; text: string }[] };

/** Whether a chat's stored setup is a ready-made agent's, the only kind that lists the tool. */
export function readyMadeAgentSetup(metadata: { agentSetup: unknown } | null): boolean {
  const templateKey = agentSetupRecordOf(metadata)?.templateKey;
  return !!templateKey && !!agentTemplateByKey(templateKey);
}

/**
 * Whether a chat lists the tool: a ready-made agent's setup chat that a
 * person started. A session an agent created can't make itself one through
 * its creation metadata.
 */
export function isAgentSetupChat(
  facts: { startedByPerson: boolean; agentSetup: { agentSetup: unknown } | null } | null,
): boolean {
  return !!facts?.startedByPerson && readyMadeAgentSetup(facts.agentSetup);
}

export function registerAgentSetupTools(input: {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  sessionId: string;
  authorize: () => Promise<void>;
  json: JsonResult;
}): void {
  const { server, deps, grant, sessionId, authorize, json } = input;
  const where = { workspaceId: grant.workspaceId, sessionId };
  const scope = { ...where, accountId: grant.accountId };

  server.registerTool(
    "agent_setup_plan_save",
    {
      description: `Save the plan you propose for the agent this chat sets up. The person sees it above the setup's review and approves it with Turn on, which adds it to the agent's Instructions; saving never turns the agent on. Saving again replaces it; null removes it. Plain text, at most ${AGENT_SETUP_PLAN_MAX_LENGTH} characters.`,
      inputSchema: {
        plan: z
          .string()
          // Windows and old Mac line breaks as `\n`, as the setup's own saves do.
          .overwrite((text) => text.replace(/\r\n?/g, "\n"))
          .trim()
          .max(AGENT_SETUP_PLAN_MAX_LENGTH)
          .superRefine((text, ctx) => {
            const issue = agentSetupPlanTextIssue(text);
            if (issue) ctx.addIssue({ code: "custom", message: issue });
          })
          .nullable()
          .describe("The plan, in plain text; null removes it."),
        revision: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Only when a refusal names one: the setup revision the plan was written for."),
      },
    },
    async ({ plan, revision: basis }) => {
      await authorize();
      // Checked as plain text within the limit above; stored trimmed, empty as none.
      const text = plan?.trim() || null;
      // The plan was written from what the chat had heard when its turn
      // began (or for the revision it names): a change since that took away
      // access may leave it counting on what's gone, so it isn't saved.
      const turnId =
        typeof grant.metadata?.["turnId"] === "string" ? grant.metadata["turnId"] : null;
      const turn =
        basis === undefined && turnId
          ? await getSessionTurn(deps.db, grant.workspaceId, turnId)
          : null;
      const turnStart = turn?.sessionId === sessionId ? Date.parse(turn.createdAt) : Number.NaN;
      // A save by the person in another view meanwhile: read it again and
      // retry, unless they changed the plan or took away access.
      let seen: { plan: string | null; accessRemovedAt: number | null } | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const facts = await sessionToolFacts(deps.db, scope);
        const record = agentSetupRecordOf(facts.agentSetup);
        const template = record?.templateKey ? agentTemplateByKey(record.templateKey) : undefined;
        if (!facts.startedByPerson || !record || !template) {
          throw new ToolRefusal("This chat isn't a ready-made agent's setup.");
        }
        const on =
          record.activatedRevision !== null ||
          record.agentAdded ||
          (await getAgent(
            deps.db,
            { accountId: grant.accountId, workspaceId: grant.workspaceId },
            agentSetupAgentId(sessionId),
          )) !== null;
        if (on) {
          throw new ToolRefusal(
            "The agent is on, so its setup can't change here. Its own page changes its Instructions.",
          );
        }
        if (seen && record.plan !== seen.plan) {
          throw new ToolRefusal(
            "The person changed the plan meanwhile. Ask them what it should be before saving again.",
          );
        }
        const stale = seen
          ? record.accessRemovedAt !== seen.accessRemovedAt
          : basis !== undefined
            ? record.revision !== basis
            : // A turn it can't place (none, or another chat's) counts as before.
              record.accessRemovedAt !== null && !(record.accessRemovedAt < turnStart);
        if (stale) {
          // With their choices, so the chat can write one that fits now.
          throw new ToolRefusal(
            `The person changed the setup since this plan was written, so it wasn't saved. Their choices now: ${JSON.stringify(record.choice)}. Save a plan that fits them, with revision ${record.revision}.`,
          );
        }
        seen = { plan: record.plan, accessRemovedAt: record.accessRemovedAt };
        const revision = record.revision + 1;
        const events = await updateSessionAgentSetupWithEvent(deps.db, {
          ...where,
          set: { plan: text, revision },
          expect: { revision: record.revision, activatedRevision: null },
        });
        if (events) {
          await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
          return json({ plan: text, revision });
        }
      }
      throw new ToolRefusal("The setup kept changing in another view. Save the plan again.");
    },
  );
}
