import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AccessGrant,
  TASK_NOTE_LIST_DEFAULT_LIMIT,
  TASK_NOTE_LIST_MAX_LIMIT,
  TASK_NOTE_MAX_LIFETIME_DAYS,
  TASK_NOTE_REASON_MAX_BYTES,
  TASK_NOTE_TEXT_MAX_BYTES,
  WORK_CLAIM_CANONICAL_KEY_MAX_BYTES,
  WORK_CLAIM_DISPLAY_LABEL_MAX_BYTES,
  WORK_CLAIM_NAMESPACE_MAX_BYTES,
  WORK_CLAIM_VERSION_VALUE_MAX_BYTES,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  TaskNoteRefusedError,
  archiveTaskNote,
  createTaskNote,
  listTaskNotes,
  releaseWorkClaim,
  replaceTaskNote,
  upsertWorkClaim,
} from "@opengeni/db";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { taskNoteRefusalResult } from "./database-tool-failure";
import { ToolArgumentError } from "./tool-refusal";
import { type JsonResult, authorizeFirstPartySession } from "./tool-support";

export function registerTaskNoteTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const attemptClaims = () => {
    const resolved = exactAgentAttemptClaims(grant);
    if (!resolved || resolved.sessionId !== sessionId) {
      throw new Error("Exact signed task-note attempt authority is required.");
    }
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...resolved,
    };
  };
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  // A refusal the task-note routines raise becomes a typed, actionable result.
  const result = async (run: () => Promise<unknown>) => {
    try {
      return json(await run());
    } catch (error) {
      if (error instanceof TaskNoteRefusedError) return taskNoteRefusalResult(error);
      throw error;
    }
  };
  const boundedUtf8 = (maxBytes: number, label: string) =>
    z4
      .string()
      .min(1)
      .refine((value) => value === value.trim(), {
        message: `${label} must not have leading or trailing whitespace`,
      })
      .refine((value) => new TextEncoder().encode(value).byteLength <= maxBytes, {
        message: `${label} must be at most ${maxBytes} UTF-8 bytes`,
      });

  server.registerTool(
    "task_notes_list",
    {
      description:
        "Explicitly retrieve bounded, unexpired coordination notes shared by this session's root task tree. Notes are non-authoritative and are never injected into prompts automatically.",
      inputSchema: {
        includeArchived: z4.boolean().optional().default(false),
        limit: z4
          .number()
          .int()
          .min(1)
          .max(TASK_NOTE_LIST_MAX_LIMIT)
          .optional()
          .default(TASK_NOTE_LIST_DEFAULT_LIMIT),
      },
    },
    async ({ includeArchived, limit }) => {
      await authorize();
      return await result(
        async () =>
          await listTaskNotes(deps.db, {
            ...attemptClaims(),
            includeArchived,
            limit,
          }),
      );
    },
  );

  server.registerTool(
    "task_note_save",
    {
      description:
        "Save one bounded, expiring, non-authoritative coordination note for agents in this root task tree. Use a fresh operationId; exact retries of the same attempt and input replay safely.",
      inputSchema: {
        operationId: z4.string().uuid(),
        kind: z4.enum(["finding", "decision", "blocker", "ownership", "artifact", "handoff"]),
        text: boundedUtf8(TASK_NOTE_TEXT_MAX_BYTES, "Task note text"),
        expiresInDays: z4.number().int().min(1).max(TASK_NOTE_MAX_LIFETIME_DAYS),
      },
    },
    async ({ operationId, kind, text, expiresInDays }) => {
      await authorize();
      return await result(
        async () =>
          await createTaskNote(deps.db, {
            ...attemptClaims(),
            operationId,
            kind,
            text,
            expiresInDays,
          }),
      );
    },
  );

  server.registerTool(
    "task_note_archive",
    {
      description:
        "Archive a coordination note from this root task tree with optimistic version fencing. This preserves its immutable create receipt and records a separate archive receipt.",
      inputSchema: {
        operationId: z4.string().uuid(),
        noteId: z4.string().uuid(),
        expectedVersion: z4.number().int().min(1).max(1),
        reason: boundedUtf8(TASK_NOTE_REASON_MAX_BYTES, "Task note archive reason"),
      },
    },
    async ({ operationId, noteId, expectedVersion, reason }) => {
      await authorize();
      return await result(
        async () =>
          await archiveTaskNote(deps.db, {
            ...attemptClaims(),
            operationId,
            noteId,
            expectedVersion,
            reason,
          }),
      );
    },
  );

  server.registerTool(
    "task_note_replace",
    {
      description:
        "Atomically correct one exact active coordination note: archive the old immutable note and create a fresh linked replacement. Exact retries replay safely; stale versions or changed input fail closed.",
      inputSchema: {
        operationId: z4.string().uuid(),
        replacedNoteId: z4.string().uuid(),
        expectedReplacedVersion: z4.number().int().min(1).max(1),
        replacementKind: z4.enum([
          "finding",
          "decision",
          "blocker",
          "ownership",
          "artifact",
          "handoff",
        ]),
        replacementText: boundedUtf8(TASK_NOTE_TEXT_MAX_BYTES, "Task note replacement text"),
        replacementExpiresInDays: z4.number().int().min(1).max(TASK_NOTE_MAX_LIFETIME_DAYS),
        reason: boundedUtf8(TASK_NOTE_REASON_MAX_BYTES, "Task note replacement reason"),
      },
    },
    async ({
      operationId,
      replacedNoteId,
      expectedReplacedVersion,
      replacementKind,
      replacementText,
      replacementExpiresInDays,
      reason,
    }) => {
      await authorize();
      return await result(
        async () =>
          await replaceTaskNote(deps.db, {
            ...attemptClaims(),
            operationId,
            replacedNoteId,
            expectedReplacedVersion,
            replacementKind,
            replacementText,
            replacementExpiresInDays,
            reason,
          }),
      );
    },
  );
}

