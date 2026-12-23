import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const SessionBackgroundCommandState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["running", "stopping", "exited", "lost"]),
);

export type SessionBackgroundCommandState = z.infer<typeof SessionBackgroundCommandState>;

export const SessionBackgroundCommandProvider = /* @__PURE__ */ defineSchema(() =>
  z.enum(["managed", "connected_machine"]),
);

export type SessionBackgroundCommandProvider = z.infer<typeof SessionBackgroundCommandProvider>;

export const SessionBackgroundCommandActivity = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["running", "stopping"]),
      count: primitives.positiveInteger,
      unavailableCount: z.number().int().nonnegative().optional(),
    })
    .strict(),
);

export type SessionBackgroundCommandActivity = z.infer<typeof SessionBackgroundCommandActivity>;

export const SessionCommandFailure = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      code: primitives.string.regex(/^[A-Za-z0-9_-]{1,128}$/),
      detail: z.record(z.string().max(128), z.string().max(2048)).optional(),
      retryable: z.literal(false),
    })
    .refine(
      (failure) =>
        Object.keys(failure.detail ?? {}).length <= 32 &&
        new TextEncoder().encode(JSON.stringify(failure)).byteLength <= 4096,
      "Command failure metadata exceeds its retained bound",
    ),
);

export type SessionCommandFailure = z.infer<typeof SessionCommandFailure>;

/** Appended only to a new result with positive native command-cleanup evidence. */
export const CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE =
  "Stopped background child processes when the shell exited. For long jobs, use exec_command on this machine with the job in the foreground, then command_read or command_wait with the returned command ID.";

/** Stored reconciliation checkpoints, not a live provider probe or native ACK. */
export const SessionBackgroundCommandReconciliation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      lastOutcome: primitives.string.regex(/^[a-z][a-z0-9_]{0,63}$/).nullable(),
      attempts: primitives.nonnegativeInteger,
      dueAt: primitives.string.datetime({ offset: true }),
      claimedAt: primitives.string.datetime({ offset: true }).nullable(),
      terminalProof: z
        .discriminatedUnion("outcome", [
          z
            .object({
              outcome: z.literal("exited"),
              exitCode: z.number().int(),
              observedAt: primitives.string.datetime({ offset: true }),
            })
            .strict(),
          z
            .object({
              outcome: z.literal("lost"),
              exitCode: z.null(),
              observedAt: primitives.string.datetime({ offset: true }),
            })
            .strict(),
        ])
        .nullable(),
    })
    .strict(),
);

export type SessionBackgroundCommandReconciliation = z.infer<
  typeof SessionBackgroundCommandReconciliation
>;

export const SessionBackgroundCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.uuid,
      provider: SessionBackgroundCommandProvider,
      state: SessionBackgroundCommandState,
      observationStatus: z.literal("unavailable").optional(),
      reconciliation: SessionBackgroundCommandReconciliation.optional(),
      commandPreview: z.string().max(512),
      commandText: z.string().optional(),
      cancelRequestedAt: primitives.nullableString,
      exitCode: z.number().int().nullable(),
      settlementReason: primitives.nullableString,
      failure: SessionCommandFailure.optional(),
      backgroundChildrenStopped: z.literal(true).optional(),
      startedAt: primitives.string,
      settledAt: primitives.nullableString,
      completionObservedAt: z.string().nullable().optional(),
      updatedAt: primitives.string,
    })
    .strict(),
);

export type SessionBackgroundCommand = z.infer<typeof SessionBackgroundCommand>;

export const CommandReadInput = /* @__PURE__ */ (() =>
  z
    .object({
      commandId: primitives.uuid,
      cursor: z.string().max(128).optional(),
      waitSeconds: z.number().int().min(0).max(50).optional(),
      maxOutputBytes: z.number().int().min(4).max(65_536).optional(),
    })
    .strict())();

export type CommandReadInput = z.infer<typeof CommandReadInput>;

export const CommandReadResult = /* @__PURE__ */ (() =>
  z
    .object({
      commandId: primitives.uuid,
      state: SessionBackgroundCommandState,
      exitCode: z.number().int().nullable(),
      settlementReason: z.string().nullable().optional(),
      // A physical zero exit is not success when runner output delivery failed.
      failure: SessionCommandFailure.optional(),
      terminal: primitives.boolean,
      completionObservedAt: primitives.nullableString,
      freshness: z
        .object({
          status: z.literal("refresh_unavailable"),
          retryable: z.literal(true),
        })
        .optional(),
      chunks: z
        .array(
          z.object({
            sequence: primitives.nonnegativeInteger,
            stream: z.enum(["stdout", "stderr"]),
            streamFidelity: z.enum(["separate", "merged", "unknown"]),
            chunk: primitives.string,
          }),
        )
        .max(64),
      nextCursor: primitives.string,
      hasMore: primitives.boolean,
      retention: z.object({
        source: z.literal("retained_session_events"),
        completeness: z.literal("unknown"),
        gaps: z.array(primitives.string),
      }),
      // Output larger than the budget: `chunks` is its start, `tail` its end,
      // and `omitted` the middle between them. `nextCursor` then points at the
      // omitted middle, so paging from it still returns every byte.
      omitted: z
        .object({ bytes: primitives.nonnegativeInteger, cursor: primitives.string })
        .strict()
        .optional(),
      tail: z
        .object({
          chunks: z
            .array(
              z.object({
                sequence: primitives.nonnegativeInteger,
                stream: z.enum(["stdout", "stderr"]),
                streamFidelity: z.enum(["separate", "merged", "unknown"]),
                chunk: primitives.string,
              }),
            )
            .max(64),
          cursor: primitives.string,
        })
        .strict()
        .optional(),
      /** Cursor after the newest retained output: read from it for new output only. */
      endCursor: primitives.string.optional(),
      notice: primitives.string.optional(),
      waitedMs: z.number().nonnegative(),
      timedOut: primitives.boolean,
      aborted: primitives.boolean,
      liveFanout: primitives.boolean,
      /** The wait ended early so the caller's turn can take a pending Steer. */
      yielded: z.literal(true).optional(),
    })
    .strict())();

export type CommandReadResult = z.infer<typeof CommandReadResult>;

/** command_wait over several commands (`commandIds`). */
export const CommandWaitManyResult = /* @__PURE__ */ (() =>
  z
    .object({
      commands: z
        .array(
          CommandReadResult.omit({
            waitedMs: true,
            timedOut: true,
            aborted: true,
            liveFanout: true,
            yielded: true,
          }),
        )
        .max(8),
      waitFor: z.enum(["all", "any"]),
      waitedMs: z.number().nonnegative(),
      timedOut: primitives.boolean,
      aborted: primitives.boolean,
      liveFanout: primitives.boolean,
      yielded: z.literal(true).optional(),
    })
    .strict())();

export type CommandWaitManyResult = z.infer<typeof CommandWaitManyResult>;

export const SessionBackgroundCommandListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ commands: z.array(SessionBackgroundCommand).max(1000) }).strict(),
);

export type SessionBackgroundCommandListResponse = z.infer<
  typeof SessionBackgroundCommandListResponse
>;

export const CancelSessionBackgroundCommandResult = /* @__PURE__ */ defineSchema(() =>
  z.object({ command: SessionBackgroundCommand, accepted: primitives.boolean }).strict(),
);

export type CancelSessionBackgroundCommandResult = z.infer<
  typeof CancelSessionBackgroundCommandResult
>;
