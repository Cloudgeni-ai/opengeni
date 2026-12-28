import type { Tool } from "@openai/agents";
import {
  INTEGRATION_CARD_TOOL_NAME,
  MAX_SEARCH_LIMIT,
  integrationSetupToolNames,
  isIntegrationSetupToolName,
  parseSearchArgs,
} from "../codex-tool-search";
import { toolDescriptor } from "../tool-discovery-catalog";
import {
  TOOL_SELECTION_POLICY,
  decisionCandidate,
  selectFromJudgments,
} from "../tool-discovery-decision";
import { TOOL_MEANING_POLICY, fuseRankings } from "../tool-discovery-meaning";
import type { ToolSearchIndex } from "../tool-discovery-ranking";
import { type ToolCatalog, modelVisibleToolDefinition } from "./catalog";
import {
  type ConnectableIntegrations,
  integrationNamedIn,
  mayNameUninstalledIntegration,
} from "./connectable-integrations";
import { FUSION_DEPTH } from "./constants";
import { LazyToolLookup } from "./lookup";
import { type GenericSearchMarker, type SearchDecision, isFunctionTool } from "./markers";
import { namedAccountCopies, namedFirst } from "./named-account";
import { STRONGEST_PER_REQUEST, interleave, searchClauses, searchUnits } from "./names";

/** Ranks the searchable tools for a query, by name, words, meaning and the decision model. @internal */
export abstract class LazyToolRanking extends LazyToolLookup {
  /** One decision and one detached receipt per call; never recompute historical output. */
  async prepareSearch(
    rawArguments: unknown,
    signal?: AbortSignal,
    decided?: Promise<SearchDecision>,
  ): Promise<GenericSearchMarker> {
    const decision = await (decided ?? this.decideSearch(rawArguments, signal));
    return this.commitSearch(await this.withConnectableNotice(decision, signal));
  }

