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
} from "./codex/authority";

const OrganizationId = z.string().uuid();
const RevisionId = z.string().uuid();

function parseId(schema: typeof OrganizationId, value: string | undefined, what: string): string {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HTTPException(404, { message: `${what} not found` });
  return parsed.data;
}

/** The policy as this deployment serves it, saying whether it accepts changes yet. */
function served(deps: ApiRouteDeps, policy: OrganizationInstructionPolicy) {
  return OrganizationInstructionPolicy.parse({
    ...policy,
    changesEnabled: deps.settings.organizationInstructionsEnabled === true,
  });
}

/**
 * Saves and rollbacks wait for the whole turn-worker fleet: a worker from
 * before organization instructions never composes them, so acknowledging a
 * change while one can still run a turn would promise a rule that turn
 * ignores. OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED is the operator's
 * statement that every turn worker (and every image a rollback could
 * restore) composes them.
 */
function changesNotEnabled(c: Context, deps: ApiRouteDeps): Response | null {
  if (deps.settings.organizationInstructionsEnabled === true) return null;
  return c.json(
    {
      error: {
        code: "ORGANIZATION_INSTRUCTIONS_NOT_ENABLED",
        message:
          "Organization instructions can't be changed on this deployment yet. An operator turns them on once every agent worker supports them.",
      },
    },
    409,
  );
}

function refused(c: Context, deps: ApiRouteDeps, error: unknown): Response {
  if (error instanceof OrganizationInstructionPolicyConflictError) {
    return c.json(
      {
        error: {
          code: error.code,
          message:
            "The organization instructions changed since you opened them. Review the current text and save again.",
        },
        current: served(deps, error.current),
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
        served(
          deps,
          await getOrganizationInstructionPolicy(deps.db, {
            organizationId,
            actorSubjectId: human.subjectId,
          }),
        ),
      );
    } catch (error) {
      return refused(c, deps, error);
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
      return refused(c, deps, error);
    }
  });

  app.put(path, async (c) => {
    const organizationId = parseId(OrganizationId, c.req.param("organizationId"), "organization");
    const human = await requireInstructionAdministrator(c, deps, organizationId, true);
    const notEnabled = changesNotEnabled(c, deps);
    if (notEnabled) return notEnabled;
    const body = parseRequestBody(
      SaveOrganizationInstructionPolicyRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid organization instructions" },
    );
    try {
      return c.json(
        served(
          deps,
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
      return refused(c, deps, error);
    }
  });

  app.post(`${path}/rollback`, async (c) => {
    const organizationId = parseId(OrganizationId, c.req.param("organizationId"), "organization");
    const human = await requireInstructionAdministrator(c, deps, organizationId, true);
    const notEnabled = changesNotEnabled(c, deps);
    if (notEnabled) return notEnabled;
    const body = parseRequestBody(
      RollbackOrganizationInstructionPolicyRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid organization instruction rollback" },
    );
    try {
      return c.json(
        served(
          deps,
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
      return refused(c, deps, error);
    }
  });
}
