import type { SocialPost, SocialProvider } from "@opengeni/contracts";
import { type SQL, and, desc, eq, gte, inArray } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import {
  type CreateSocialPostInput,
  requireSocialConnection,
  withSocialConnectionSubjectRls,
} from "./connections";

export async function createSocialPost(
  db: Database,
  input: CreateSocialPostInput,
): Promise<SocialPost> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) await setSubjectRlsContext(scopedDb, input.subjectId);
      const connection = await requireSocialConnection(
        scopedDb,
        input.workspaceId,
        input.connectionId,
        input.subjectId,
      );
      const [row] = await scopedDb
        .insert(schema.socialPosts)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          provider: connection.provider,
          externalPostId: input.externalPostId ?? null,
          url: input.url ?? null,
          authorHandle: input.authorHandle ?? connection.accountHandle,
          text: input.text,
          publishedAt: input.publishedAt,
          metrics: input.metrics ?? {},
          raw: input.raw ?? {},
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create social post");
      }
      return mapSocialPost(row);
    },
  );
}

/**
 * Idempotent bulk ingest for provider sync: rows already present under the
 * (workspace, connection, external post id) unique index are skipped, so a
 * scheduled re-sync never duplicates or fails.
 */
export async function recordSyncedSocialPosts(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    subjectId?: string | null;
    posts: Array<{
      externalPostId: string;
      url?: string | null;
      authorHandle?: string | null;
      text: string;
      publishedAt: Date;
      metrics?: Record<string, number>;
      raw?: Record<string, unknown>;
    }>;
  },
): Promise<{ inserted: number; skipped: number }> {
  if (input.posts.length === 0) {
    return { inserted: 0, skipped: 0 };
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) await setSubjectRlsContext(scopedDb, input.subjectId);
      const connection = await requireSocialConnection(
        scopedDb,
        input.workspaceId,
        input.connectionId,
        input.subjectId,
      );
      const rows = await scopedDb
        .insert(schema.socialPosts)
        .values(
          input.posts.map((post) => ({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            connectionId: input.connectionId,
            provider: connection.provider,
            externalPostId: post.externalPostId,
            url: post.url ?? null,
            authorHandle: post.authorHandle ?? connection.accountHandle,
            text: post.text,
            publishedAt: post.publishedAt,
            metrics: post.metrics ?? {},
            raw: post.raw ?? {},
          })),
        )
        .onConflictDoNothing({
          target: [
            schema.socialPosts.workspaceId,
            schema.socialPosts.connectionId,
            schema.socialPosts.externalPostId,
          ],
        })
        .returning({ id: schema.socialPosts.id });
      return {
        inserted: rows.length,
        skipped: input.posts.length - rows.length,
      };
    },
  );
}

export async function listSocialPosts(
  db: Database,
  options: {
    workspaceId: string;
    subjectId?: string | null;
    connectionIds?: string[];
    since?: Date;
    limit?: number;
  },
): Promise<SocialPost[]> {
  const conditions: SQL[] = [eq(schema.socialPosts.workspaceId, options.workspaceId)];
  if (options.connectionIds?.length) {
    conditions.push(inArray(schema.socialPosts.connectionId, options.connectionIds));
  }
  if (options.since) {
    conditions.push(gte(schema.socialPosts.publishedAt, options.since));
  }
  const limit = options.limit ?? 100;
  return await withSocialConnectionSubjectRls(
    db,
    options.workspaceId,
    options.subjectId,
    async (scopedDb) => {
      const rows = await scopedDb
        .select()
        .from(schema.socialPosts)
        .where(and(...conditions))
        .orderBy(desc(schema.socialPosts.publishedAt))
        .limit(limit);
      return rows.map(mapSocialPost);
    },
  );
}

function mapSocialPost(row: typeof schema.socialPosts.$inferSelect): SocialPost {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    provider: row.provider as SocialProvider,
    externalPostId: row.externalPostId,
    url: row.url,
    authorHandle: row.authorHandle,
    text: row.text,
    publishedAt: row.publishedAt.toISOString(),
    metrics: row.metrics,
    raw: row.raw,
    createdAt: row.createdAt.toISOString(),
  };
}