  /**
   * The slow part of a search: ranking, the decision model and the catalog
   * lookup. It reads this turn's search state but never writes it, so a
   * stream may start it as soon as the call is complete and drop it if the
   * response never finishes; only {@link commitSearch} records the search.
   */
  async decideSearch(rawArguments: unknown, signal?: AbortSignal): Promise<SearchDecision> {
    signal?.throwIfAborted();
    // The decision is replayed verbatim when the call executes, so it must
    // read the prepared catalog. Preparation can settle while the model is
    // still answering the first request; the tools that request carried then
    // lack every deferred server, and a search decided from them would report
    // tools that exist as unavailable.
    await this.ensurePrepared();
    const parsed = parseSearchArgs(rawArguments);
    const { query, limit } = parsed;
    if (parsed.names !== undefined) {
      const resolve = this.referenceResolver();
      const exact = {
        ...parsed,
        names: [...new Set(parsed.names.flatMap((name) => resolve(name) ?? [name]))],
      };
      const result = this.withCandidatesNotice({
        version: 2,
        output: this.genericSearchOutput(exact),
        tools: structuredClone(this.searchDisclosure(exact)),
      });
      return { result, query, names: parsed.names };
    }
    // One catalog for the whole decision: a refresh during the awaits below
    // (MCP servers finishing preparation on a first turn) replaces the
    // runtime's catalog, not this one.
    const catalog = this.catalog;
    const pool = this.searchableTools(catalog.tools, catalog);
    const index = catalog.searchIndexFor(pool);
    const { named, near, onlyNames } = this.namesInQuery(
      catalog,
      pool.filter(isFunctionTool),
      query,
    );
    const strong = index
      .strongMatches(query)
      .filter(isFunctionTool)
      .map((t) => t.name);
    const ofNamedAccounts = this.namedAccountCopies(query, pool.filter(isFunctionTool));
    const strongest = [
      ...new Set(
        index
          .strongestMatches(query, STRONGEST_PER_REQUEST)
          .filter(isFunctionTool)
          .flatMap((t) => {
            const copies = ofNamedAccounts(t.name);
            return copies.length ? copies : [t.name];
          }),
      ),
    ];
    // Either integration setup tool brings the other. A search that names an
    // integration the person can connect also loads the Connect card tool and
    // names that integration plainly, so the card is the next call. Tools that
    // strongly match without belonging to the named integration (a Slack bot
    // tool for "posts on Slack", meetings_search for "Linear issues") do not
    // stop the lookup; a strong match that is the named integration's own
    // tool does. Beside strong matches only a distinctive mention names an
    // integration, and the search waits for the catalog only briefly. The
    // catalog read runs alongside ranking and any decision model; only the
    // companions wait for it.
    const setup = integrationSetupToolNames(pool);
    const owners = this.integrationOwners(strong);
    const lookup: Promise<ConnectableIntegrations> =
      named.length ||
      setup.length < 2 ||
      owners.some((owner) => integrationNamedIn(query, owner)) ||
      (strong.length > 0 && !mayNameUninstalledIntegration(query, index))
        ? Promise.resolve({ named: [] })
        : this.connectableIntegrations(
            query,
            owners,
            { besideStrongMatches: strong.length > 0 },
            signal,
          );
    // Rejects only on cancellation, which the search itself observes.
    lookup.catch(() => undefined);
    const setupFor = async (chosen: readonly string[]) =>
      (chosen.some(isIntegrationSetupToolName)
        ? setup
        : (await lookup).named.length
          ? [INTEGRATION_CARD_TOOL_NAME]
          : []
      ).filter((name) => !chosen.includes(name));
    // A search that only names tools needs no ranking.
    const meaning = onlyNames
      ? undefined
      : await this.meaningRankings(pool.filter(isFunctionTool), query, signal);
    const ranked = await this.rankedSearch(
      rawArguments,
      {
        catalog,
        index,
        query,
        limit,
        named,
        near,
        onlyNames,
        strongest,
        meaning: meaning?.map((ranking) => namedFirst(ranking, ofNamedAccounts)),
        ofNamedAccounts,
      },
      setupFor,
      signal,
    );
    // A search that only names tools, or (without a selector or meaning
    // ranking) clearly matches one by keywords, needs no alternatives.
    // Otherwise the alternatives a result lists must reach the model on every
    // route.
    const result =
      onlyNames || (!this.decisionModel && !meaning && strong.length)
        ? ranked
        : this.withCandidatesNotice(ranked);
    const connectable = await lookup;
    return {
      result,
      query,
      names: undefined,
      ...(connectable.named.length || connectable.skipped ? { connectable } : {}),
    };
  }

  /** The same tool on the accounts a search names, when it names some of a connector's several. */
  private namedAccountCopies(query: string, pool: readonly { name: string }[]) {
    const references = this.mcpToolReferences();
    return namedAccountCopies(
      query,
      this.connectedAccounts?.() ?? new Map(),
      pool.map((tool) => tool.name),
      (name) => references.get(name)?.toolName ?? name.slice(name.lastIndexOf("__") + 2),
    );
  }

  /**
   * Finish a decided search when its call is accepted: name the person's
   * other connected accounts (once per turn), say which of its tools their
   * account may not use yet, note tools every request
   * already carries, and record what it loaded and showed for later searches.
   * Loading one account's tools by exact name (after browsing a group, say)
   * names the other accounts too, as a ranked search reaching that account does.
   */
  private commitSearch({ result, query, names }: SearchDecision): GenericSearchMarker {
    const accounts = this.connectedAccountsNotice(result);
    const missing = this.missingAccessNotice(result);
    const noted = accounts ? this.withNotice(result, "connectedAccounts", accounts) : result;
    return this.remembered(
      this.withAlreadyAvailable(
        missing ? this.withNotice(noted, "missingAccess", missing) : noted,
        query,
        names,
      ),
    );
  }

