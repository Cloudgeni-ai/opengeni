import { withAccessGrantSessionRlsContext } from "../access-grant-rls";
import { createHash } from "node:crypto";
import {
  COMPANY_BRAIN_INSPECTOR_CURSOR_MAX_CHARS,
  COMPANY_BRAIN_INSPECTOR_DEFAULT_LIMIT,
  COMPANY_BRAIN_INSPECTOR_MAX_LIMIT,
  CompanyBrainContextReceiptPage,
  type CompanyBrainKnowledgeProposalPage,
  CompanyBrainOkfPackage,
  WORKSPACE_STATE_KNOWLEDGE_SAMPLE_LIMIT,
  type WorkspaceInstructionPolicyRevision,
} from "@opengeni/contracts";
import {
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  knowledgeContextForAccess,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  getCurrentPreferenceRegistryGovernanceMetadata,
  getWorkspace,
  getWorkspaceInstructionPolicyRevision,
  inspectCompanyBrainContextReceipts,
  listActivatedCompanyBrainPolicyRevisionIds,
  listCompanyBrainPreferenceGuidance,
  listCompanyProfile,
  listWorkspaceInstructionPolicyRevisions,
  listKnowledgeEntries,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { createCompanyBrainOkfPackage, serializeCompanyBrainOkf } from "../company-brain-okf";
import { projectWorkspaceState } from "../workspace-state-projection";
import { USER_CONTENT_SECURITY_HEADERS } from "../http/user-content";
import { parseRequestQuery } from "../http/request-body";

const inspectorQuery = z
  .object({
    attemptId: z.string().uuid().optional(),
    cursor: z.string().min(1).max(COMPANY_BRAIN_INSPECTOR_CURSOR_MAX_CHARS).optional(),
    limit: z.coerce
      .number()
      .int()
      .positive()
      .max(COMPANY_BRAIN_INSPECTOR_MAX_LIMIT)
      .default(COMPANY_BRAIN_INSPECTOR_DEFAULT_LIMIT),
  })
  .strict()
  .refine((value) => !(value.attemptId && value.cursor), {
    message: "attemptId cannot be combined with cursor",
  });

const NO_KNOWLEDGE_PROPOSALS: CompanyBrainKnowledgeProposalPage = {
  proposals: [],
  truncatedForCount: false,
  truncatedForResponseBytes: false,
  // The size of this answer itself.
  responseBytes: 95,
};

type ReceiptCursor = { createdAt: string; id: string };

function receiptCursorScope(workspaceId: string, subjectId: string): string {
  return createHash("sha256")
    .update("opengeni:company-brain-context-receipts:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(subjectId)
    .digest("hex");
}

function encodeReceiptCursor(
  workspaceId: string,
  subjectId: string,
  cursor: ReceiptCursor,
): string {
  return Buffer.from(
    JSON.stringify({ v: 1, s: receiptCursorScope(workspaceId, subjectId), ...cursor }),
    "utf8",
  ).toString("base64url");
}

function decodeReceiptCursor(value: string, workspaceId: string, subjectId: string): ReceiptCursor {
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("encoding");
    const decoded = z
      .object({
        v: z.literal(1),
        s: z.string().regex(/^[0-9a-f]{64}$/u),
        createdAt: z.string().datetime(),
        id: z.string().uuid(),
      })
      .strict()
      .parse(JSON.parse(bytes.toString("utf8")));
    if (decoded.s !== receiptCursorScope(workspaceId, subjectId)) {
      throw new HTTPException(409, { message: "context receipt cursor belongs to another scope" });
    }
    return { createdAt: decoded.createdAt, id: decoded.id };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(400, { message: "context receipt cursor is invalid" });
  }
}

async function readCompanyBrainPackage(
  deps: ApiRouteDeps,
  input: {
    workspaceId: string;
    accountId: string;
    subjectId: string;
    canInspectKnowledge: boolean;
    access: AccessGrantAuthorization;
  },
) {
  const generatedAt = new Date().toISOString();
  const [
    workspace,
    instructionPolicies,
    companyProfile,
    preferences,
    currentPreferences,
    knowledge,
  ] = await Promise.all([
    getWorkspace(deps.db, input.workspaceId),
    listWorkspaceInstructionPolicyRevisions(deps.db, input.workspaceId, { limit: 100 }),
    listCompanyProfile(deps.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      limit: 100,
    }),
    listCompanyBrainPreferenceGuidance(deps.db, {
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
    }),
    getCurrentPreferenceRegistryGovernanceMetadata(deps.db, {
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
    }),
    input.canInspectKnowledge
      ? withAccessGrantSessionRlsContext(deps, input.access.grant, async () =>
          listKnowledgeEntries(
            deps.db,
            await knowledgeContextForAccess(deps, input.access, "documents:search"),
            { limit: WORKSPACE_STATE_KNOWLEDGE_SAMPLE_LIMIT, view: "published" },
          ),
        )
      : Promise.resolve(null),
  ]);
  if (!workspace) throw new HTTPException(404, { message: "workspace not found" });

  const listedRevisionIds = new Set(instructionPolicies.revisions.map((revision) => revision.id));
  const missingActiveIds = instructionPolicies.activeHeads
    .map((head) => head.revisionId)
    .filter((revisionId) => !listedRevisionIds.has(revisionId));
  const activeInstructionPolicyRevisions: WorkspaceInstructionPolicyRevision[] = [
    ...instructionPolicies.revisions.filter((revision) =>
      instructionPolicies.activeHeads.some((head) => head.revisionId === revision.id),
    ),
    ...(await Promise.all(
      missingActiveIds.map((revisionId) =>
        getWorkspaceInstructionPolicyRevision(deps.db, input.workspaceId, revisionId),
      ),
    )),
  ];
  const activatedInstructionPolicyRevisionIds = await listActivatedCompanyBrainPolicyRevisionIds(
    deps.db,
    {
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
      revisionIds: [...instructionPolicies.revisions, ...activeInstructionPolicyRevisions].map(
        (revision) => revision.id,
      ),
    },
  );

  const state = projectWorkspaceState({
    workspaceId: input.workspaceId,
    generatedAt,
    workspaceAgentInstructions: workspace.agentInstructions,
    policies: instructionPolicies,
    preferences: currentPreferences,
    knowledge,
    attemptGovernance: null,
  });
  return createCompanyBrainOkfPackage({
    workspaceId: input.workspaceId,
    generatedAt,
    companyProfile,
    instructionPolicies,
    activeInstructionPolicyRevisions,
    activatedInstructionPolicyRevisionIds,
    preferences,
    knowledge: state.knowledge,
  });
}

