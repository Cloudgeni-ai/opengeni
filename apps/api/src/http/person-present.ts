import type { AccessGrant, PreferenceRegistryScope, SkillActor } from "@opengeni/contracts";
import { outsideAgentReach } from "@opengeni/core";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { disconnectAuditActor } from "./disconnect-audit-actor";

/**
 * How the person is there for an app action an agent runs as them:
 * `confirmed`: they confirmed this exact change in the chat;
 * `full_access`: they sent this turn's message themselves in a chat they gave
 * full access. A schedule, a goal, a continued turn or another agent's message
 * runs with neither.
 */
export type PersonPresence = "confirmed" | "full_access";

const presence = new WeakMap<Request, PersonPresence>();

/**
 * TRUSTED IN-PROCESS DISPATCH ONLY: the mark lives on the exact raw Request
 * object in process memory; nothing a client sends can set it.
 */
export function stampPersonPresent(request: Request, value: PersonPresence): void {
  presence.set(request, value);
}

/**
 * For a change that reaches the whole organization: how the person is there
 * when an agent of a chat acts as them, `absent` when they aren't, and
 * undefined for the person's own request. Connected agents outside Opengeni
 * have no chat or turn and keep following Agent learning.
 */
export function organizationSkillPresence(
  c: Context,
  grant: AccessGrant,
): PersonPresence | "absent" | undefined {
  if (disconnectAuditActor(c, grant).source !== "agent" || outsideAgentReach(grant))
    return undefined;
  return presence.get(c.req.raw) ?? "absent";
}

/** Names the chat whose agent acts as this person, so what waits can be reviewed there. */
export function withActingChat<Actor extends SkillActor>(
  c: Context,
  grant: AccessGrant,
  actor: Actor,
): Actor {
  const { sessionId, source } = disconnectAuditActor(c, grant);
  if (actor.kind !== "human" || source !== "agent" || !sessionId || outsideAgentReach(grant))
    return actor;
  return { ...actor, sessionId };
}

/**
 * What an install sends for an organization Skill, by the rule an agent's save
 * follows: with full access within Agent learning, waiting when nobody is
 * there, and as the person's own when they asked or confirmed it. Connected
 * agents outside Opengeni follow Agent learning.
 */
export function organizationSkillInstallPolicy(
  c: Context,
  grant: AccessGrant,
): { learningPolicy?: "follow" | "review" } {
  if (outsideAgentReach(grant)) return { learningPolicy: "follow" };
  const present = organizationSkillPresence(c, grant);
  if (present === "full_access") return { learningPolicy: "follow" };
  return present === "absent" ? { learningPolicy: "review" } : {};
}

/** Restoring, moving, turning off or changing the reach of one has no waiting state. */
export function requirePersonForOrganizationSkill(
  c: Context,
  grant: AccessGrant,
  scope: PreferenceRegistryScope,
): void {
  if (scope !== "organization" || organizationSkillPresence(c, grant) !== "absent") return;
  throw new HTTPException(403, {
    message:
      "An agent can do this to an organization Skill only when the person sent this message and gave the chat full access, or confirmed it in the chat. The person can do it on the Skill's page in the app. To suggest a change to its text, use skill_save.",
  });
}
