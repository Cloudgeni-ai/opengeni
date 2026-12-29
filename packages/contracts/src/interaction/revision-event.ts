import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/**
 * Latest-wins workspace invalidation for Browser/Computer resources. This is
 * deliberately a cursor snapshot rather than a durable event-log entry:
 * consumers refetch authoritative resource lists whenever `revision` advances.
 */
export const WorkspaceInteractionRevisionEvent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaceId: primitives.uuid,
      sequence: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      type: z.literal("workspace.interaction.changed"),
      occurredAt: primitives.string.datetime({ offset: true }),
    })
    .strict()
    .refine((event) => event.sequence === event.revision, {
      message: "interaction event sequence must equal revision",
      path: ["sequence"],
    }),
);

export type WorkspaceInteractionRevisionEvent = z.infer<typeof WorkspaceInteractionRevisionEvent>;
