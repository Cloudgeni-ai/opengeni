import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PublicSkillSourcesDisabledError } from "@opengeni/core";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import type { OrganizationActionContext } from "../organization-mcp/caller";
import {
  action,
  callerKey,
  errorEnvelope,
  errorMessage,
  failure,
  inWorkspace,
  stableUuid,
  tool,
} from "./call-context";
import { SkillsSyncInput, WorkspaceOnlyInput } from "./inputs";
import { json } from "../organization-mcp/results";

type SkillSummary = {
  id: string;
  stableKey: string;
  scope: string;
  scopeVersion: number;
  activeRevisionId: string | null;
  revisionId: string | null;
  title: string | null;
  description: string | null;
  status: string;
  pendingRevisionIds?: string[];
};

async function listAllSkills(
  context: OrganizationActionContext,
  workspaceId: string,
): Promise<{ ok: true; skills: SkillSummary[] } | { ok: false; result: CallToolResult }> {
  const skills: SkillSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const listed = await action(context, "listWorkspaceSkills", {
      pathParameters: { workspaceId },
      query: { limit: 250, ...(cursor ? { cursor } : {}) },
    });
    if (!listed.ok) return listed;
    const body = listed.body as {
      skills?: SkillSummary[];
      nextCursor?: string | null;
    };
    skills.push(...(body.skills ?? []));
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }
  return { ok: true, skills };
}

/** The `name:` in a SKILL.md frontmatter, or null when there is none to read. */
export function skillFrontmatterName(content: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
  if (!match) return null;
  const line = /^name:\s*(.+)$/mu.exec(match[1]!);
  return line ? line[1]!.trim().replace(/^["']|["']$/gu, "") : null;
}

export function skillKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 96);
}

function sameFiles(
  left: ReadonlyArray<{ path: string; content: string }>,
  right: ReadonlyArray<{ path: string; content: string }>,
): boolean {
  const key = (files: ReadonlyArray<{ path: string; content: string }>) =>
    JSON.stringify([...files].map(({ path, content }) => [path, content]).sort());
  return key(left) === key(right);
}

/**
 * Save Skill folders as the caller, one result each: Personal unless `scope`
 * says otherwise, following the workspace's Agent learning setting (Review
 * first leaves them pending), and skipping unchanged ones.
 */
async function uploadSkills(
  context: OrganizationActionContext,
  workspaceId: string,
  listed: SkillSummary[],
  scope: "user" | "workspace" | "organization",
  uploads: ReadonlyArray<{
    name?: string | undefined;
    files: ReadonlyArray<{ path: string; content: string }>;
  }>,
  reason: string,
): Promise<Array<Record<string, unknown>>> {
  const results: Array<Record<string, unknown>> = [];
  // Two folders naming the same Skill would save over each other in one sync.
  const seen = new Set<string>();
  for (const upload of uploads) {
    const main = upload.files.find((file) => file.path === "SKILL.md");
    const name = upload.name ?? (main ? skillFrontmatterName(main.content) : null);
    if (!main) {
      results.push({
        name: upload.name ?? null,
        status: "invalid",
        error: "The folder has no SKILL.md.",
      });
      continue;
    }
    if (!name) {
      results.push({
        name: null,
        status: "invalid",
        error: "SKILL.md needs YAML frontmatter between --- lines with name: and description:.",
      });
      continue;
    }
    const stableKey = skillKey(name);
    if (!stableKey) {
      results.push({
        name,
        status: "invalid",
        error: "The Skill's name needs letters or digits.",
      });
      continue;
    }
    if (seen.has(stableKey)) {
      results.push({
        name,
        status: "invalid",
        error: "Another folder in this sync has a Skill with the same name.",
      });
      continue;
    }
    seen.add(stableKey);
    const current = listed.find((skill) => skill.stableKey === stableKey && skill.scope === scope);
    if (current) {
      const read = await action(context, "readWorkspaceSkill", {
        pathParameters: { workspaceId, skillId: current.id },
      });
      const files = read.ok
        ? ((
            read.body as {
              files?: Array<{ path: string; content: string }>;
            }
          ).files ?? [])
        : null;
      if (files && sameFiles(files, upload.files)) {
        results.push({
          name: stableKey,
          status: "unchanged",
          skillId: current.id,
        });
        continue;
      }
    }
    const filesDigest = createHash("sha256").update(JSON.stringify(upload.files)).digest("hex");
    const skillId =
      current?.id ?? stableUuid("mcp-skill", workspaceId, callerKey(context), scope, stableKey);
    // The exact head the lifecycle checks: its active revision (null while
    // only a pending one exists) and scope version; a new Skill starts at 1.
    const expectedRevisionId = current ? current.activeRevisionId : null;
    const operationId = stableUuid(
      "mcp-skill-save",
      workspaceId,
      callerKey(context),
      skillId,
      String(expectedRevisionId),
      filesDigest,
    );
    const saved = await action(context, "saveWorkspaceSkill", {
      pathParameters: { workspaceId },
      body: {
        operationId,
        skillId,
        expectedRevisionId,
        expectedScopeVersion: current ? current.scopeVersion : 1,
        scope,
        stableKey,
        files: upload.files,
        deletions: [],
        reason,
      },
    });
    if (!saved.ok) {
      const envelope = errorEnvelope(saved.body);
      results.push({
        name: stableKey,
        status:
          saved.status === 409
            ? "conflict"
            : saved.status === 400 || saved.status === 422
              ? "invalid"
              : "failed",
        error: envelope.message ?? errorMessage(saved.status ?? 0, saved.body),
      });
      continue;
    }
    const receipt = saved.body as {
      outcome?: string;
      skillId?: string;
      revisionId?: string;
    };
    results.push({
      name: stableKey,
      status: receipt.outcome === "pending" ? "pending_review" : current ? "updated" : "created",
      skillId: receipt.skillId ?? skillId,
      ...(receipt.revisionId ? { revisionId: receipt.revisionId } : {}),
    });
  }
  return results;
}