  /** Records what a decided search loaded and showed, for later searches this turn. */
  private remembered(result: GenericSearchMarker): GenericSearchMarker {
    for (const tool of result.tools ?? []) this.loadedThisTurn.add(String(tool.name));
    const output = JSON.parse(result.output) as {
      schemasLoaded?: boolean;
      tools?: { name?: unknown }[];
      suggestions?: { name?: unknown }[];
    };
    for (const tool of [
      ...(output.schemasLoaded ? [] : (output.tools ?? [])),
      ...(output.suggestions ?? []),
    ])
      if (typeof tool.name === "string") this.shownThisTurn.add(tool.name);
    return result;
  }

  /**
   * Each of the search's units ({@link searchUnits}) ranked by meaning over
   * the authorized pool, or undefined (keywords alone) when there is no
   * meaning ranker or it does not answer in time. The turn's own cancellation
   * still wins.
   */
  private async meaningRankings(
    pool: readonly Tool[],
    query: string,
    signal?: AbortSignal,
  ): Promise<string[][] | undefined> {
    if (!this.meaningRanker || !pool.length) return undefined;
    const units = searchUnits(query);
    const deadline = AbortSignal.timeout(TOOL_MEANING_POLICY.deadlineMs);
    const rankings = await this.meaningRanker({
      queries: units.map((unit) => unit.text),
      tools: pool,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    }).catch(() => undefined);
    signal?.throwIfAborted();
    if (!Array.isArray(rankings) || rankings.length !== units.length) return undefined;
    // Only this pool's tools can be ranked, whatever the ranker returned.
    const names = new Set(pool.map((tool) => (tool as { name: string }).name));
    return rankings.map((ranking) =>
      Array.isArray(ranking) ? ranking.filter((name) => names.has(name)) : [],
    );
  }

