import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

const KNOWLEDGE_SOURCE_STRING_MAX_BYTES = 2_048;
const KNOWLEDGE_SOURCE_URI_MAX_BYTES = 8_192;
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;
const boundedUtf8 = (maxBytes: number) =>
  primitives.string.superRefine((value, ctx) => {
    if (utf8Bytes(value) > maxBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `must be at most ${maxBytes} UTF-8 bytes`,
      });
    }
  });

export const KnowledgeProviderCitation = /* @__PURE__ */ defineSchema(() =>
  z.object({
    provider: z.literal("google_drive"),
    externalObjectId: boundedUtf8(KNOWLEDGE_SOURCE_STRING_MAX_BYTES),
    providerRevision: boundedUtf8(KNOWLEDGE_SOURCE_STRING_MAX_BYTES).nullable(),
    sourceVersion: boundedUtf8(KNOWLEDGE_SOURCE_STRING_MAX_BYTES),
    driveId: boundedUtf8(KNOWLEDGE_SOURCE_STRING_MAX_BYTES).nullable(),
    deepLink: boundedUtf8(KNOWLEDGE_SOURCE_URI_MAX_BYTES)
      .pipe(primitives.nonEmptyString)
      .nullable(),
    aclRevision: primitives.string.regex(/^[0-9a-f]{64}$/u),
    authorizationObservedAt: primitives.string.datetime({ offset: true }),
    authorizationExpiresAt: primitives.string.datetime({ offset: true }),
    reauthorizedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type KnowledgeProviderCitation = z.infer<typeof KnowledgeProviderCitation>;