export const skillsSync = tool({
  name: "skills_sync",
  title: "Sync Skills",
  description:
    "Upload local Skill folders to Opengeni, sync every Skill folder of a GitHub repository (direction repository, read at one commit), or pull the workspace's Skills to write locally. Uploads and syncs are Personal unless you pass scope, follow the workspace's Agent learning setting (Review first leaves them waiting for the person's review), skip unchanged Skills and report each Skill's result.",
  input: SkillsSyncInput,
  readOnly: false,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const listed = await listAllSkills(context, workspaceId);
      if (!listed.ok) return listed.result;
      if (args.direction === "pull") {
        const wanted = args.names ? new Set(args.names.map(skillKey)) : null;
        const pulled: unknown[] = [];
        for (const summary of listed.skills) {
          if (wanted && !wanted.has(summary.stableKey)) continue;
          if (pulled.length >= 100) break;
          const read = await action(context, "readWorkspaceSkill", {
            pathParameters: { workspaceId, skillId: summary.id },
          });
          if (!read.ok) {
            pulled.push({ name: summary.stableKey, status: "unreadable" });
            continue;
          }
          const skill = read.body as {
            files?: unknown;
            scope?: unknown;
            status?: unknown;
          };
          pulled.push({
            name: summary.stableKey,
            scope: skill.scope,
            status: skill.status,
            files: skill.files,
          });
        }
        return json({ skills: pulled });
      }
      if (args.direction === "repository") {
        if (!args.repository) return failure("Pass repository: a GitHub repository or folder URL.");
        if (!context.readSkillRepository) {
          return failure("Syncing from a repository isn't available on this server.");
        }
        let snapshot: Awaited<ReturnType<NonNullable<typeof context.readSkillRepository>>>;
        try {
          snapshot = await context.readSkillRepository(args.repository);
        } catch (error) {
          if (error instanceof PublicSkillSourcesDisabledError) {
            return failure(
              "Syncing from a public repository is turned off on this server. Upload the Skills from a local checkout instead (direction: upload).",
            );
          }
          if (error instanceof HTTPException && error.status === 429) {
            return failure(
              "GitHub's request limit for this server has been reached. Try again after it resets, or upload the Skills from a local checkout.",
            );
          }
          return failure(
            error instanceof Error && error.message
              ? `Couldn't read the repository: ${error.message}`
              : "Couldn't read the repository.",
          );
        }
        const source = `${snapshot.owner}/${snapshot.repository}@${snapshot.commit.slice(0, 12)}`;
        const results = await uploadSkills(
          context,
          workspaceId,
          listed.skills,
          args.scope,
          snapshot.skills.map((skill) => ({ files: skill.files })),
          `Synced from ${source}`,
        );
        snapshot.skills.forEach((skill, index) => {
          if (results[index]) results[index] = { ...results[index], path: skill.path };
        });
        return json({
          scope: args.scope,
          repository: `https://github.com/${snapshot.owner}/${snapshot.repository}`,
          commit: snapshot.commit,
          results: [
            ...results,
            ...snapshot.skipped.map((skip) => ({
              path: skip.path,
              status: "invalid",
              error: skip.reason,
            })),
          ],
          ...(snapshot.truncated
            ? {
                note: "Only the first 50 Skill folders were synced. Sync a folder URL for the rest.",
              }
            : results.some((result) => result.status === "pending_review")
              ? {
                  note: "Skills waiting for review appear on the Skills page in Opengeni for the person to approve.",
                }
              : {}),
        });
      }
      if (args.skills.length === 0) return failure("Pass skills to upload.");
      const results = await uploadSkills(
        context,
        workspaceId,
        listed.skills,
        args.scope,
        args.skills,
        "Uploaded from a connected agent",
      );
      return json({
        scope: args.scope,
        results,
        ...(results.some((result) => result.status === "pending_review")
          ? {
              note: "Skills waiting for review appear on the Skills page in Opengeni for the person to approve.",
            }
          : {}),
      });
    }),
});

export const skillsList = tool({
  name: "skills_list",
  title: "List Skills",
  description:
    "List the workspace's Skills (Personal, workspace and organization) without their files.",
  input: WorkspaceOnlyInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const listed = await listAllSkills(context, workspaceId);
      return listed.ok ? json({ skills: listed.skills }) : listed.result;
    }),
});
