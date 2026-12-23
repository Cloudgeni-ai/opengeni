import { z } from "zod";

const nonNegative = z.number().finite().nonnegative();

const shortText = z.string().max(256);

/** A browser controller's report on its live frame streams (diagnostics). */
export const BrowserFrameHealth = z.object({
  browserSessionId: z.string(),
  controllerGeneration: z.string(),
  windowParking: z
    .object({
      holders: nonNegative,
      parkedWindows: nonNegative,
      mayHaveParkedWindows: z.boolean(),
      renderingSuspended: z.boolean(),
    })
    .nullable(),
  streams: z
    .array(
      z.object({
        targetId: shortText,
        subscribers: nonNegative,
        sequence: nonNegative,
        ageMs: nonNegative,
        sinceLastFrameMs: nonNegative.nullable(),
        seeded: z.boolean(),
        pollerRunning: z.boolean(),
        pollerEnded: z.enum(["aborted", "replaced", "failed"]).nullable(),
        capturing: z.boolean(),
        capturesRunning: nonNegative,
        framesPaused: z.boolean(),
        frontTab: z.boolean(),
        unresponsiveForMs: nonNegative.nullable(),
        unresponsiveMethod: shortText.nullable(),
        consecutiveFailures: nonNegative,
        lastFailure: shortText.nullable(),
        sinceLastFailureMs: nonNegative.nullable(),
        emptyCaptures: nonNegative,
      }),
    )
    .max(64),
  sockets: z
    .array(
      z.object({
        targetId: shortText,
        ageMs: nonNegative,
        subscribed: z.boolean(),
        framesSent: nonNegative,
        sinceLastSentMs: nonNegative.nullable(),
        bufferedBytes: nonNegative,
      }),
    )
    .max(64),
});

export type BrowserFrameHealthValue = z.infer<typeof BrowserFrameHealth>;