export function registerWorkClaimTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const attemptClaims = () => {
    const resolved = exactAgentAttemptClaims(grant);
    if (!resolved || resolved.sessionId !== sessionId) {
      throw new Error("Exact signed work-claim attempt authority is required.");
    }
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...resolved,
    };
  };
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };

  server.registerTool(
    "work_claim_upsert",
    {
      description:
        "Create or refresh one typed, non-exclusive claim describing this session's current external work. Claims are advisory evidence, never locks or authority. Use stable public identifiers only; never put credentials, tokens, or other secrets in claim fields. expectedRevision=0 creates a new active claim; refreshing an existing active claim requires its exact revision. Use a fresh operationId; an exact retry from a replacement attempt on the same logical turn replays safely.",
      inputSchema: {
        operationId: z4.string().uuid(),
        expectedRevision: z4.number().int().min(0),
        subjectNamespace: z4.string().min(1).max(WORK_CLAIM_NAMESPACE_MAX_BYTES),
        subjectType: z4.enum([
          "repository",
          "branch",
          "pull_request",
          "issue",
          "artifact",
          "release",
          "ci_run",
          "other",
        ]),
        canonicalKey: z4.string().min(1).max(WORK_CLAIM_CANONICAL_KEY_MAX_BYTES),
        displayLabel: z4.string().min(1).max(WORK_CLAIM_DISPLAY_LABEL_MAX_BYTES).optional(),
        role: z4.enum(["working", "reviewing", "monitoring", "delivering"]),
        versionKind: z4
          .enum([
            "git_commit",
            "branch_head",
            "pull_request_head",
            "artifact_version",
            "release_version",
            "ci_run",
            "other",
          ])
          .optional(),
        versionValue: z4.string().min(1).max(WORK_CLAIM_VERSION_VALUE_MAX_BYTES).optional(),
      },
    },
    async ({
      operationId,
      expectedRevision,
      subjectNamespace,
      subjectType,
      canonicalKey,
      displayLabel,
      role,
      versionKind,
      versionValue,
    }) => {
      await authorize();
      if ((versionKind === undefined) !== (versionValue === undefined)) {
        throw new ToolArgumentError(
          "work_claim_upsert versionKind and versionValue must be supplied together",
        );
      }
      return json(
        await upsertWorkClaim(deps.db, {
          ...attemptClaims(),
          operationId,
          expectedRevision,
          subjectNamespace,
          subjectType,
          canonicalKey,
          ...(displayLabel === undefined ? {} : { displayLabel }),
          role,
          ...(versionKind && versionValue
            ? { version: { kind: versionKind, value: versionValue } }
            : {}),
        }),
      );
    },
  );

  server.registerTool(
    "work_claim_release",
    {
      description:
        "Release one exact active claim owned by this session. This records an immutable receipt and does not affect other sessions claiming the same subject. Use a fresh operationId and the claim's exact revision.",
      inputSchema: {
        operationId: z4.string().uuid(),
        claimId: z4.string().uuid(),
        expectedRevision: z4.number().int().min(1),
        reason: z4.enum([
          "completed",
          "cancelled",
          "failed",
          "superseded",
          "no_longer_active",
          "corrected",
          "external_state_changed",
          "other",
        ]),
      },
    },
    async ({ operationId, claimId, expectedRevision, reason }) => {
      await authorize();
      return json(
        await releaseWorkClaim(deps.db, {
          ...attemptClaims(),
          operationId,
          claimId,
          expectedRevision,
          reason,
        }),
      );
    },
  );
}
