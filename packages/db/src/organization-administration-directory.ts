import {
  ListOrganizationProductUsersResponse,
  OrganizationAdministrationOverview,
  OrganizationWorkspaceAccess,
  ORGANIZATION_WORKSPACE_PAGE_MAX,
  type ListOrganizationProductUsersResponse as ListOrganizationProductUsersResponseType,
  type OrganizationAdministrationOverview as OrganizationAdministrationOverviewType,
  type OrganizationWorkspaceAccess as OrganizationWorkspaceAccessType,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./database";
import { rawRows, setSubjectRlsContext, withRlsContext } from "./database";

/**
 * The organization administration directory reads one bounded page at a time
 * (migration 1699). `get_organization_administration_overview` takes its page
 * request from this transaction-local setting and clears it before anything
 * else, so a request applies to exactly one call.
 */
const PAGE_SETTING = "opengeni.organization_administration_page";

/** A page of the organization's shared workspaces, as the database takes it. */
export type OrganizationAdministrationPage = {
  /** Workspaces per page, 0-200; 0 reads only the organization summary. */
  limit?: number;
  /** The previous page's `nextCursor`, read with the same query. */
  cursor?: string;
  /** Case-insensitive part of a workspace name. */
  query?: string;
  /** Only this shared workspace. */
  workspaceId?: string;
  /** Access rows per workspace, 0-200 (default 100). */
  memberLimit?: number;
  /** A workspace's `membersNextCursor`; needs `workspaceId`. */
  memberCursor?: string;
  /** Only this organization member's access in each roster. */
  organizationMembershipId?: string;
  /** Only this subject's access in each roster (internal callers). */
  subjectId?: string;
};

/** A cursor that is not one this directory issued. */
export class InvalidOrganizationDirectoryCursorError extends Error {
  readonly code = "invalid_organization_directory_cursor";
  constructor() {
    super("invalid organization directory cursor");
    this.name = "InvalidOrganizationDirectoryCursorError";
  }
}

const WorkspacePosition = z.object({ name: z.string().max(1024), id: z.string().uuid() }).strict();
const MemberPosition = z.object({ key: z.string().max(4096), id: z.string().uuid() }).strict();

function encodeCursor(position: unknown): string {
  return Buffer.from(JSON.stringify(position), "utf8").toString("base64url");
}

function decodeCursor<T>(schema: z.ZodType<T>, cursor: string): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new InvalidOrganizationDirectoryCursorError();
  }
}

const RawWorkspace = z.object({ membersNext: MemberPosition.nullable() }).passthrough();
const RawOverview = z
  .object({
    workspaces: z.array(RawWorkspace),
    next: WorkspacePosition.nullable(),
  })
  .passthrough();

/** The page request the database reads, with cursors decoded. */
function pageRequest(page: OrganizationAdministrationPage): Record<string, unknown> {
  return {
    ...(page.limit === undefined ? {} : { limit: page.limit }),
    ...(page.cursor === undefined ? {} : { after: decodeCursor(WorkspacePosition, page.cursor) }),
    ...(page.query ? { query: page.query } : {}),
    ...(page.workspaceId === undefined ? {} : { workspaceId: page.workspaceId }),
    ...(page.memberLimit === undefined ? {} : { memberLimit: page.memberLimit }),
    ...(page.memberCursor === undefined
      ? {}
      : { memberAfter: decodeCursor(MemberPosition, page.memberCursor) }),
    ...(page.organizationMembershipId === undefined
      ? {}
      : { organizationMembershipId: page.organizationMembershipId }),
    ...(page.subjectId === undefined ? {} : { subjectId: page.subjectId }),
  };
}

/**
 * One page of the overview inside an RLS scope whose subject is the actor.
 * Raises 42501 unless the actor is an active owner or admin, P0002 for an
 * unknown organization or member, and 22023 for an invalid page.
 */
async function readOverviewPage(
  scopedDb: Database,
  input: { organizationId: string; actorSubjectId: string },
  page: OrganizationAdministrationPage,
): Promise<OrganizationAdministrationOverviewType> {
  const request = JSON.stringify(pageRequest(page));
  await scopedDb.execute(sql`select pg_catalog.set_config(${PAGE_SETTING}, ${request}, true)`);
  const [row] = await rawRows<{ result: unknown }>(
    scopedDb,
    sql`select get_organization_administration_overview(
      ${input.organizationId}::uuid,
      ${input.actorSubjectId}
    ) as result`,
  );
  const raw = RawOverview.parse(row?.result);
  return OrganizationAdministrationOverview.parse({
    ...raw,
    workspaces: raw.workspaces.map(({ membersNext, ...workspace }) => ({
      ...workspace,
      membersNextCursor: membersNext ? encodeCursor(membersNext) : null,
    })),
    nextCursor: raw.next ? encodeCursor(raw.next) : null,
  });
}

