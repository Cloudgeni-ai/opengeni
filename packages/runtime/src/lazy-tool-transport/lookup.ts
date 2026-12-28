import type { Tool } from "@openai/agents";
import {
  parseSearchArgs,
  rankToolPool,
  searchToolPool,
  shortNameAlternatives,
  unresolvedToolNames,
} from "../codex-tool-search";
import { toolDescriptor } from "../tool-discovery-catalog";
import { modelVisibleToolDefinition } from "./catalog";
import { LazyToolIntegrations } from "./integrations";
import { isFunctionTool } from "./markers";
import { toolNameWords } from "./names";

/** Looks tools up by exact name or by their words, without a model. @internal */
export abstract class LazyToolLookup extends LazyToolIntegrations {
  search(rawArguments: unknown): Tool[] {
    // Only an exact names search loads an unlisted tool.
    const unlisted = parseSearchArgs(rawArguments).names === undefined ? "exclude" : "include";
    return searchToolPool(
      this.searchableTools(this.catalog.tools, this.catalog, unlisted),
      rawArguments,
    );
  }

  /** Compact discovery has no schema byte exclusions and discloses no companions. */
  matches(rawArguments: unknown): Tool[] {
    const catalog = this.catalog;
    const tools = this.searchableTools(catalog.tools, catalog);
    return rankToolPool(tools, rawArguments, catalog.searchIndexFor(tools));
  }

  searchDisclosure(rawArguments: unknown): Record<string, unknown>[] {
    if (parseSearchArgs(rawArguments).names === undefined) return [];
    return this.search(rawArguments)
      .map(modelVisibleToolDefinition)
      .filter((definition): definition is Record<string, unknown> => definition !== null);
  }

  genericSearchOutput(rawArguments: unknown): string {
    const { names, limit } = parseSearchArgs(rawArguments);
    const tools = (
      names === undefined ? this.matches(rawArguments) : this.search(rawArguments)
    ).filter(isFunctionTool);
    // A name every request already carries is not unavailable: the notice
    // tells the model to call it directly.
    const visible = names ? new Set(this.alreadyAvailable("", names)) : new Set<string>();
    const unavailable = names
      ? unresolvedToolNames(tools, names).filter((name) => !visible.has(name))
      : [];
    // A short name several servers share loads one of them; the others stay
    // reachable as unloaded alternatives under their full names.
    const pool = names ? this.searchableTools(this.catalog.tools).filter(isFunctionTool) : [];
    const suggestions = [
      ...new Set([
        ...(names ?? [])
          .flatMap((name) => shortNameAlternatives(pool, name))
          .filter((tool) => !tools.includes(tool)),
        // The closest tools to each missing name, by its words: a guessed
        // or outdated name still finds the tool it meant.
        ...unavailable.flatMap((name) =>
          this.matches({ query: toolNameWords(name), limit }).filter(isFunctionTool),
        ),
      ]),
    ];
    return JSON.stringify({
      tools: tools.map(toolDescriptor),
      schemasLoaded: names !== undefined && tools.length > 0,
      ...(names === undefined ? {} : { unavailable }),
      ...this.unavailableSources(),
      ...(suggestions.length ? { suggestions: suggestions.map(toolDescriptor) } : {}),
    });
  }
}
