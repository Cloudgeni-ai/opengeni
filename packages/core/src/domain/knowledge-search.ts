import { KnowledgeEntryListRequest, type KnowledgeEntryListResponse } from "@opengeni/contracts";
import {
  sideFeatureProcessingResidency,
  type Settings,
  type SideFeatureResidencySettings,
} from "@opengeni/config";
import {
  applyCreditDebitAfterUse,
  checkWorkspaceAllowance,
  creditDebitAttributionForTurn,
  getSpendableCreditBalance,
  listKnowledgeEntries,
  recordUsageEvent,
  sumUsageQuantity,
  withKnowledgeQueryAccountLock,
  type Database,
  type KnowledgeContext,
  type KnowledgeEntryListOptions,
  type CreditDebitAttribution,
} from "@opengeni/db";
import type { DocumentEmbedder } from "@opengeni/documents";
import type { z } from "zod";
import { documentEmbeddingCostMicros, paidDocumentEmbedding } from "../billing/limits";
import { withInternalEmbeddingUsage } from "../billing/internal-embedding-usage";
import { sideFeatureRegionRestrictedError } from "@opengeni/runtime";
import { knowledgeEmbeddingTarget, sideFeatureAllowedForWorkspace } from "../side-feature-routes";
import { workspaceCreditsDisabled } from "./workspace-credits";

// Safety ceilings, not a commercial tariff. Paid queries have no durable
// reusable vector cache, so each bounded request consumes the provider once.
const MAX_PAID_QUERY_BYTES = 4096;
const MAX_PAID_QUERY_MICROS = 1000;
const MAX_PAID_QUERY_BYTES_PER_MINUTE = 64 * 1024;
const MAX_PAID_QUERY_BYTES_PER_MONTH = 8 * 1024 * 1024;
const MAX_PAID_QUERY_MICROS_PER_MINUTE = 10_000;
const MAX_PAID_QUERY_MICROS_PER_MONTH = 1_000_000;

// Paid queries this process has admitted and not yet settled, per account.
// The usage rows a quota sums appear only at settlement, so admission counts
// these too: concurrent queries can't all pass on the same remaining room.
// Another replica's queries in flight are not seen; they add at most their own
// few bytes to a ceiling meant to stop runaway use.
const unsettledPaidQueries = new Map<string, { bytes: number; micros: number }>();

function reservePaidQuery(accountId: string, bytes: number, micros: number): () => void {
  const held = unsettledPaidQueries.get(accountId) ?? { bytes: 0, micros: 0 };
  held.bytes += bytes;
  held.micros += micros;
  unsettledPaidQueries.set(accountId, held);
  return () => {
    held.bytes -= bytes;
    held.micros -= micros;
    if (held.bytes <= 0 && held.micros <= 0) unsettledPaidQueries.delete(accountId);
  };
}

export class KnowledgeVectorFundingError extends Error {
  readonly code = "knowledge_vector_funding_required";
  constructor() {
    super("Knowledge vector search needs credits; keyword search remains available.");
    this.name = "KnowledgeVectorFundingError";
  }
}

export class KnowledgeVectorCreditsDisabledError extends Error {
  readonly code = "knowledge_vector_credits_disabled";
  constructor() {
    super(
      "Knowledge vector search uses credits, which are turned off in this workspace; keyword search remains available.",
    );
    this.name = "KnowledgeVectorCreditsDisabledError";
  }
}

export class KnowledgeVectorQueryRejectedError extends Error {
  constructor(
    public readonly code: "pagination_unavailable" | "query_limit" | "quota",
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeVectorQueryRejectedError";
  }
}

