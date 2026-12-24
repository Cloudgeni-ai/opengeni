import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccessGrant, Permission } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  projectSourceSessionId,
  resolveNewProjectAudience,
} from "@opengeni/core";
import {
  createChannel,
  deleteChannel,
  getChannel,
  listChannels,
  reorderChannels,
  requireSession,
  setSessionChannel,
  updateChannel,
} from "@opengeni/db";
import {
  AvatarInput,
  PROJECT_AVATAR_TOOL_GUIDANCE,
  projectAvatarFromToolInput,
} from "./session-profile-tools";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import { type JsonResult, authorizeFirstPartySession } from "./tool-support";

const projectIdSchema = z4.string().uuid();
const nameSchema = z4.string().trim().min(1).max(80);
const descriptionSchema = z4.string().max(2000);

const projectGetInput = { projectId: projectIdSchema };

const projectCreateInput = {
  name: nameSchema,
  description: descriptionSchema.optional(),
  avatar: AvatarInput,
};

const projectUpdateInput = {
  projectId: projectIdSchema,
  name: nameSchema.optional(),
  description: descriptionSchema.nullable().optional(),
  avatar: AvatarInput,
  pinned: z4.boolean().optional(),
};

const projectReorderInput = { projectIds: z4.array(projectIdSchema).min(1).max(200) };

const projectDeleteInput = { projectId: projectIdSchema };

const sessionSetProjectInput = {
  sessionId: z4.string().uuid(),
  projectId: projectIdSchema.nullable(),
};

export function registerProjectTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  json: JsonResult,
): void {
  if (can("sessions:read")) {
    server.registerTool(
      "project_list",
      {
        description:
          "List workspace-shared projects in sidebar order (pinned first). Projects group sessions in the user's sidebar; they do not change execution or access. Use before creating a project to reuse an existing group.",
        inputSchema: {},
      },
      async () => json({ projects: await listChannels(deps.db, grant.workspaceId) }),
    );
    server.registerTool(
      "project_get",
      {
        description:
          "Read one workspace project: name, description, avatar, pin state and order. Use sessions_list with projectId to find its visible sessions.",
        inputSchema: projectGetInput,
      },
      async ({ projectId }) => {
        const project = await getChannel(deps.db, grant.workspaceId, projectId);
        if (!project) throw new ToolArgumentError("Project not found");
        return json({ project });
      },
    );
  }
  if (can("sessions:create")) {
    server.registerTool(
      "project_create",
      {
        description: `Create a workspace-shared sidebar group for related sessions. A project is organizational metadata, not a repository, working directory, or inherited agent configuration. ${PROJECT_AVATAR_TOOL_GUIDANCE}`,
        inputSchema: projectCreateInput,
      },
      async ({ name, description, avatar }) => {
        const exactAvatar = await projectAvatarFromToolInput(deps, grant, avatar);
        // A project made in an Only me chat is Only me, so that chat fits it.
        const audience = await resolveNewProjectAudience({
          db: deps.db,
          settings: deps.settings,
          grant,
          requested: undefined,
          sourceSessionId: projectSourceSessionId(grant),
        });
        return json({
          project: await createChannel(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            name,
            description: description ?? null,
            avatar: exactAvatar ?? null,
            createdBy: grant.subjectId,
            audience,
          }),
        });
      },
    );
    server.registerTool(
      "project_update",
      {
        description: `Rename, describe, set the avatar of, or pin/unpin a workspace project. Its name, description, avatar and pin state are shared by everyone in the workspace. Omitted fields stay unchanged; null clears the description. ${PROJECT_AVATAR_TOOL_GUIDANCE}`,
        inputSchema: projectUpdateInput,
      },
      async ({ projectId, avatar, ...update }) => {
        const exactAvatar = await projectAvatarFromToolInput(deps, grant, avatar);
        const project = await updateChannel(deps.db, grant.workspaceId, projectId, {
          ...update,
          ...(exactAvatar !== undefined ? { avatar: exactAvatar } : {}),
        });
        if (!project) throw new ToolArgumentError("Project not found");
        return json({ project });
      },
    );
    server.registerTool(
      "project_reorder",
      {
        description:
          "Replace the shared sidebar project order. Pass every current project ID exactly once, from project_list. Pinned projects still appear first. If projects changed, list again before retrying.",
        inputSchema: projectReorderInput,
      },
      async ({ projectIds }) => {
        const projects = await reorderChannels(deps.db, grant.workspaceId, projectIds);
        if (!projects)
          throw new ToolRefusal(
            "Projects changed or order is invalid; call project_list and retry",
          );
        return json({ projects });
      },
    );
    server.registerTool(
      "project_delete",
      {
        description:
          "Delete a workspace-shared project. Its sessions are preserved and become unfiled; no running work is stopped.",
        inputSchema: projectDeleteInput,
      },
      async ({ projectId }) => {
        if (!(await deleteChannel(deps.db, grant.workspaceId, projectId)))
          throw new ToolArgumentError("Project not found");
        return json({ ok: true, projectId });
      },
    );
  }
  if (can("sessions:control")) {
    server.registerTool(
      "session_set_project",
      {
        description:
          "File a session into a workspace project, or pass projectId=null to unfile it. Projects group root sessions in the user's sidebar. Filing changes organization only, not visibility, instructions, runtime, or history.",
        inputSchema: sessionSetProjectInput,
      },
      async ({ sessionId, projectId }) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.control");
        await requireSession(deps.db, grant.workspaceId, sessionId);
        if (
          !(await setSessionChannel(deps.db, {
            workspaceId: grant.workspaceId,
            sessionId,
            channelId: projectId,
          }))
        )
          throw new ToolArgumentError("Session not found");
        return json({ ok: true, sessionId, projectId });
      },
    );
  }
}
