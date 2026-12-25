import type { AccessGrant } from "@opengeni/contracts";
import { recordAuditEvent, requireFileForSubject, withSessionRlsActorContext } from "@opengeni/db";
import {
  hasPermission,
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  withheldFromTurnPerson,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { userContentSignedGetUrlOptions } from "../http/user-content";
import { FirstPartyMcpServer } from "./database-tool-failure";
import { ToolRefusal, turnPersonToolRefusal } from "./tool-refusal";

const emptyFilesSurfaceInput = z.object({});

const filesGetDownloadUrlInput = { fileId: z.string().uuid() };

/** Dedicated file MCP surface. The broad `opengeni` server never registers it. */
export function buildFilesMcpServer(
  deps: ApiRouteDeps,
  authority: AccessGrant | AccessGrantAuthorization,
): McpServer {
  const access = "grant" in authority ? authority : undefined;
  const grant = access ? access.grant : (authority as AccessGrant);
  const server = new FirstPartyMcpServer(
    { name: "opengeni-files", version: "1.0.0" },
    deps.observability,
    grant.workspaceId,
    () =>
      turnPersonToolRefusal(
        grant,
        withheldFromTurnPerson(grant, "files:read") ? "files:read" : null,
      ),
  );

  if (!hasPermission(grant.permissions, "files:read")) {
    server
      .registerTool(
        "__opengeni_empty_files_surface__",
        {
          description: "Internal disabled placeholder for an unauthorized files surface.",
          inputSchema: emptyFilesSurfaceInput,
        },
        async () => ({
          content: [{ type: "text" as const, text: '{"unavailable":true}' }],
        }),
      )
      .disable();
    return server;
  }

  server.registerTool(
    "files_get_download_url",
    {
      description: "Create a short-lived download URL for a ready file asset.",
      inputSchema: filesGetDownloadUrlInput,
    },
    async ({ fileId }) => {
      const actor = access
        ? await fileOwnerContextForAccess(deps, access, "files:read")
        : grant.principalKind === "agent_attempt"
          ? await fileOwnerContextForAgent(deps, grant, "files:read")
          : { subjectId: grant.subjectId, privateFileOwnerSubjectId: null };
      return withSessionRlsActorContext(actor, async () => {
        if (!deps.objectStorage) {
          throw new Error("object storage is not configured");
        }
        const file = await requireFileForSubject(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          fileId,
        });
        if (file.status !== "ready") {
          throw new ToolRefusal(`file is ${file.status}`);
        }
        const signed = await deps.objectStorage.createGetUrl({
          key: file.objectKey,
          ...userContentSignedGetUrlOptions(file.contentType, file.filename),
        });
        // Principal-facing signed URL issuance is a metadata-only audit
        // fact, awaited before the URL leaves the platform. Never the URL/key.
        await recordAuditEvent(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          action: "file.signed_url.issued",
          targetType: "workspace_file",
          targetId: file.id,
          metadata: {
            fileId: file.id,
            kind: "mcp_download",
            expiresAt: signed.expiresAt.toISOString(),
          },
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  file: {
                    id: file.id,
                    filename: file.filename,
                    safeFilename: file.safeFilename,
                    contentType: file.contentType,
                    sizeBytes: file.sizeBytes,
                    sha256: file.sha256,
                    status: file.status,
                    createdAt: file.createdAt,
                    updatedAt: file.updatedAt,
                  },
                  downloadUrl: {
                    url: signed.url,
                    expiresAt: signed.expiresAt.toISOString(),
                  },
                },
                null,
                2,
              ),
            },
          ],
        };
      });
    },
  );

  return server;
}