export function registerCompanyBrainRoutes(app: Hono, deps: ApiRouteDeps): void {
  const base = "/v1/workspaces/:workspaceId/company-brain";

  app.get(base, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const result = await readCompanyBrainPackage(deps, {
      workspaceId,
      accountId: grant.accountId,
      subjectId: grant.subjectId,
      canInspectKnowledge: hasPermission(grant.permissions, "documents:search"),
      access,
    });
    context.header("cache-control", "private, no-store");
    return context.json(CompanyBrainOkfPackage.parse(result));
  });

  app.get(`${base}/export`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const result = await readCompanyBrainPackage(deps, {
      workspaceId,
      accountId: grant.accountId,
      subjectId: grant.subjectId,
      canInspectKnowledge: hasPermission(grant.permissions, "documents:search"),
      access,
    });
    context.header("cache-control", "private, no-store");
    context.header("content-type", "text/markdown; charset=utf-8");
    context.header(
      "content-disposition",
      `attachment; filename="company-brain-${workspaceId}.okf.md"`,
    );
    for (const [name, value] of Object.entries(USER_CONTENT_SECURITY_HEADERS)) {
      context.header(name, value);
    }
    return context.body(serializeCompanyBrainOkf(result));
  });

  app.get(`${base}/context-receipts`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "workspace:read",
    );
    const { grant } = access;
    const parsed = parseRequestQuery(inspectorQuery, context.req.query(), {
      status: 400,
      message: "invalid context receipt query",
    });
    const before = parsed.cursor
      ? decodeReceiptCursor(parsed.cursor, workspaceId, grant.subjectId)
      : undefined;
    const rows = await inspectCompanyBrainContextReceipts(deps.db, {
      workspaceId,
      subjectId: grant.subjectId,
      ...(parsed.attemptId ? { attemptId: parsed.attemptId } : {}),
      ...(before ? { before } : {}),
      limit: parsed.attemptId ? 1 : parsed.limit + 1,
    });
    const hasMore = !parsed.attemptId && rows.length > parsed.limit;
    const receipts = rows.slice(0, parsed.limit);
    const tail = receipts.at(-1);
    const response = CompanyBrainContextReceiptPage.parse({
      receipts,
      hasMore,
      nextCursor:
        hasMore && tail
          ? encodeReceiptCursor(workspaceId, grant.subjectId, {
              createdAt: tail.createdAt,
              id: tail.id,
            })
          : null,
    });
    context.header("cache-control", "private, no-store");
    return context.json(response);
  });

  // A public SDK call that hosts may still make. Change proposals belonged to
  // the first Knowledge store, whose tables go; nothing makes them any more.
  app.get(`${base}/knowledge-proposals`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    await requireAccessGrant(context, deps, workspaceId, "documents:search");
    parseRequestQuery(
      z.coerce
        .number()
        .int()
        .positive()
        .max(COMPANY_BRAIN_INSPECTOR_MAX_LIMIT)
        .default(COMPANY_BRAIN_INSPECTOR_DEFAULT_LIMIT),
      context.req.query("limit"),
      { status: 400, message: "invalid proposal limit" },
    );
    context.header("cache-control", "private, no-store");
    return context.json(NO_KNOWLEDGE_PROPOSALS);
  });
}