  private async rankedSearch(
    rawArguments: unknown,
    search: {
      /** The catalog the search started on; every ranking reads this one. */
      catalog: ToolCatalog;
      index: ToolSearchIndex;
      query: string;
      limit: number;
      named: readonly string[];
      /** Tools a family in the query begins, judged before keyword candidates. */
      near: readonly string[];
      onlyNames: boolean;
      strongest: readonly string[];
      /** Each unit's meaning ranking, when one answered in time. */
      meaning: readonly (readonly string[])[] | undefined;
      ofNamedAccounts: (name: string) => readonly string[];
    },
    setupFor: (chosen: readonly string[]) => Promise<string[]>,
    signal?: AbortSignal,
  ): Promise<GenericSearchMarker> {
    const { catalog, index, query, limit, named, near, onlyNames, strongest, meaning } = search;
    const clauses = searchClauses(query);
    const units = searchUnits(query);
    const keywordRanking = (clause: string, depth: number) =>
      namedFirst(
        index
          .rank(clause, depth)
          .filter(isFunctionTool)
          .map((t) => t.name),
        search.ofNamedAccounts,
      ).slice(0, depth);
    // Each request's keyword ranking fused with its sentences' meaning
    // rankings, when meaning answered: what is loaded without a selector.
    const fused = meaning
      ? clauses.map((clause, i) =>
          fuseRankings([
            keywordRanking(clause, FUSION_DEPTH),
            ...units.flatMap((unit, u) => (unit.clause === i ? [meaning[u]!] : [])),
          ]),
        )
      : undefined;
    // Each sentence's own ranking: where candidates and alternatives come from.
    const recall = (depth: number) =>
      interleave(
        units.map((unit, u) =>
          meaning
            ? fuseRankings([keywordRanking(unit.text, FUSION_DEPTH), meaning[u]!])
            : keywordRanking(unit.text, depth),
        ),
      );
    // Without a selector, each request loads the top of its fused ranking,
    // else its best keyword match and the close ones from the same
    // integration (a fused ranking has no scores to tell close from far).
    // When nothing ranks, the top-ranked candidate still loads, since an
    // empty result hides candidates that fit.
    const lexical = () =>
      named.length
        ? named
        : fused
          ? [...new Set(fused.flatMap((ranking) => ranking.slice(0, 1)))]
          : strongest.length
            ? strongest
            : keywordRanking(query, 1);
    // What a result without a selection shows beside its loaded tools: the
    // fused rankings' next candidates, else the keyword matches.
    const unselected = (chosen: readonly string[]): true | string[] =>
      fused
        ? recall(FUSION_DEPTH)
            .filter((name) => !chosen.includes(name))
            .slice(0, limit)
        : true;
    // Every tool the query names loads: `limit` bounds ranked results and
    // suggestions, not the tools a search asked for by name.
    const namedLimit = named.length ? MAX_SEARCH_LIMIT : undefined;
    if (onlyNames || !this.decisionModel) {
      const chosen = lexical();
      const companions = await setupFor(chosen);
      return chosen.length || companions.length
        ? this.selectedSearch(
            chosen,
            rawArguments,
            onlyNames || unselected(chosen),
            companions,
            namedLimit,
          )
        : {
            version: 2,
            output: this.genericSearchOutput(rawArguments),
            tools: [],
          };
    }
    // Wider recall than the model-facing result page, not an execution quota:
    // tools the query names, the top candidates for each of its requests, and
    // tools those candidates' own descriptions point to.
    const pool = this.searchableTools(catalog.tools, catalog).filter(isFunctionTool);
    const byName = new Map(pool.map((tool) => [tool.name, tool]));
    const depth = Math.max(TOOL_SELECTION_POLICY.candidates, limit);
    const ranked = recall(depth)
      .slice(0, depth)
      .flatMap((name) => byName.get(name) ?? []);
    const candidates: Tool[] = [
      ...new Set([...[...named, ...near].flatMap((name) => byName.get(name) ?? []), ...ranked]),
    ];
    candidates.push(
      ...this.toolsNamedByCandidates(
        catalog,
        pool,
        candidates,
        TOOL_SELECTION_POLICY.pointedCandidates,
      ),
    );
    if (!candidates.length) {
      const companions = await setupFor([]);
      return companions.length
        ? this.selectedSearch([], rawArguments, false, companions)
        : {
            version: 2,
            output: JSON.stringify({
              tools: [],
              schemasLoaded: false,
              ...this.unavailableSources(),
            }),
            tools: [],
          };
    }
    signal?.throwIfAborted();
    let chosen: string[];
    let alternatives: string[];
    try {
      // A selection that has not answered by the deadline falls back to keywords
      // like any other selector failure; the turn's own cancellation still wins.
      const deadline = AbortSignal.timeout(TOOL_SELECTION_POLICY.deadlineMs);
      const references = this.mcpToolReferences();
      // The decision model reads a tool's published name where its model
      // name spells it differently (`server__tool`, punctuation, shortened).
      const published = (name: string) => {
        const toolName = references.get(name)?.toolName;
        return toolName !== undefined && toolName !== name ? toolName : undefined;
      };
      const judgments = await this.decisionModel({
        query,
        ...(units.length > 1 ? { requests: units.map((unit) => unit.text.trim()) } : {}),
        candidates: candidates.map((tool) => decisionCandidate(tool, published(String(tool.name)))),
        ...(this.loadedThisTurn.size ? { loadedEarlier: [...this.loadedThisTurn] } : {}),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      const available = new Set(candidates.filter(isFunctionTool).map((t) => t.name));
      if (
        !Array.isArray(judgments) ||
        judgments.length !== available.size ||
        judgments.some(
          (judgment) =>
            typeof judgment?.name !== "string" ||
            !available.has(judgment.name) ||
            typeof judgment.probability !== "number" ||
            !(judgment.probability >= 0 && judgment.probability <= 1),
        ) ||
        new Set(judgments.map((judgment) => judgment.name)).size !== judgments.length
      )
        throw new Error("Invalid decision model selection");
      const selection = selectFromJudgments(judgments, this.decisionModel.loadThreshold);
      // Named tools are loaded whatever the judgments say; the selector
      // covers the query's other needs.
      chosen = [...new Set([...named, ...selection.load])];
      alternatives = selection.clear
        ? []
        : selection.rest
            .filter((name) => !chosen.includes(name) && !this.shownThisTurn.has(name))
            .slice(0, TOOL_SELECTION_POLICY.maxAlternatives);
    } catch {
      // Cancellation belongs to the owning turn, not the recovery path.
      signal?.throwIfAborted();
      const fallbackChosen = lexical();
      const companions = await setupFor(fallbackChosen);
      const fallback =
        fallbackChosen.length || companions.length
          ? this.selectedSearch(
              fallbackChosen,
              rawArguments,
              unselected(fallbackChosen),
              companions,
              namedLimit,
            )
          : {
              version: 2 as const,
              output: this.genericSearchOutput(rawArguments),
              tools: [],
            };
      return {
        ...fallback,
        output: JSON.stringify({
          ...JSON.parse(fallback.output),
          fallback: "decision_model_unavailable",
        }),
      };
    }
    signal?.throwIfAborted();
    // Everything the selector judged needed loads: `limit` bounds keyword
    // results and suggestions, not the tools a search asked for.
    return this.selectedSearch(
      chosen,
      rawArguments,
      alternatives,
      await setupFor(chosen),
      MAX_SEARCH_LIMIT,
    );
  }

  private selectedSearch(
    chosen: readonly string[],
    rawArguments: unknown,
    /** true: the keyword matches; a list: exactly these; false: none. */
    alternatives: boolean | readonly string[],
    companions: readonly string[] = [],
    /** The most chosen tools that load; the search's own limit unless a selector chose them. */
    loadLimit?: number,
  ): GenericSearchMarker {
    const { limit } = parseSearchArgs(rawArguments);
    // Resolve again after inference: revoked identities cannot be disclosed.
    // The existing disclosure byte budgets still apply, but automatic family
    // helpers are not a decision-model selection and do not enter its result.
    // Integration setup companions are explicit: they follow the selection and
    // do not count against its limit.
    const resolved = this.search({ query: "", names: [...chosen, ...companions], limit }).filter(
      isFunctionTool,
    );
    const selected = [
      ...resolved.filter((t) => chosen.includes(t.name)).slice(0, loadLimit ?? limit),
      ...resolved.filter((t) => companions.includes(t.name) && !chosen.includes(t.name)),
    ];
    const isSelected = (tool: Tool) =>
      selected.some((s) => s.name === (tool as { name: string }).name);
    const suggestions =
      alternatives === true
        ? // Loaded tools do not use up the alternatives: up to `limit` others are shown.
          this.matches({
            query: parseSearchArgs(rawArguments).query,
            limit: limit + selected.length,
          })
            .filter(isFunctionTool)
            .filter((t) => !isSelected(t))
            .slice(0, limit)
        : alternatives === false
          ? []
          : this.search({
              query: "",
              names: [...alternatives],
              limit: alternatives.length,
            })
              .filter(isFunctionTool)
              .filter((t) => alternatives.includes(t.name) && !isSelected(t))
              .sort((a, b) => alternatives.indexOf(a.name) - alternatives.indexOf(b.name));
    return {
      version: 2,
      output: JSON.stringify({
        tools: selected.map(toolDescriptor),
        schemasLoaded: selected.length > 0,
        unavailable: chosen.filter((name) => !selected.some((t) => t.name === name)),
        ...this.unavailableSources(),
        ...(alternatives !== false && (alternatives === true || suggestions.length)
          ? { suggestions: suggestions.map(toolDescriptor) }
          : {}),
      }),
      tools: structuredClone(
        selected
          .map(modelVisibleToolDefinition)
          .filter((t): t is Record<string, unknown> => t !== null),
      ),
    };
  }
}
