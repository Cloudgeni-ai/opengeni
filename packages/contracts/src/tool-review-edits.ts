import { defineSchema } from "./define-schema";
import * as primitives from "./primitives";
import { TOOL_REVIEW_EDIT_TEXT_MAX } from "./tool-review-text";
import { z } from "zod";

/**
 * A person's own version of an email they approve (docs/decision-cards.md,
 * "Edited text"). The review names what may be edited, the decision carries
 * the new values with the review's `actionDigest`, and the stored version is
 * what runs. The call the agent wrote is never rewritten.
 */

const ADDRESSES_MAX = 100;
const ADDRESS_MAX = 320;

/**
 * A stretch of an edited text. `text` goes out character for character, also
 * when it looks like a secret reference. `reference` is a reference the agent
 * wrote in this field and the person kept; only it is looked up when the
 * action runs.
 */
export const ToolReviewTextPart = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({ text: z.string().max(TOOL_REVIEW_EDIT_TEXT_MAX) }).strict(),
    z.object({ reference: z.string().min(1).max(300) }).strict(),
  ]),
);
export type ToolReviewTextPart = z.infer<typeof ToolReviewTextPart>;

const textParts = () => z.array(ToolReviewTextPart).max(1000);
const addresses = () => z.array(z.string().min(1).max(ADDRESS_MAX)).max(ADDRESSES_MAX);

/** What a person may edit before approving, with its whole current value. */
export const ToolReviewEditable = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("email"),
      to: addresses(),
      cc: addresses(),
      bcc: addresses(),
      subject: textParts(),
      body: textParts(),
      /** The email has formatting that an edited message is sent without. */
      bodyLosesFormatting: primitives.optionalBoolean,
    })
    .strict(),
);
export type ToolReviewEditable = z.infer<typeof ToolReviewEditable>;

/** The fields a person changed; a field that is absent goes out as it was. */
export const ToolReviewEditedFields = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      to: addresses().optional(),
      cc: addresses().optional(),
      bcc: addresses().optional(),
      subject: textParts().optional(),
      body: textParts().optional(),
    })
    .strict(),
);
export type ToolReviewEditedFields = z.infer<typeof ToolReviewEditedFields>;

/** The person's version, tied to the exact action whose review they read. */
export const ToolReviewEdits = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionDigest: z.string().min(1).max(256),
      fields: ToolReviewEditedFields,
    })
    .strict(),
);
export type ToolReviewEdits = z.infer<typeof ToolReviewEdits>;
