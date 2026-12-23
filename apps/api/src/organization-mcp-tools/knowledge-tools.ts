import { action, callerKey, inWorkspace, stableUuid, tool } from "./call-context";
import { KnowledgeGetInput, KnowledgeSaveInput, KnowledgeSearchInput } from "./inputs";
import { json } from "../organization-mcp/results";

export const knowledgeSearch = tool({
  name: "knowledge_search",
  title: "Search Knowledge",
  description:
    "Search the workspace's Knowledge (facts, decisions, requirements, incidents, notes). Open a match with knowledge_get.",
  input: KnowledgeSearchInput,
  readOnly: true,
  run: async (context, args) => {
    const { workspaceId: requested, ...search } = args;
    return inWorkspace(context, requested, async (workspaceId) => {
      const found = await action(context, "listKnowledgeEntries", {
        pathParameters: { workspaceId },
        body: search,
      });
      return found.ok ? json(found.body) : found.result;
    });
  },
});

export const knowledgeGet = tool({
  name: "knowledge_get",
  title: "Read Knowledge",
  description: "Read one Knowledge entry in full, with its version for a correction.",
  input: KnowledgeGetInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const read = await action(context, "getKnowledgeEntry", {
        pathParameters: { workspaceId, entryId: args.entryId },
        query: {
          ...(args.revisionId ? { revisionId: args.revisionId } : {}),
          ...(args.view ? { view: args.view } : {}),
        },
      });
      return read.ok ? json(read.body) : read.result;
    }),
});

export const knowledgeSave = tool({
  name: "knowledge_save",
  title: "Save Knowledge",
  description:
    "Save a lasting fact, decision, requirement, incident or note to the workspace's Knowledge, or correct an entry (entryId and expectedVersion from knowledge_get). Search first so you don't save a duplicate.",
  input: KnowledgeSaveInput,
  readOnly: false,
  run: async (context, args) => {
    const { workspaceId: requested, operationId, ...save } = args;
    return inWorkspace(context, requested, async (workspaceId) => {
      const key =
        operationId ??
        stableUuid("mcp-knowledge-save", workspaceId, callerKey(context), JSON.stringify(save));
      const saved = await action(context, "saveKnowledgeEntry", {
        pathParameters: { workspaceId },
        body: { ...save, operationId: key },
      });
      return saved.ok ? json({ ...(saved.body as object), operationId: key }) : saved.result;
    });
  },
});
