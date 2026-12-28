import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

export const ScopedKnowledgeScope = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("organization"),
      workspaceId: z.null(),
      subjectId: z.null(),
    }),
    z.object({
      kind: z.literal("workspace"),
      workspaceId: primitives.uuid,
      subjectId: z.null(),
    }),
    z.object({
      kind: z.literal("personal"),
      workspaceId: primitives.nullableUuid,
      subjectId: z.string().min(1).max(1024),
    }),
  ]),
);
export type ScopedKnowledgeScope = z.infer<typeof ScopedKnowledgeScope>;
