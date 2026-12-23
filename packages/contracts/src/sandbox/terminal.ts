import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

// --- A2 Terminal exec (run a command in-box, stream stdout/stderr) -----------
// The command-output FIREHOSE rides A1 (sandbox.command.output.delta). This is
// the SYNCHRONOUS exec: run a bounded command and return its stdout/stderr +
// exit code inline (the result IS the HTTP response). Full interactive PTY
// (open/write/resize) layers on top via the pty.* events; exec ships now.
export const TerminalExecRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    command: primitives.nonEmptyString,
    cwd: primitives.string.default(""), // workspace-relative
    // Hard wall-clock bound. A timeout response is returned only after the exact
    // provider process is physically absent and any retained admission settles.
    timeoutMs: z.number().int().positive().max(120_000).default(30_000),
    // Stream the deltas onto A1 as the agent firehose (so other viewers see it),
    // in addition to returning the buffered result inline.
    emitStream: primitives.boolean.default(true),
  }),
);

export type TerminalExecRequest = z.infer<typeof TerminalExecRequest>;

export const TerminalExecResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    stdout: primitives.string,
    stderr: primitives.string,
    exitCode: z.number().int(),
    // Retained for wire compatibility; synchronous exec never exposes a live
    // provider process. Interactive work uses the PTY API.
    running: z.literal(false),
    wallTimeSeconds: z.number().nonnegative(),
  }),
);

export type TerminalExecResponse = z.infer<typeof TerminalExecResponse>;

// --- A2 Terminal PTY control (output rides A1) -------------------------------
export const PtyOpenRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    cols: z.number().int().positive().max(500).default(80),
    rows: z.number().int().positive().max(300).default(24),
    cwd: primitives.string.default(""), // workspace-relative
    shell: z.string().optional(), // default: resolved login shell
  }),
);

export type PtyOpenRequest = z.infer<typeof PtyOpenRequest>;

export const PtyOpenResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ptyId: primitives.uuid,
    // output streams as terminal.pty.output.delta on the SSE channel the client holds
    streamVia: z.literal("sse-events"),
    supportsInput: primitives.boolean, // false on backends without writeStdin
  }),
);

export type PtyOpenResponse = z.infer<typeof PtyOpenResponse>;

export const PtyWriteRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ptyId: primitives.uuid,
    data: primitives.string,
  }),
); // utf-8 stdin

export type PtyWriteRequest = z.infer<typeof PtyWriteRequest>;

export const PtyResizeRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ptyId: primitives.uuid,
    cols: primitives.positiveInteger,
    rows: primitives.positiveInteger,
  }),
);

export type PtyResizeRequest = z.infer<typeof PtyResizeRequest>;

export const PtyCloseRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ ptyId: primitives.uuid }),
);

export type PtyCloseRequest = z.infer<typeof PtyCloseRequest>;

// Per-session structured-service capabilities (the Channel-A slice of the
// negotiation). The full SessionCapabilities doc already carries FileSystem /
// Terminal / Git blocks (P0.1); this is the compact projection the SDK mirrors.
export const SessionStructuredCapabilities = /* @__PURE__ */ defineSchema(() =>
  z.object({
    FileSystem: z.object({
      available: primitives.boolean,
      readOnly: primitives.boolean,
      root: primitives.string,
    }),
    Terminal: z.object({
      events: primitives.boolean, // command.output firehose (always on if a box exists)
      exec: primitives.boolean, // synchronous terminal exec
      pty: z.object({ available: primitives.boolean }), // interactive stdin (writeStdin)
    }),
    Git: z.object({ available: primitives.boolean, repos: z.array(primitives.string) }),
  }),
);

export type SessionStructuredCapabilities = z.infer<typeof SessionStructuredCapabilities>;