/** Shared search path for HTTP and both first-party retrieval servers. */
export async function searchKnowledgeEntries(
  db: Database,
  context: KnowledgeContext,
  input: z.input<typeof KnowledgeEntryListRequest>,
  embedder: () => DocumentEmbedder,
  settings?: Settings,
  /**
   * The residency settings (EU requirement and side-feature declarations)
   * for the region check, when they differ from the metering `settings`: a
   * caller reusing an earlier query embedding passes no metering settings
   * but still needs the declarations.
   */
  residencySettings: SideFeatureResidencySettings | undefined = settings,
  /** Passed to every read of this search; see `KnowledgeEntryListOptions`. */
  options: KnowledgeEntryListOptions = {},
): Promise<KnowledgeEntryListResponse> {
  const request = KnowledgeEntryListRequest.parse(input);
  // Copy trusted actor fields before any provider/lock await. Request lifetime
  // mutation cannot replace the initiating identity between admission/debit.
  const billingActor = { ...context.actor };
  let paidAttribution: CreditDebitAttribution =
    billingActor.kind === "human"
      ? { kind: "human", initiatingHumanSubjectId: billingActor.subjectId }
      : billingActor.kind === "service"
        ? { kind: "service" }
        : { kind: "unknown" };
  if (!request.query || request.mode === "keyword") {
    return {
      ...(await listKnowledgeEntries(db, context, request, undefined, options)),
      searchMode: "keyword" as const,
    };
  }
  // Hybrid queries are natural language, not a conjunction of every synonym.
  // Keep lexical recall useful when embeddings or vector indexing are unavailable.
  // Explicit keyword syntax and keyword-mode queries pass through unchanged; the
  // keyword reader itself matches any meaningful word and ranks entries holding
  // more, and rarer, query words first.
  const lexicalQuery =
    /^[\p{L}\p{N}\s]+$/u.test(request.query) && !/\bOR\b/i.test(request.query)
      ? [...new Set(request.query.trim().split(/\s+/u))].map((term) => `"${term}"`).join(" OR ")
      : request.query;
  const lexicalRequest = KnowledgeEntryListRequest.safeParse({ ...request, query: lexicalQuery });
  const retrievalRequest =
    request.mode === "hybrid" && lexicalRequest.success ? lexicalRequest.data : request;
  const keywordFallback = async (
    queryDb: Database,
    error: unknown,
    fallbackReason: NonNullable<KnowledgeEntryListResponse["fallbackReason"]>,
  ) => {
    if (request.mode === "vector") throw error;
    return {
      ...(await listKnowledgeEntries(
        queryDb,
        context,
        { ...retrievalRequest, mode: "keyword" },
        undefined,
        options,
      )),
      searchMode: "keyword" as const,
      fallbackReason,
    };
  };
  // The embedder is resolved once: the region check, the call and the
  // recorded region all use this one provider. One that cannot be resolved
  // (it throws, or a host without an embedder returns none) sends nothing;
  // the provider path below falls back to keyword search as before.
  let provider: DocumentEmbedder | null = null;
  let resolveError: unknown = null;
  try {
    provider = (embedder() as DocumentEmbedder | null | undefined) ?? null;
    if (!provider) resolveError = new Error("Knowledge query embedder is unavailable");
  } catch (error) {
    resolveError = error;
  }
  const sendsQuery = provider !== null && provider.local !== true;
  // EU-only: the query is never sent to an embedding route without an EU
  // residency record for the endpoint it calls; keyword search answers
  // instead (vector mode refuses).
  if (
    provider &&
    sendsQuery &&
    !(await sideFeatureAllowedForWorkspace(
      db,
      residencySettings,
      context,
      knowledgeEmbeddingTarget(provider),
    ))
  ) {
    return keywordFallback(
      db,
      sideFeatureRegionRestrictedError("knowledge_embeddings"),
      "region_restricted",
    );
  }
  const bytes = Buffer.byteLength(request.query, "utf8");
  const paidSettings = settings && paidDocumentEmbedding(settings) ? settings : undefined;
  // A workspace that turned Opengeni credits off is never debited; it keeps
  // keyword search (and keyword pagination) instead of paid semantic
  // retrieval. Nothing is charged here, so no account lock is needed.
  if (paidSettings && (await workspaceCreditsDisabled(db, context.workspaceId)))
    return keywordFallback(db, new KnowledgeVectorCreditsDisabledError(), "credits_disabled");
  // Paid cursors would re-embed and re-charge on each page. Until a durable
  // vector cache exists, require explicit keyword mode to paginate instead.
  if (paidSettings && request.cursor)
    throw new KnowledgeVectorQueryRejectedError(
      "pagination_unavailable",
      "Paid semantic Knowledge pagination is unavailable; use keyword mode",
    );
  const cost = paidSettings ? documentEmbeddingCostMicros(paidSettings, bytes) : 0;
  if (paidSettings && (bytes > MAX_PAID_QUERY_BYTES || cost > MAX_PAID_QUERY_MICROS))
    return keywordFallback(
      db,
      new KnowledgeVectorQueryRejectedError(
        "query_limit",
        "Paid Knowledge query exceeds the per-request limit",
      ),
      "query_limit",
    );

  // The provider is called with no transaction, lock or database connection
  // held. `settle` opens the paid mode's settlement transaction.
  const retrieveThenSettle = async (
    settle: (
      work: (queryDb: Database) => Promise<KnowledgeEntryListResponse>,
    ) => Promise<KnowledgeEntryListResponse>,
  ): Promise<KnowledgeEntryListResponse> => {
    let embedding: { model: string; values: number[] };
    // Where the query was embedded; nothing is sent anywhere by a local embedder.
    const processingResidency =
      provider && sendsQuery
        ? sideFeatureProcessingResidency(
            residencySettings ?? {},
            knowledgeEmbeddingTarget(provider),
          )
        : undefined;
    try {
      if (!provider) throw resolveError;
      const queryEmbedder = provider;
      const embed = () => queryEmbedder.embedQuery(request.query!);
      // Each provider request gets its own usage record, written off this
      // path on the root handle so a rolled-back search keeps it.
      const values = settings
        ? await withInternalEmbeddingUsage(
            {
              db,
              settings,
              accountId: context.accountId,
              workspaceId: context.workspaceId,
              purpose: "knowledge_search",
              ...(processingResidency ? { processingResidency } : {}),
            },
            embed,
          )
        : await embed();
      if (
        values.length !== provider.dimensions ||
        values.some((value) => !Number.isFinite(value)) ||
        !values.some((value) => value !== 0)
      )
        throw new Error("Knowledge query embedding is unavailable");
      embedding = { model: provider.model, values };
    } catch (error) {
      // Only provider failure may fall back. Retrieval and settlement errors
      // after use surface; they never masquerade as a successful keyword hit.
      return keywordFallback(db, error, "provider_unavailable");
    }
    return await settle(async (queryDb) => {
      // Read before billing, in the same transaction for the paid mode. Failure
      // here leaves no customer charge and no vector result to return.
      const found = await listKnowledgeEntries(
        queryDb,
        context,
        retrievalRequest,
        embedding,
        options,
      );
      if (settings) {
        const usageId = crypto.randomUUID();
        await recordUsageEvent(queryDb, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          eventType: "document.query_embedding_bytes",
          quantity: bytes,
          unit: "byte",
          sourceResourceType: "knowledge_query",
          sourceResourceId: usageId,
          idempotencyKey: `knowledge.query_bytes:${usageId}`,
          ...(processingResidency ? { processingResidency } : {}),
        });
        if (paidSettings && cost > 0)
          await recordUsageEvent(queryDb, {
            accountId: context.accountId,
            workspaceId: context.workspaceId,
            eventType: "document.query_embedding_cost",
            quantity: cost,
            unit: "micro_usd",
            sourceResourceType: "knowledge_query",
            sourceResourceId: usageId,
            idempotencyKey: `knowledge.query_cost:${usageId}`,
            ...(processingResidency ? { processingResidency } : {}),
            // Durable receipt inserted before the debit in this same transaction.
            // The service is the writer, not an inferred causal human.
            initiator: { kind: "service", subjectId: "worker:knowledge-query" },
            initiatorContext: { creditDebitAttribution: paidAttribution },
          });
        if (paidSettings && cost > 0)
          await applyCreditDebitAfterUse(queryDb, {
            accountId: context.accountId,
            workspaceId: context.workspaceId,
            type: "document_embedding_debit",
            amountMicros: cost,
            sourceType: "knowledge_query",
            sourceId: usageId,
            idempotencyKey: `knowledge.query_embedding:${usageId}`,
            metadata: {
              model: embedding.model,
              bytes,
              // This context is constructed by the trusted HTTP/MCP host, never
              // from request input. The ledger resolves the immutable exact turn;
              // an API key's subject (or a session creator) is not a human.
              ...(billingActor.kind === "agent"
                ? { turnId: billingActor.turnId }
                : billingActor.kind === "human"
                  ? { initiatingHumanSubjectId: billingActor.subjectId }
                  : {}),
            },
          });
      }
      return { ...found, searchMode: request.mode };
    });
  };
  if (!paidSettings) return retrieveThenSettle((work) => work(db));
  // Admission and settlement are each serialized across all workspaces of the
  // account, in two short transactions around the provider call. The
  // reservation holds quota, not credits.
  const accountLocked = <T>(work: (lockedDb: Database) => Promise<T>) =>
    withKnowledgeQueryAccountLock(db, context.accountId, context.workspaceId, work);
  let release: (() => void) | undefined;
  try {
    const refused = await accountLocked(
      async (lockedDb): Promise<KnowledgeEntryListResponse | null> => {
        const balance = await getSpendableCreditBalance(lockedDb, context.accountId);
        if (balance.balanceMicros <= 0)
          return keywordFallback(lockedDb, new KnowledgeVectorFundingError(), "awaiting_funding");
        const attribution =
          billingActor.kind === "agent"
            ? await creditDebitAttributionForTurn(lockedDb, {
                accountId: context.accountId,
                workspaceId: context.workspaceId,
                turnId: billingActor.turnId,
              })
            : null;
        if (attribution) paidAttribution = attribution;
        const refusal = await checkWorkspaceAllowance(lockedDb, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          subjectId:
            billingActor.kind === "human"
              ? billingActor.subjectId
              : attribution?.kind === "turn"
                ? attribution.initiatingHumanSubjectId
                : null,
        });
        if (refusal)
          return keywordFallback(
            lockedDb,
            Object.assign(new Error(refusal.message), refusal),
            "quota",
          );
        const now = new Date();
        const minuteBytes = await sumUsageQuantity(lockedDb, {
          accountId: context.accountId,
          eventType: "document.query_embedding_bytes",
          since: new Date(now.getTime() - 60_000),
        });
        const monthBytes = await sumUsageQuantity(lockedDb, {
          accountId: context.accountId,
          eventType: "document.query_embedding_bytes",
          since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        });
        const minuteMicros = await sumUsageQuantity(lockedDb, {
          accountId: context.accountId,
          eventType: "document.query_embedding_cost",
          since: new Date(now.getTime() - 60_000),
        });
        const monthMicros = await sumUsageQuantity(lockedDb, {
          accountId: context.accountId,
          eventType: "document.query_embedding_cost",
          since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        });
        const held = unsettledPaidQueries.get(context.accountId) ?? { bytes: 0, micros: 0 };
        const nextBytes = held.bytes + bytes;
        const nextMicros = held.micros + cost;
        if (
          minuteBytes + nextBytes > MAX_PAID_QUERY_BYTES_PER_MINUTE ||
          monthBytes + nextBytes > MAX_PAID_QUERY_BYTES_PER_MONTH ||
          minuteMicros + nextMicros > MAX_PAID_QUERY_MICROS_PER_MINUTE ||
          monthMicros + nextMicros > MAX_PAID_QUERY_MICROS_PER_MONTH
        )
          return keywordFallback(
            lockedDb,
            new KnowledgeVectorQueryRejectedError(
              "quota",
              "Paid Knowledge query rate limit reached",
            ),
            "quota",
          );
        release = reservePaidQuery(context.accountId, bytes, cost);
        return null;
      },
    );
    return refused ?? (await retrieveThenSettle(accountLocked));
  } finally {
    release?.();
  }
}
