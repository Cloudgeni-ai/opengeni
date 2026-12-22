import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/** Placement inherited by new top-level chats and schedules that follow the workspace. */
export const WorkspaceDefaultExecutionTarget = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("managed") }).strict(),
    z.object({ kind: z.literal("machine"), targetSandboxId: primitives.uuid }).strict(),
  ]),
);

export type WorkspaceDefaultExecutionTarget = z.infer<typeof WorkspaceDefaultExecutionTarget>;

/** Invalid configured placement fails closed; it must never select another computer. */
export function resolveWorkspaceDefaultExecutionTarget(
  settings: unknown,
): WorkspaceDefaultExecutionTarget | null {
  const value =
    settings !== null && typeof settings === "object"
      ? (settings as { defaultExecutionTarget?: unknown }).defaultExecutionTarget
      : undefined;
  return value === undefined || value === null
    ? null
    : WorkspaceDefaultExecutionTarget.parse(value);
}

/**
 * Whether a machine may be a workspace's default for new chats. A personal
 * (Only me) machine qualifies only in a Personal workspace: nobody else starts
 * chats there, and the scoped machine lookup returns it to its owner alone.
 * Chats that start on it still ask for the owner's personal-machine consent.
 */
export function machineCanBeWorkspaceDefault(
  machine: { scope?: string | null | undefined },
  workspace: { kind?: string | null | undefined } | null | undefined,
): boolean {
  return machine.scope !== "user" || workspace?.kind === "personal";
}

/**
 * `GET /v1/workspaces/:workspaceId/my-default-execution-target`: the caller's
 * own placement for the new chats they start in this workspace ("Your default
 * machine"). Null follows the workspace default. Any active machine the caller
 * can use qualifies, including their own Only me machine. `usable` is false
 * when the saved machine was removed or is no longer available to them; their
 * new chats then follow the workspace default until they choose again.
 */
export const MemberDefaultExecutionTarget = /* @__PURE__ */ defineSchema(() =>
  z.object({
    target: WorkspaceDefaultExecutionTarget.nullable(),
    usable: primitives.boolean,
  }),
);

export type MemberDefaultExecutionTarget = z.infer<typeof MemberDefaultExecutionTarget>;

/** `PUT /v1/workspaces/:workspaceId/my-default-execution-target`; null clears it. */
export const UpdateMemberDefaultExecutionTargetRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ target: WorkspaceDefaultExecutionTarget.nullable() }).strict(),
);

export type UpdateMemberDefaultExecutionTargetRequest = z.infer<
  typeof UpdateMemberDefaultExecutionTargetRequest
>;
