import {
  KNOWLEDGE_FIND_MAX_CHARS,
  knowledgeEntryNotFound,
  KNOWLEDGE_READ_DEFAULT_CHARS,
  KNOWLEDGE_READ_MAX_CHARS,
  readKnowledgeContent,
  searchKnowledgeEntries,
  withheldFromTurnPerson,
} from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import { type AccessGrant, KnowledgeSearchToolRequest } from "@opengeni/contracts";
import type { DocumentServices } from "@opengeni/documents";
import {
  getKnowledgeEntry,
  KNOWLEDGE_SEARCH_MAX_PASSAGES,
  listKnowledgeEntries,
  type KnowledgeContext,
  type Database,
} from "@opengeni/db";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Observability } from "@opengeni/observability";
import * as z from "zod/v4";
import { FirstPartyMcpServer } from "./database-tool-failure";
import { turnPersonToolRefusal } from "./tool-refusal";
import {
  observeKnowledgeRead,
  observeKnowledgeSearch,
  type KnowledgeMetricsSink,
} from "../knowledge-observability";

const knowledgeSearchInput = KnowledgeSearchToolRequest.omit({ view: true }).shape;

const knowledgeBrowseInput = {
  groupId: z.uuid().optional(),
  cursor: z.string().optional(),
  limit: z.number().int().positive().max(50).optional(),
};

const knowledgeGetInput = {
  entryId: z.uuid(),
  revisionId: z.uuid().optional(),
  offset: z.number().int().nonnegative().optional(),
  maxChars: z
    .number()
    .int()
    .positive()
    .max(KNOWLEDGE_READ_MAX_CHARS)
    .default(KNOWLEDGE_READ_DEFAULT_CHARS),
  find: z.string().max(KNOWLEDGE_FIND_MAX_CHARS).optional(),
};

/** The docs endpoint is a transport for canonical Knowledge retrieval. Legacy
 * chunk/base retrieval is retired: it cannot bypass pending Knowledge review. */
export function buildDocumentsMcpServer(
  db: Database,
  accountId: string,
  workspaceId: string,
  documentServices: DocumentServices,
  options: {
    knowledge: KnowledgeContext;
    settings?: Settings;
    observability?: (Pick<Observability, "error"> & Partial<KnowledgeMetricsSink>) | undefined;
    /** The caller's grant, when a call must still be checked as it runs. */
    grant?: AccessGrant;
  },
): McpServer {
  const context = options.knowledge;
  // Hosts that pass only a failure log get no Knowledge metrics.
  const metrics: KnowledgeMetricsSink | undefined =
    options.observability?.incrementCounter && options.observability.observeHistogram
      ? (options.observability as KnowledgeMetricsSink)
      : undefined;
  if (context.accountId !== accountId || context.workspaceId !== workspaceId)
    throw new Error("Knowledge gateway authority mismatch");
  const { grant } = options;
  const server = new FirstPartyMcpServer(
    { name: "opengeni-knowledge", version: "2.0.0" },
    options.observability,
    workspaceId,
    () =>
      grant
        ? turnPersonToolRefusal(
            grant,
            withheldFromTurnPerson(grant, "documents:search") ? "documents:search" : null,
          )
        : null,
  );
  server.registerTool(
    "knowledge_search",
    {
      description:
        "Find published Knowledge by subject or entity name across authorized scopes. Returns 5 matches by default; use cursor for more. Open matches with knowledge_get for full text and revision IDs. A snippet marked truncated is only the start of its passage. A match's at (and each more[].at) is where its passage starts in the revision that was searched: to read a long source there, pass it as knowledge_get offset together with the match's revisionId. If knowledge_get then answers found=false, that revision is no longer readable: search again and do not reuse the offset. If empty, retry the key name alone or browse groups.",
      inputSchema: knowledgeSearchInput,
    },
    async (input) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await observeKnowledgeSearch(metrics, "mcp", input, () =>
              searchKnowledgeEntries(
                db,
                context,
                input,
                () => documentServices.embedder,
                options.settings,
                undefined,
                { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
              ),
            ),
          ),
        },
      ],
    }),
  );
  server.registerTool(
    "knowledge_browse",
    {
      description: "Browse Knowledge groups or entries in one group, across sources.",
      inputSchema: knowledgeBrowseInput,
    },
    async (input) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await listKnowledgeEntries(db, context, {
              ...input,
              ...(input.groupId ? {} : { kind: "group" }),
            }),
          ),
        },
      ],
    }),
  );
  server.registerTool(
    "knowledge_get",
    {
      description:
        "Read an exact published Knowledge revision and its evidence. Long source text is paginated: contentRange.nextOffset continues it. Pass find (a phrase or a few words) to list where it occurs and start the page at the first match, or pass offset from a search match's at together with that match's revisionId. Offsets belong to one revision: keep revision.id as revisionId when continuing with nextOffset or find.more. found=false with a revisionId means that revision is no longer readable; search again and do not reuse its offsets. If the phrase does not occur, find lists where the most of its words occur together as whole words. When find.more is true, repeat with offset just past the last match's at.",
      inputSchema: knowledgeGetInput,
    },
    async (input) => {
      const record = await getKnowledgeEntry(db, context, input.entryId, {
        revisionId: input.revisionId,
      });
      if (!record) {
        // A missing entry and an unreadable named revision both count as not found.
        observeKnowledgeRead(metrics, "mcp", false);
        return {
          content: [
            { type: "text", text: JSON.stringify(knowledgeEntryNotFound(input.revisionId)) },
          ],
        };
      }
      const read = readKnowledgeContent(record.revision.entry.content, input);
      observeKnowledgeRead(metrics, "mcp", true);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ...record,
              revision: {
                ...record.revision,
                entry: { ...record.revision.entry, content: read.content },
              },
              contentRange: read.contentRange,
              ...(read.find ? { find: read.find } : {}),
            }),
          },
        ],
      };
    },
  );
  return server;
}
