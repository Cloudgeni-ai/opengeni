import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  INLINE_SKILLS_MAX,
  SKILL_MAX_FILES,
  SKILL_MAX_FILE_BYTES,
  isSafeSkillRelativePath,
  validateSkillTextFiles,
} from "../skill-files";
import { readSkillMetadata } from "../skill-metadata";

// Construct canonical Skill validators synchronously, but let browser bundlers
// discard their entire dependency graph (including YAML) for unrelated imports.
// Each transitive schema initializer needs a pure factory boundary: annotating
// only the leaf still retains it through eager parent Zod calls.
export function defineSkillContractSchema<Schema>(factory: () => Schema): Schema {
  return factory();
}

// One UTF-8 file inside a portable Skill folder. Paths are relative POSIX paths
// such as "SKILL.md" or "references/runbook.md".
export const SkillArtifactFile = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: z.string().min(1).max(512).refine(isSafeSkillRelativePath, {
      message: "skill file path must be a safe relative POSIX path without '..' segments",
    }),
    content: primitives.string.max(SKILL_MAX_FILE_BYTES),
  }),
);

export type SkillArtifactFile = z.infer<typeof SkillArtifactFile>;

// A portable Skill definition. Files own metadata; optional name/description
// inputs are consistency assertions, never competing values.
export const SkillArtifactDefinition = /* @__PURE__ */ defineSkillContractSchema(() =>
  z
    .object({
      name: z.string().min(1).max(64).optional(),
      description: z.string().min(1).max(1024).optional(),
      // Installation policy stays separate from session-owned Skill content.
      activationMode: z.enum(["workspace_managed", "session_selected"]).optional(),
      files: z.array(SkillArtifactFile).min(1).max(SKILL_MAX_FILES),
    })
    .transform((skill, ctx) => {
      const main = skill.files.find((file) => file.path === "SKILL.md");
      if (!main) {
        ctx.addIssue({
          code: "custom",
          message: "skill must include a top-level SKILL.md file",
          path: ["files"],
        });
        return z.NEVER;
      }
      let metadata: ReturnType<typeof readSkillMetadata>;
      try {
        validateSkillTextFiles(skill.files);
        metadata = readSkillMetadata(main.content);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "Invalid Skill frontmatter",
          path: ["files"],
        });
        return z.NEVER;
      }
      for (const key of ["name", "description"] as const) {
        if (skill[key] !== undefined && skill[key] !== metadata[key])
          ctx.addIssue({
            code: "custom",
            message: `Skill ${key} must match SKILL.md frontmatter`,
            path: [key],
          });
      }
      return { ...skill, ...metadata };
    }),
);

export type SkillArtifactDefinition = z.infer<typeof SkillArtifactDefinition>;

export type SkillArtifactDefinitionInput = z.input<typeof SkillArtifactDefinition>;

// Inline Skill content fixed onto one session at creation. Session readers can
// inspect it; it is configuration, never a secret store. Installation policy
// cannot become part of the session-owned artifact.
export const SessionSkill = /* @__PURE__ */ defineSkillContractSchema(() =>
  SkillArtifactDefinition.transform(({ activationMode: _activationMode, ...skill }) => skill),
);

export type SessionSkill = z.infer<typeof SessionSkill>;

export type SessionSkillInput = z.input<typeof SessionSkill>;

export const SessionSkills = /* @__PURE__ */ defineSkillContractSchema(() =>
  z
    .array(SessionSkill)
    .max(INLINE_SKILLS_MAX)
    .transform((skills, ctx) => {
      const selected = new Map<string, { fingerprint: string; skill: SessionSkill }>();
      for (const skill of skills) {
        const key = skill.name.toLowerCase();
        const fingerprint = JSON.stringify({
          description: skill.description ?? null,
          files: [...skill.files]
            .sort((left, right) => left.path.localeCompare(right.path))
            .map(({ path, content }) => ({ path, content })),
        });
        const existing = selected.get(key);
        if (!existing) {
          selected.set(key, { fingerprint, skill });
          continue;
        }
        if (existing.fingerprint !== fingerprint) {
          ctx.addIssue({
            code: "custom",
            message: `conflicting session skill definitions: ${skill.name}`,
          });
        }
      }
      return [...selected.values()].map(({ skill }) => skill);
    }),
);

/** No header synthesis: stored files must still pass the canonical contract. */
export const StoredSessionSkills = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.preprocess(projectStoredSkillMetadata, SessionSkills),
);

/**
 * `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/skills`: replace the
 * Skills a session carries itself. Each entry is validated like a session
 * create Skill (SKILL.md owns name and description). Uses the session's
 * `toolPolicyVersion` (shared CAS) and applies from the next attempt.
 */
export const UpdateSessionSkillsRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      skills: z.array(z.unknown()).max(INLINE_SKILLS_MAX),
      expectedVersion: primitives.positiveInteger,
    })
    .strict(),
);

export type UpdateSessionSkillsRequest = z.infer<typeof UpdateSessionSkillsRequest>;

/**
 * `POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove`:
 * remove attached repositories from a session and its child sessions. Each
 * entry names a repository by its URI; matching ignores letter case and a
 * trailing `.git`. Access ends on the next Git or GitHub call and the next
 * turn removes the repository folder from the sandbox.
 */
export const RemoveSessionResourcesRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      resources: z
        .array(
          z
            .object({
              kind: z.literal("repository"),
              uri: primitives.nonEmptyString,
            })
            .strict(),
        )
        .min(1)
        .max(32),
    })
    .strict(),
);

export type RemoveSessionResourcesRequest = z.infer<typeof RemoveSessionResourcesRequest>;

function projectStoredSkillMetadata(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((skill: unknown) => {
    if (!skill || typeof skill !== "object" || Array.isArray(skill)) return skill;
    const {
      name: _name,
      description: _description,
      ...definition
    } = skill as Record<string, unknown>;
    return definition;
  });
}