/**
 * Raises 42501 unless `subjectId` is an active owner or admin of the
 * organization (P0002 for an unknown one), share-locking the actor's
 * membership for the transaction like the full overview. It reads no
 * workspace page. Call inside an RLS scope for the organization.
 */
export async function assertOrganizationAdministrationAuthority(
  scopedDb: Database,
  organizationId: string,
  subjectId: string,
): Promise<void> {
  await scopedDb.execute(
    sql`select pg_catalog.set_config(${PAGE_SETTING}, '{"limit":0,"memberLimit":0}', true)`,
  );
  await scopedDb.execute(
    sql`select get_organization_administration_overview(${organizationId}::uuid, ${subjectId})`,
  );
}

/** The organization, its role catalog, its shared-workspace count and one page of them. */
export async function getOrganizationAdministrationOverview(
  db: Database,
  input: { organizationId: string; actorSubjectId: string; page?: OrganizationAdministrationPage },
): Promise<OrganizationAdministrationOverviewType> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      return await readOverviewPage(scopedDb, input, input.page ?? {});
    },
  );
}

/** One shared workspace with one page of its roster, or null when it is not one. */
export async function getOrganizationAdministrationWorkspace(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    workspaceId: string;
    memberCursor?: string;
    memberLimit?: number;
    organizationMembershipId?: string;
  },
): Promise<OrganizationWorkspaceAccessType | null> {
  const overview = await getOrganizationAdministrationOverview(db, {
    organizationId: input.organizationId,
    actorSubjectId: input.actorSubjectId,
    page: {
      limit: 1,
      workspaceId: input.workspaceId,
      ...(input.memberCursor === undefined ? {} : { memberCursor: input.memberCursor }),
      ...(input.memberLimit === undefined ? {} : { memberLimit: input.memberLimit }),
      ...(input.organizationMembershipId === undefined
        ? {}
        : { organizationMembershipId: input.organizationMembershipId }),
    },
  });
  const workspace = overview.workspaces[0];
  return workspace?.id === input.workspaceId ? OrganizationWorkspaceAccess.parse(workspace) : null;
}

/**
 * Every shared workspace, read page by page in one transaction. For callers
 * that need the whole inventory (pickers, Codex redemption); each page stays
 * bounded, the total grows with the organization.
 */
export async function listAllOrganizationAdministrationWorkspaces(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    memberLimit?: number;
    subjectId?: string;
  },
): Promise<OrganizationWorkspaceAccessType[]> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const workspaces: OrganizationWorkspaceAccessType[] = [];
      let cursor: string | undefined;
      do {
        const page = await readOverviewPage(scopedDb, input, {
          limit: ORGANIZATION_WORKSPACE_PAGE_MAX,
          memberLimit: input.memberLimit ?? 0,
          ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        workspaces.push(...page.workspaces);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      return workspaces;
    },
  );
}

/**
 * `list_organization_administration_members` answers people only; a request in
 * this transaction-local setting asks it for one page of product users
 * instead (migration 1716). It is read and cleared first, like PAGE_SETTING.
 */
const MEMBERS_SETTING = "opengeni.organization_administration_members";

const ProductUserPosition = z
  .object({ source: z.string().max(1024), key: z.string().max(4096), id: z.string().uuid() })
  .strict();
const RawProductUsers = z
  .object({
    productUsers: z.array(z.unknown()),
    next: ProductUserPosition.nullable(),
    total: z.number(),
  })
  .strict();

/**
 * One page of the organization's product users (`external_user:` members that
 * are not removed), by source and then name, for an active owner or admin.
 * Raises 42501 for anyone else and 22023 for an invalid request; a cursor this
 * directory did not issue raises InvalidOrganizationDirectoryCursorError.
 */
export async function listOrganizationProductUsers(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    query?: string;
    cursor?: string;
    limit?: number;
  },
): Promise<ListOrganizationProductUsersResponseType> {
  const request = JSON.stringify({
    kind: "product_users",
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(input.cursor === undefined
      ? {}
      : { after: decodeCursor(ProductUserPosition, input.cursor) }),
    ...(input.query?.trim() ? { query: input.query.trim() } : {}),
  });
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      await scopedDb.execute(
        sql`select pg_catalog.set_config(${MEMBERS_SETTING}, ${request}, true)`,
      );
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select list_organization_administration_members(
          ${input.organizationId}::uuid,
          ${input.actorSubjectId}
        ) as result`,
      );
      const raw = RawProductUsers.parse(row?.result);
      return ListOrganizationProductUsersResponse.parse({
        productUsers: raw.productUsers,
        nextCursor: raw.next ? encodeCursor(raw.next) : null,
        total: raw.total,
      });
    },
  );
}
