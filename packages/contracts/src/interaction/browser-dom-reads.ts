import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { BrowserTargetState } from "./browser-actions";
import { boundedOpaqueId, opaqueGeneration } from "./primitives";

export const BrowserDomSafeAttribute = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "href",
    "src",
    "alt",
    "title",
    "role",
    "aria-label",
    "aria-expanded",
    "aria-checked",
    "aria-selected",
    "placeholder",
    "type",
    "name",
    "data-testid",
  ]),
);

export type BrowserDomSafeAttribute = z.infer<typeof BrowserDomSafeAttribute>;

export const BrowserDomReadSelector = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(8_192)
    .regex(/^[A-Za-z0-9_#.,\s>*-]+$/u),
);

/** DOM extraction avoids content-matching locators, which can probe redacted text. */
export const BrowserDomReadLocator = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ref"), ref: boundedOpaqueId }).strict(),
    z.object({ kind: z.literal("placeholder"), text: z.string().min(1).max(8_192) }).strict(),
    z.object({ kind: z.literal("test_id"), value: z.string().min(1).max(2_048) }).strict(),
    z.object({ kind: z.literal("css"), selector: BrowserDomReadSelector }).strict(),
  ]),
);

export type BrowserDomReadLocator = z.infer<typeof BrowserDomReadLocator>;

const BrowserDomReadFence = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedTargetGeneration: opaqueGeneration,
    expectedDocumentGeneration: opaqueGeneration,
    expectedFrameId: opaqueGeneration,
  }),
);

/** A fixed, read-only query. The caller never supplies executable JavaScript.
 * CSS reads accept only simple tag, class, id, descendant, and child selectors
 * so predicate queries cannot probe protected attribute values. CSS count is
 * scoped to the target's main document; child frames and shadow roots are not
 * part of its count. */
export const BrowserDomReadRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    BrowserDomReadFence.extend({
      kind: z.literal("element"),
      locator: BrowserDomReadLocator,
      attributes: z.array(BrowserDomSafeAttribute).max(13).optional(),
      maxChars: z.number().int().min(1).max(32_768).optional(),
      /** Characters of the element's text and value to skip, to read on
       * past a truncated read. */
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    }).strict(),
    BrowserDomReadFence.extend({
      kind: z.literal("count"),
      selector: BrowserDomReadSelector,
    }).strict(),
  ]),
);

export type BrowserDomReadRequest = z.infer<typeof BrowserDomReadRequest>;

export const BrowserDomReadResponse = /* @__PURE__ */ defineSchema(() =>
  BrowserTargetState.extend({
    kind: z.enum(["element", "count"]),
    count: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
    text: z.string().max(32_768).nullable().optional(),
    value: z.string().max(32_768).nullable().optional(),
    attributes: z
      .partialRecord(BrowserDomSafeAttribute, z.string().max(32_768).nullable())
      .optional(),
    redacted: z.enum(["password", "payment", "private", "policy"]).nullable().optional(),
    truncated: primitives.boolean,
  }).strict(),
);

export type BrowserDomReadResponse = z.infer<typeof BrowserDomReadResponse>;
