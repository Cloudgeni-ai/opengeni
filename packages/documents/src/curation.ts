import type OpenAI from "openai";
import type { Settings } from "@opengeni/config";
import type { KnowledgeSourceKind } from "@opengeni/contracts";
import {
  type DocumentModelCredential,
  ProviderSignIn,
  documentOpenAIEmbeddingConfig,
} from "./embedding";
import { DEFAULT_DOCUMENT_CURATION_MODEL } from "./limits";
import { normalizeKnowledgeSourceKind } from "./rows";
import type {
  DocumentCurationCandidateBase,
  DocumentCurationInput,
  DocumentCurationOutcome,
  DocumentCurator,
} from "./types";
import { cleanString, cleanStringArray } from "./values";

/**
 * Deterministic no-network curation: first meaningful line becomes the title,
 * the opening text becomes the summary, and the kind is guessed from the
 * filename/content type. Never proposes a base move (confidence 0). Used as
 * the `heuristic` provider and as the in-pipeline fallback when the LLM
 * curator fails — a drop must always end up named and summarized.
 */
export function heuristicCuration(
  input: DocumentCurationInput,
  contentType = "application/octet-stream",
): DocumentCurationOutcome {
  const firstLine = input.text
    .split("\n")
    .map((line) => line.replace(/^[#>\s*-]+/, "").trim())
    .find((line) => line.length >= 3);
  const title = (firstLine ?? input.title).slice(0, 120).trim() || input.title;
  const summaryWindow = input.text.replace(/\s+/g, " ").trim().slice(0, 360);
  const summary =
    summaryWindow.length === 360 ? `${summaryWindow.slice(0, 357)}...` : summaryWindow;
  return {
    title,
    summary: summary || null,
    sourceKind: heuristicSourceKind(input.filename, contentType),
    topics: [],
    targetBaseId: null,
    confidence: 0,
    reason: null,
  };
}

function heuristicSourceKind(rawFilename: string, rawContentType: string): KnowledgeSourceKind {
  const filename = rawFilename.toLowerCase();
  const contentType = rawContentType.toLowerCase();
  if (filename.endsWith(".eml") || contentType === "message/rfc822") return "email";
  if (filename.endsWith(".vtt") || filename.endsWith(".srt") || filename.includes("transcript")) {
    return "meeting_transcript";
  }
  if (contentType === "text/html") return "web";
  if (contentType === "application/pdf" || filename.endsWith(".docx") || filename.endsWith(".md")) {
    return "document";
  }
  return "manual_upload";
}

export class HeuristicCurationProvider implements DocumentCurator {
  readonly model = "heuristic";

  async curate(input: DocumentCurationInput): Promise<DocumentCurationOutcome> {
    return heuristicCuration(input);
  }
}

const CURATION_SYSTEM_PROMPT = [
  "You organize a team knowledge base. Given the beginning of a dropped document",
  "and the list of existing collections (bases), return STRICT JSON with keys:",
  '"title" (concise, specific, <= 120 chars, no filename extensions),',
  '"summary" (2-3 sentences, plain prose, what the document is and why it matters),',
  '"sourceKind" (one of: manual_upload, meeting_transcript, repository, email, chat, document, web, other),',
  '"topics" (3-6 short lowercase tags),',
  '"targetBaseId" (the id of the best-fitting existing base, or null if none fits),',
  '"confidence" (0..1 — how sure you are the document belongs in targetBaseId),',
  '"reason" (one sentence explaining the filing choice).',
  "Only pick a targetBaseId from the provided list. If the document fits no base",
  "well, return targetBaseId null and confidence 0. Respond with JSON only.",
].join(" ");

export class OpenAICurationProvider implements DocumentCurator {
  private clientPromise: Promise<OpenAI> | null = null;
  private readonly signIn: ProviderSignIn;
  private readonly baseURL: string | undefined;
  private readonly defaultHeaders: Record<string, string> | undefined;
  private readonly defaultQuery: Record<string, string> | undefined;
  readonly model: string;

  constructor(args: {
    /** A key or token source; `null` for none, without the OPENAI_API_KEY fallback. */
    apiKey?: DocumentModelCredential | null | undefined;
    baseURL?: string | undefined;
    defaultHeaders?: Record<string, string> | undefined;
    defaultQuery?: Record<string, string> | undefined;
    model?: string | undefined;
  }) {
    this.signIn = new ProviderSignIn(args.apiKey);
    this.baseURL = args.baseURL;
    this.defaultHeaders = args.defaultHeaders;
    this.defaultQuery = args.defaultQuery;
    this.model = args.model ?? DEFAULT_DOCUMENT_CURATION_MODEL;
  }

  async curate(input: DocumentCurationInput): Promise<DocumentCurationOutcome> {
    const client = await this.openai();
    const response = await client.chat.completions
      .create({
        model: this.model,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: CURATION_SYSTEM_PROMPT },
          {
            role: "user",
            content: JSON.stringify({
              filename: input.filename,
              currentTitle: input.title,
              bases: input.bases,
              text: input.text,
            }),
          },
        ],
      })
      .catch((error: unknown) => {
        this.signIn.rejected(error);
        throw error;
      });
    const raw = response.choices[0]?.message?.content;
    if (!raw) {
      throw new Error("curation model returned no content");
    }
    return parseCurationOutcome(raw, input.bases);
  }

  private async openai(): Promise<OpenAI> {
    const apiKey = this.signIn.clientApiKey();
    if (!apiKey) {
      throw new Error("OpenAI document curation requires an API key");
    }
    this.clientPromise ??= import("openai").then(
      ({ default: OpenAIClient }) =>
        new OpenAIClient({
          apiKey,
          ...(this.baseURL ? { baseURL: this.baseURL } : {}),
          ...(this.defaultQuery ? { defaultQuery: this.defaultQuery } : {}),
          ...(this.defaultHeaders ? { defaultHeaders: this.defaultHeaders } : {}),
        }),
    );
    return await this.clientPromise;
  }
}

/** Parse + clamp model output; a targetBaseId outside the candidate list is dropped. */
export function parseCurationOutcome(
  raw: string,
  bases: DocumentCurationCandidateBase[],
): DocumentCurationOutcome {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("curation model returned non-object JSON");
  }
  const record = parsed as Record<string, unknown>;
  const knownBase = bases.find((base) => base.id === record.targetBaseId);
  const confidence =
    typeof record.confidence === "number" && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence))
      : 0;
  return {
    title:
      cleanString(typeof record.title === "string" ? record.title.slice(0, 200) : null) ?? null,
    summary:
      cleanString(typeof record.summary === "string" ? record.summary.slice(0, 2000) : null) ??
      null,
    sourceKind:
      typeof record.sourceKind === "string"
        ? normalizeKnowledgeSourceKind(record.sourceKind)
        : null,
    topics: cleanStringArray(
      Array.isArray(record.topics)
        ? record.topics.filter((topic): topic is string => typeof topic === "string").slice(0, 8)
        : [],
    ).map((topic) => topic.toLowerCase().slice(0, 60)),
    targetBaseId: knownBase?.id ?? null,
    confidence: knownBase ? confidence : 0,
    reason:
      cleanString(typeof record.reason === "string" ? record.reason.slice(0, 500) : null) ?? null,
  };
}

export function createDocumentCurator(settings?: Settings): DocumentCurator | undefined {
  const provider = settings?.documentCurationProvider ?? "openai";
  if (provider === "none") return undefined;
  if (provider === "heuristic") return new HeuristicCurationProvider();
  const embeddingConfig = documentOpenAIEmbeddingConfig(settings);
  const baseURL = settings?.documentCurationBaseUrl ?? embeddingConfig.baseURL;
  // A deployment-identity token only ever goes to the embedding resource it
  // was issued for; curation at another address needs its own key.
  const inherited =
    typeof embeddingConfig.apiKey === "function" && baseURL !== embeddingConfig.baseURL
      ? null
      : embeddingConfig.apiKey;
  return new OpenAICurationProvider({
    apiKey: settings?.documentCurationApiKey ?? inherited,
    baseURL,
    defaultHeaders: embeddingConfig.defaultHeaders,
    defaultQuery: embeddingConfig.defaultQuery,
    model: settings?.documentCurationModel ?? DEFAULT_DOCUMENT_CURATION_MODEL,
  });
}
