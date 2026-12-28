import { defineSchema } from "../define-schema";
import { z } from "zod";

export const SessionImportedArchive = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      importId: z.string().min(1).max(200),
      importedAt: z.iso.datetime({ offset: true }),
      readOnly: z.literal(true),
    })
    .strict(),
);

export type SessionImportedArchive = z.infer<typeof SessionImportedArchive>;
