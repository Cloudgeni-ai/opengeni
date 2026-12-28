import type { AttemptToolDefinition } from "@opengeni/codemode";
import {
  PublicSkillSearchError,
  PublicSkillSourcesDisabledError,
  type PublicSkillSearchClient,
} from "@opengeni/core";

export type WorkspaceSkillSearchEntry = Readonly<{
  id: string;
  name: string;
  description: string;
  revisionId?: string;
  scopeVersion?: number;
  installationVersion?: number;
  source?: "workspace" | "builtin" | "session";
}>;

export function createSkillSearchAttemptToolDefinition<Reader>(input: {
  /** Proves the live attempt for this one call; what it answers is whose private Skills the call may read. */
  authorize: () => Promise<Reader>;
  listWorkspace: (reader: Reader) => Promise<readonly WorkspaceSkillSearchEntry[]>;
  publicSearch: PublicSkillSearchClient;
  /** Ids of the readable Skills a search returned, for read telemetry only. */
  onWorkspaceHits?: (ids: readonly string[]) => void;
}): AttemptToolDefinition {
  return {
    identity: { serverId: "opengeni", toolName: "skill_search" },
    modelName: "skill_search",
    codemodePath: ["opengeni", "skill_search"],
    title: "Search Skills",
    description:
      "Find installed workspace Skills or available public Skills. Returns identifiers and install sources, not file contents. Search never installs or starts a sandbox. Scope defaults to all; use installed to avoid external search.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 2, maxLength: 200 },
        scope: { type: "string", enum: ["installed", "catalog", "all"] },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      title: "Search Skills",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    source: "opengeni",
    approval: "none",
    execute: async (args) => {
      const reader = await input.authorize();
      const query = String(args.query).trim();
      const scope = args.scope ?? "all";
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const searchText = query.toLowerCase();
      const matches = (entry: { name: string; description: string }) =>
        `${entry.name}\n${entry.description}`.toLowerCase().includes(searchText);
      const installed = scope === "catalog" ? [] : await input.listWorkspace(reader);
      const workspaceHits = installed
        .filter(matches)
        .slice(0, limit)
        .map((entry) => ({
          ...entry,
          source: entry.source ?? "workspace",
          installed: !entry.source || entry.source === "workspace",
        }));
      if (workspaceHits.length) {
        try {
          input.onWorkspaceHits?.(workspaceHits.map((entry) => entry.id));
        } catch {
          // Telemetry never changes a search.
        }
      }
      let publicResult: Awaited<ReturnType<PublicSkillSearchClient["search"]>> | null = null;
      let publicError: {
        source: "skills_sh";
        code: string;
        retryAfterSeconds: number | null;
      } | null = null;
      // Set when the deployment turned public Skill search off: nothing was
      // sent, and the result says so instead of reading as "no public match".
      let publicSearchOff = false;
      if (scope !== "installed") {
        try {
          publicResult = await input.publicSearch.search({ query, limit });
        } catch (error) {
          if (error instanceof PublicSkillSourcesDisabledError) {
            publicSearchOff = true;
          } else if (error instanceof PublicSkillSearchError) {
            publicError = {
              source: "skills_sh",
              code: error.code,
              retryAfterSeconds: error.retryAfterSeconds,
            };
          } else {
            throw error;
          }
        }
      }
      const output = {
        workspace: workspaceHits,
        library: [], // Retained response field for older clients.
        public: publicResult?.items.map((entry) => ({ ...entry })) ?? [],
        // A provider outage is not an empty search. Keep local results useful
        // and expose partial failure explicitly, without leaking network details.
        partial: publicError !== null,
        errors: publicError ? [publicError] : [],
        ...(publicSearchOff
          ? {
              // A catalog search skips installed Skills, so with public search
              // off nothing was searched at all.
              notice:
                scope === "catalog"
                  ? 'Public Skill search is turned off on this deployment, so no search ran. Do not retry the catalog; search installed Skills with scope "installed".'
                  : "Public Skill search is turned off on this deployment, so only installed Skills were searched. Do not retry it.",
            }
          : {}),
      };
      return {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
      };
    },
  };
}
