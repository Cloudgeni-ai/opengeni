import type { AttemptToolDefinition } from "@opengeni/codemode";
import { z } from "zod";
import {
  applySkillFileChanges,
  buildPortableSkillArtifact,
  PORTABLE_SKILL_MAX_FILES,
  type SkillTextFile,
} from "@opengeni/runtime/skill-library";

export type SkillSaveRequest = {
  operationId: string;
  skillId: string;
  expectedRevisionId: string | null;
  expectedScopeVersion: number;
  files: readonly SkillTextFile[];
  /** An explicit destination for a new Skill; omitted means this chat's own. */
  scope?: "personal" | "workspace";
  reason: string;
};

export type SkillSaveReceipt = {
  operationId: string;
  skillId: string;
  revisionId: string;
  outcome: "applied" | "pending" | "preserved";
  replayed: boolean;
};

const skillSaveArguments = z
  .object({
    operationId: z.uuid(),
    skillId: z.uuid(),
    expectedRevisionId: z.uuid().nullable(),
    expectedScopeVersion: z.number().int().nonnegative(),
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(1024),
            content: z.string(),
          })
          .strict(),
      )
      .max(PORTABLE_SKILL_MAX_FILES),
    deletions: z.array(z.string().min(1).max(1024)).max(PORTABLE_SKILL_MAX_FILES).optional(),
    scope: z.enum(["personal", "workspace"]).optional(),
    reason: z.string().min(1).max(2000),
  })
  .strict();

/** Persistence owns mode enforcement, replay, and the final compare-and-swap. */
export function createSkillSaveAttemptToolDefinition<Reader>(input: {
  /** Proves the live attempt for this one call; what it answers is whose private Skills the call may read. */
  authorize: () => Promise<Reader>;
  load: (
    skillId: string,
    revisionId: string,
    reader: Reader,
  ) => Promise<{
    revisionId: string;
    files: readonly SkillTextFile[];
  }>;
  save: (request: SkillSaveRequest, reader: Reader) => Promise<SkillSaveReceipt>;
}): AttemptToolDefinition {
  return {
    identity: { serverId: "opengeni", toolName: "skill_save" },
    modelName: "skill_save",
    codemodePath: ["opengeni", "skill_save"],
    title: "Save Skill text",
    description:
      "Create or edit a Skill for reusable procedures or context-specific preferences, not retrieval-only facts. Put its applicability in the SKILL.md description so the prompt index can guide skill_read; the full body is loaded when relevant. Use instruction_policy_save for short always-on rules: workspace rules or the person's own lasting preferences. Supply only changed UTF-8 text files and explicit deletions; omitted files are preserved. No sandbox is needed. Use the revision and scope version returned by Skill discovery for stale-write protection. For creation choose a new UUID, set expectedRevisionId to null and expectedScopeVersion to 1. The effective Skills setting governs publication: Automatic publishes, Review first saves a pending revision while the task continues, and Off prevents agent authoring. A Skill or change pending approval has no effect until someone who can manage it approves it, in Knowledge > Review or from its card in the chat where one is shown; an edited Skill keeps its current version until then. Say so when you report the receipt, without asking an approval question. A new Skill saves where this chat learns: personal in a private chat, workspace in a shared chat. Set scope only when the person wants it elsewhere: workspace for everyone in the workspace, or personal for only the person you act for. An edit keeps the Skill's own scope. An edit to an organization Skill needs a person who may manage it, and waits for their approval unless they sent this message and gave the chat full access. Another destination is not a workaround for learning restrictions.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string", format: "uuid" },
        skillId: { type: "string", format: "uuid" },
        expectedRevisionId: { type: ["string", "null"], format: "uuid" },
        expectedScopeVersion: { type: "integer", minimum: 0 },
        files: {
          type: "array",
          maxItems: PORTABLE_SKILL_MAX_FILES,
          items: {
            type: "object",
            properties: {
              path: { type: "string", minLength: 1, maxLength: 1024 },
              content: { type: "string" },
            },
            required: ["path", "content"],
            additionalProperties: false,
          },
        },
        deletions: {
          type: "array",
          maxItems: PORTABLE_SKILL_MAX_FILES,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        scope: {
          type: "string",
          enum: ["personal", "workspace"],
          description:
            "Only to save a new Skill somewhere other than this chat's default. Omit when editing.",
        },
        reason: { type: "string", minLength: 1, maxLength: 2000 },
      },
      required: [
        "operationId",
        "skillId",
        "expectedRevisionId",
        "expectedScopeVersion",
        "files",
        "reason",
      ],
      additionalProperties: false,
    },
    annotations: {
      title: "Save Skill text",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    source: "opengeni",
    approval: "none",
    execute: async (args) => {
      const reader = await input.authorize();
      // Some model calls stringify JSON null. Normalize only this nullable
      // creation sentinel, then validate before any revision lookup or write.
      // Missing, empty and malformed IDs must not silently become creation.
      const request = skillSaveArguments.parse({
        ...args,
        expectedRevisionId: args.expectedRevisionId === "null" ? null : args.expectedRevisionId,
      });
      const { skillId, expectedRevisionId } = request;
      // Expand the edit against its immutable base, not today's head. The
      // lifecycle can then replay an already committed operation before CAS.
      const current =
        expectedRevisionId === null ? null : await input.load(skillId, expectedRevisionId, reader);
      if (current && current.revisionId !== expectedRevisionId) {
        throw new Error("Skill edit base did not match the requested revision.");
      }
      const files = applySkillFileChanges(
        current?.files ?? [],
        request.files,
        request.deletions ?? [],
      );
      const artifact = buildPortableSkillArtifact(files);
      const output = await input.save(
        {
          operationId: request.operationId,
          skillId,
          expectedRevisionId,
          expectedScopeVersion: request.expectedScopeVersion,
          files: artifact.files,
          ...(request.scope ? { scope: request.scope } : {}),
          reason: request.reason,
        },
        reader,
      );
      return {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
      };
    },
  };
}
