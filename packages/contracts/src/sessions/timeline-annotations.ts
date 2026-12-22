import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const TIMELINE_ANNOTATION_QUOTE_MAX_BYTES = 16 * 1024;

export const TIMELINE_ANNOTATION_NOTE_MAX_BYTES = 2 * 1024;

export const TIMELINE_ANNOTATION_CONTEXT_MAX_BYTES = 512;

export const TIMELINE_ANNOTATION_LABEL_MAX_BYTES = 256;

export const TIMELINE_ANNOTATIONS_MAX_BYTES = 1024 * 1024;

export const TimelineAnnotationSourceKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user_message", "assistant_message", "tool_output"]),
);

export type TimelineAnnotationSourceKind = z.infer<typeof TimelineAnnotationSourceKind>;

export const TimelineAnnotationSourceEventType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user.message", "agent.message.completed", "agent.toolCall.output"]),
);

export type TimelineAnnotationSourceEventType = z.infer<typeof TimelineAnnotationSourceEventType>;

function timelineAnnotationUtf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function timelineAnnotationBoundedText(maxBytes: number, label: string) {
  return primitives.string.superRefine((value, ctx) => {
    if (timelineAnnotationUtf8Bytes(value) > maxBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} must be at most ${maxBytes} UTF-8 bytes`,
      });
    }
  });
}

export const TimelineAnnotationSource = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: TimelineAnnotationSourceKind,
      eventId: primitives.uuid,
      eventType: TimelineAnnotationSourceEventType,
      sequence: primitives.positiveInteger,
      turnId: primitives.nullableUuid,
      startOffset: primitives.nonnegativeInteger,
      endOffset: primitives.nonnegativeInteger,
      contextBefore: timelineAnnotationBoundedText(
        TIMELINE_ANNOTATION_CONTEXT_MAX_BYTES,
        "annotation source contextBefore",
      ),
      contextAfter: timelineAnnotationBoundedText(
        TIMELINE_ANNOTATION_CONTEXT_MAX_BYTES,
        "annotation source contextAfter",
      ),
      label: timelineAnnotationBoundedText(
        TIMELINE_ANNOTATION_LABEL_MAX_BYTES,
        "annotation source label",
      ).optional(),
    })
    .strict()
    .superRefine((source, ctx) => {
      if (source.endOffset < source.startOffset) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endOffset"],
          message: "annotation source endOffset must not precede startOffset",
        });
      }
      const expectedKind =
        source.eventType === "user.message"
          ? "user_message"
          : source.eventType === "agent.message.completed"
            ? "assistant_message"
            : "tool_output";
      if (source.kind !== expectedKind) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["kind"],
          message: "annotation source kind does not match eventType",
        });
      }
    }),
);

export type TimelineAnnotationSource = z.infer<typeof TimelineAnnotationSource>;

export const DraftTimelineAnnotation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      source: TimelineAnnotationSource,
      quote: timelineAnnotationBoundedText(TIMELINE_ANNOTATION_QUOTE_MAX_BYTES, "annotation quote"),
      note: timelineAnnotationBoundedText(TIMELINE_ANNOTATION_NOTE_MAX_BYTES, "annotation note"),
    })
    .strict()
    .superRefine((annotation, ctx) => {
      if (!annotation.quote.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["quote"],
          message: "annotation quote must contain non-whitespace text",
        });
      }
    }),
);

export type DraftTimelineAnnotation = z.infer<typeof DraftTimelineAnnotation>;

export const SubmittedTimelineAnnotation = /* @__PURE__ */ defineSchema(() =>
  DraftTimelineAnnotation.superRefine((annotation, ctx) => {
    if (!annotation.note.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["note"],
        message: "annotation note must contain non-whitespace text",
      });
    }
  }),
);

export type SubmittedTimelineAnnotation = z.infer<typeof SubmittedTimelineAnnotation>;

export const TimelineAnnotation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      source: TimelineAnnotationSource,
      quote: timelineAnnotationBoundedText(TIMELINE_ANNOTATION_QUOTE_MAX_BYTES, "annotation quote"),
      note: timelineAnnotationBoundedText(
        TIMELINE_ANNOTATION_NOTE_MAX_BYTES,
        "annotation note",
      ).refine((value) => value.trim().length > 0, {
        message: "annotation note must contain non-whitespace text",
      }),
      ordinal: primitives.positiveInteger,
    })
    .strict(),
);

export type TimelineAnnotation = z.infer<typeof TimelineAnnotation>;

function timelineAnnotationArray<T extends z.ZodTypeAny>(item: T) {
  return z.array(item).superRefine((annotations, ctx) => {
    const ids = new Set<string>();
    for (let index = 0; index < annotations.length; index += 1) {
      const id = (annotations[index] as { id?: unknown }).id;
      if (typeof id === "string" && ids.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "id"],
          message: "annotation ids must be unique",
        });
      }
      if (typeof id === "string") ids.add(id);
    }
    if (timelineAnnotationUtf8Bytes(JSON.stringify(annotations)) > TIMELINE_ANNOTATIONS_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `annotations must be at most ${TIMELINE_ANNOTATIONS_MAX_BYTES} UTF-8 bytes`,
      });
    }
  });
}

export const DraftTimelineAnnotations = timelineAnnotationArray(DraftTimelineAnnotation);

export type DraftTimelineAnnotations = z.infer<typeof DraftTimelineAnnotations>;

export const SubmittedTimelineAnnotations = timelineAnnotationArray(SubmittedTimelineAnnotation);

export type SubmittedTimelineAnnotations = z.infer<typeof SubmittedTimelineAnnotations>;

export const TimelineAnnotations = timelineAnnotationArray(TimelineAnnotation).superRefine(
  (annotations, ctx) => {
    for (let index = 0; index < annotations.length; index += 1) {
      if (annotations[index]!.ordinal !== index + 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "ordinal"],
          message: "annotation ordinals must be contiguous and match array order",
        });
      }
    }
  },
);

export type TimelineAnnotations = z.infer<typeof TimelineAnnotations>;

export function numberTimelineAnnotations(
  annotations: readonly SubmittedTimelineAnnotation[],
): TimelineAnnotation[] {
  return annotations.map((annotation, index) => ({
    ...annotation,
    source: { ...annotation.source },
    ordinal: index + 1,
  }));
}

export function renderTimelineAnnotationsForModel(
  text: string,
  annotations: readonly TimelineAnnotation[],
): string {
  if (annotations.length === 0) return text;
  const sections = annotations.flatMap((annotation) => [
    `Annotation ${annotation.ordinal}`,
    `Source: ${JSON.stringify({
      kind: annotation.source.kind,
      eventId: annotation.source.eventId,
      eventType: annotation.source.eventType,
      sequence: annotation.source.sequence,
      turnId: annotation.source.turnId,
      startOffset: annotation.source.startOffset,
      endOffset: annotation.source.endOffset,
      contextBefore: annotation.source.contextBefore,
      contextAfter: annotation.source.contextAfter,
      ...(annotation.source.label ? { label: annotation.source.label } : {}),
    })}`,
    `Exact quote: ${JSON.stringify(annotation.quote)}`,
    `User note: ${JSON.stringify(annotation.note)}`,
  ]);
  return [
    ...(text.length > 0 ? [text, ""] : []),
    "[Opengeni timeline annotations]",
    ...sections.flatMap((line, index) =>
      index > 0 && line.startsWith("Annotation ") ? ["", line] : [line],
    ),
  ].join("\n");
}
