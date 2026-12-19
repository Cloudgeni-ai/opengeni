import {
  OrganizationInstructionPolicy,
  OrganizationInstructionPolicyRevision,
  RollbackOrganizationInstructionPolicyRequest,
  SaveOrganizationInstructionPolicyRequest,
} from "@opengeni/contracts";
import { type ApiRouteDeps, requestAuthenticatedAsAgentAttempt } from "@opengeni/core";
import {
  getOrganizationInstructionPolicy,
  getOrganizationInstructionPolicyRevision,
  nestedPostgresSqlState,
  OrganizationInstructionPolicyConflictError,
  OrganizationInstructionPolicyNotFoundError,
  OrganizationInstructionPolicyOversizedError,
  rollbackOrganizationInstructionPolicy,
  saveOrganizationInstructionPolicy,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireNotAgent } from "../http/acting-person";
import { parseRequestBody } from "../http/request-body";
import {
  requireOrganizationCodexHuman,
  requireOrganizationSubscriptionMutationOrigin,
} from "./codex";

const OrganizationId = z.string().uuid();
const RevisionId = z.string().uuid();

function parseId(schema: typeof OrganizationId, value: string | undefined, what: string): string {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HTTPException(404, { message: `${what} not found` });
  return parsed.data;
}

function refused(c: Context, error: unknown): Response {
  if (error instanceof OrganizationInstructionPolicyConflictError) {
    return c.json(
      {
        error: {
          code: error.code,
          message:
            "The organization instructions changed since you opened them. Review the current text and save again.",
        },
        current: OrganizationInstructionPolicy.parse(error.current),
      },
      409,
    );
  }
  if (error instanceof OrganizationInstructionPolicyNotFoundError) {
    throw new HTTPException(404, { message: error.message });
  }
  if (error instanceof OrganizationInstructionPolicyOversizedError) {
    throw new HTTPException(422, { message: error.message });
  }
  if (nestedPostgresSqlState(error) === "42501") {
    throw new HTTPException(403, {
      message: "Only organization owners and admins can change organization instructions",
    });
  }
  throw error;
}

/**
 * The organization owner or admin (or an account:admin credential) this
 * request acts as. A change is never made by an agent: neither an agent acting
 * as a person nor an agent turn's own credential may save or roll back the
 * text every agent in the organization follows.
 */
async function requireInstructionAdministrator(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
  mutation: boolean,
) {
  if (mutation) {
    requireNotAgent(c, "Changing organization instructions");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
  }
  const human = await requireOrganizationCodexHuman(c, deps, organizationId, {
    accountAdministrator: true,
  });
  if (mutation && requestAuthenticatedAsAgentAttempt(c.req.raw)) {
    throw new HTTPException(403, {
      message: "Agents cannot change organization instructions",
    });
  }
  return human;
}

/**
 * Organization instructions: one text every agent in every workspace of the
 * organization follows, composed after CORE and before each workspace's own
 * instructions (docs/workspace-instruction-policies.md). Owners and admins
 * read, save and roll back; turns accepted afterwards use the new text.
 */
export function registerOrganizationInstructionPolicyRoutes(app: Hono, deps: ApiRouteDeps): void {
  const path = "/v1/organizations/:organizationId/instruction-policy";

  app.get(path, async (c) => {
    c.header("cache-control", "private, no-store");
    const organizationId = parseId(OrganizationId, c.req.param("organizationId"), "organization");
    const human = await requireInstructionAdministrator(c, deps, organizationId, false);
    try {
      return c.json(
        OrganizationInstructionPolicy.parse(
          await getOrganizationInstructionPolicy(deps.db, {
            organizationId,
            actorSubjectId: human.subjectId,
          }),
        ),
      );
    } catch (error) {
      return refused(c, error);
    }
  });

  app.get(`${path}/revisions/:revisionId`, async (c) => {
    c.header("cache-control", "private, no-store");
    const organizationId = parseId(OrganizationId, c.req.param("organizationId"), "organization");
    const revisionId = parseId(RevisionId, c.req.param("revisionId"), "revision");
    const human = await requireInstructionAdministrator(c, deps, organizationId, false);
    try {
      return c.json(
        OrganizationInstructionPolicyRevision.parse(
          await getOrganizationInstructionPolicyRevision(deps.db, {
            organizationId,
            actorSubjectId: human.subjectId,
            revisionId,
          }),
        ),
      );
    } catch (error) {
      return refused(c, error);
    }
  });

  app.put(path, async (c) => {
    const organizationId = parseId(OrganizationId, c.req.param("organizationId"), "organization");
    const human = await requireInstructionAdministrator(c, deps, organizationId, true);
    const body = parseRequestBody(
      SaveOrganizationInstructionPolicyRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid organization instructions" },
    );
    try {
      return c.json(
        OrganizationInstructionPolicy.parse(
          await saveOrganizationInstructionPolicy(deps.db, {
            organizationId,
            actorSubjectId: human.subjectId,
            content: body.content,
            expectedActivationVersion: body.expectedActivationVersion,
            reason: body.reason ?? null,
          }),
        ),
      );
    } catch (error) {
      return refused(c, error);
    }
  });

  app.post(`${path}/rollback`, async (c) => {
    const organizationId = parseId(OrganizationId, c.req.param("organizationId"), "organization");
    const human = await requireInstructionAdministrator(c, deps, organizationId, true);
    const body = parseRequestBody(
      RollbackOrganizationInstructionPolicyRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid organization instruction rollback" },
    );
    try {
      return c.json(
        OrganizationInstructionPolicy.parse(
          await rollbackOrganizationInstructionPolicy(deps.db, {
            organizationId,
            actorSubjectId: human.subjectId,
            revisionId: body.revisionId,
            expectedActivationVersion: body.expectedActivationVersion,
            reason: body.reason ?? null,
          }),
        ),
      );
    } catch (error) {
      return refused(c, error);
    }
  });
}
