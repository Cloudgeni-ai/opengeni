import type OpenAI from "openai";
import { type Settings, deploymentAzureEntraCredential } from "@opengeni/config";
import { sharedAzureEntraAccessTokenSource } from "@opengeni/network/azure-entra";
import { reportEmbeddingUsage } from "./embedding-usage";
import { DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS, DEFAULT_DOCUMENT_EMBEDDING_MODEL } from "./limits";
import type { DocumentEmbedOptions, DocumentEmbedder } from "./types";

function embeddingTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * How a document model provider signs in: a static key, or an access token
 * fetched before each request, such as a cached Microsoft Entra token for
 * the deployment's own identity. `discard` drops a token the provider
 * rejected, so the next request signs in again.
 */
export type DocumentModelCredential =
  | string
  | { (): Promise<string>; discard?(token: string): void };

/** One provider's credential as an OpenAI client uses it. */
export class ProviderSignIn {
  private lastToken: string | undefined;
  readonly credential: DocumentModelCredential | undefined;

  /** `null` means no credential at all, not the OPENAI_API_KEY fallback. */
  constructor(credential: DocumentModelCredential | null | undefined) {
    this.credential = credential === null ? undefined : (credential ?? process.env.OPENAI_API_KEY);
  }

  /** The OpenAI client's API key: the key, or a function it calls before each request. */
  clientApiKey(): string | (() => Promise<string>) | undefined {
    const credential = this.credential;
    return typeof credential === "function"
      ? async () => (this.lastToken = await credential())
      : credential;
  }

  /** Forgets a token the provider rejected. */
  rejected(error: unknown): void {
    const credential = this.credential;
    if (typeof credential === "function" && this.lastToken && hasStatus(error, 401))
      credential.discard?.(this.lastToken);
  }
}

function hasStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" && error !== null && (error as { status?: unknown }).status === status
  );
}

export class OpenAIEmbeddingProvider implements DocumentEmbedder {
  private clientPromise: Promise<OpenAI> | null = null;
  private readonly signIn: ProviderSignIn;
  private readonly baseURL: string | undefined;

  constructor(args: {
    /** A key or token source; `null` for none, without the OPENAI_API_KEY fallback. */
    apiKey?: DocumentModelCredential | null | undefined;
    baseURL?: string | undefined;
    defaultHeaders?: Record<string, string> | undefined;
    defaultQuery?: Record<string, string> | undefined;
    model?: string | undefined;
    dimensions?: number | undefined;
  }) {
    this.signIn = new ProviderSignIn(args.apiKey);
    this.baseURL = args.baseURL;
    this.defaultHeaders = args.defaultHeaders;
    this.defaultQuery = args.defaultQuery;
    this.model = args.model ?? DEFAULT_DOCUMENT_EMBEDDING_MODEL;
    this.dimensions = args.dimensions ?? DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS;
    // Where the OpenAI SDK sends without a configured base URL.
    this.endpoint = args.baseURL ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  }

  readonly model: string;
  readonly dimensions: number;
  readonly endpoint: string;
  private readonly defaultHeaders: Record<string, string> | undefined;
  private readonly defaultQuery: Record<string, string> | undefined;

  /** Without a credential every request fails before reaching the provider. */
  get available(): boolean {
    return Boolean(this.signIn.credential);
  }

  async embedMany(texts: string[], options?: DocumentEmbedOptions): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += 64) {
      const batch = texts.slice(start, start + 64);
      const client = await this.openai();
      const response = await client.embeddings
        .create(
          { model: this.model, input: batch, dimensions: this.dimensions },
          {
            // One HTTP attempt; without it the client retries on its own clock.
            ...(options?.retry === false ? { maxRetries: 0 } : {}),
            // The client rejects at once on a signal that is already aborted.
            ...(options?.signal ? { signal: options.signal } : {}),
          },
        )
        .catch((error: unknown) => {
          this.signIn.rejected(error);
          throw error;
        });
      // The provider answered, so it billed this request.
      const usage = (response as { usage?: { prompt_tokens?: unknown; total_tokens?: unknown } })
        .usage;
      reportEmbeddingUsage({
        model: this.model,
        endpoint: this.endpoint,
        inputs: batch.length,
        inputTokens: embeddingTokenCount(usage?.prompt_tokens),
        totalTokens: embeddingTokenCount(usage?.total_tokens),
      });
      for (const item of response.data) {
        out.push(validateEmbedding(item.embedding, this.dimensions, this.model));
      }
    }
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [embedding] = await this.embedMany([text]);
    if (!embedding) {
      throw new Error("Embedding provider returned no query embedding");
    }
    return embedding;
  }

  private async openai(): Promise<OpenAI> {
    const apiKey = this.signIn.clientApiKey();
    if (!apiKey) {
      throw new Error("OpenAI document embeddings require an API key");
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

export class DeterministicEmbeddingProvider implements DocumentEmbedder {
  readonly local = true;
  constructor(
    readonly dimensions = DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS,
    readonly model = `deterministic-local-${dimensions}`,
  ) {}

  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map((text) => deterministicEmbedding(text, this.dimensions));
  }

  async embedQuery(text: string): Promise<number[]> {
    return deterministicEmbedding(text, this.dimensions);
  }
}

/** The deployment's configured document embedder, as Knowledge uses it. */
export function createDocumentEmbedder(settings?: Settings): DocumentEmbedder {
  const dimensions = settings?.documentEmbeddingDimensions ?? DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS;
  return settings?.documentEmbeddingProvider === "deterministic"
    ? new DeterministicEmbeddingProvider(dimensions, settings.documentEmbeddingModel)
    : new OpenAIEmbeddingProvider({
        ...documentOpenAIEmbeddingConfig(settings),
        model: settings?.documentEmbeddingModel ?? DEFAULT_DOCUMENT_EMBEDDING_MODEL,
        dimensions,
      });
}

export function documentOpenAIEmbeddingConfig(settings?: Settings): {
  apiKey?: DocumentModelCredential | null | undefined;
  baseURL?: string | undefined;
  defaultHeaders?: Record<string, string> | undefined;
  defaultQuery?: Record<string, string> | undefined;
} {
  if (!settings) return {};
  if (settings.documentEmbeddingAuth === "deployment_identity") {
    // An Azure OpenAI v1 resource, signed in to as the deployment's own
    // identity. Without that identity or the resource's base URL nothing is
    // sent, and no other key is tried.
    const identity = deploymentAzureEntraCredential(settings);
    const baseURL = settings.documentEmbeddingBaseUrl;
    return identity && baseURL
      ? { apiKey: sharedAzureEntraAccessTokenSource(identity), baseURL }
      : { apiKey: null };
  }
  if (settings.documentEmbeddingApiKey || settings.documentEmbeddingBaseUrl) {
    return {
      apiKey:
        settings.documentEmbeddingApiKey ?? settings.openaiApiKey ?? settings.azureOpenaiApiKey,
      baseURL:
        settings.documentEmbeddingBaseUrl ?? settings.openaiBaseUrl ?? settings.azureOpenaiBaseUrl,
    };
  }
  if (settings.openaiProvider === "azure") {
    const baseURL = settings.azureOpenaiBaseUrl ?? azureDeploymentBaseUrl(settings);
    // Only the chat key or static token signs an embedding request here. A
    // keyless chat sign-in (managed, workload or deployment identity) swaps in
    // an Entra token on the chat client alone, so it leaves embeddings without
    // a credential: nothing is sent until embeddings are configured.
    return {
      apiKey: settings.azureOpenaiApiKey ?? settings.azureOpenaiAdToken ?? null,
      baseURL,
      defaultQuery: azureOpenAIDefaultQuery(settings, baseURL),
      defaultHeaders:
        settings.azureOpenaiAdToken && !settings.azureOpenaiApiKey
          ? { Authorization: `Bearer ${settings.azureOpenaiAdToken}` }
          : undefined,
    };
  }
  return {
    apiKey: settings.openaiApiKey,
    baseURL: settings.openaiBaseUrl,
  };
}

function azureDeploymentBaseUrl(settings: Settings): string {
  const endpoint = settings.azureOpenaiEndpoint?.replace(/\/+$/, "");
  if (!endpoint || !settings.azureOpenaiDeployment) {
    throw new Error("Azure OpenAI endpoint/deployment settings are incomplete");
  }
  return `${endpoint}/openai/deployments/${settings.azureOpenaiDeployment}`;
}

function azureOpenAIDefaultQuery(
  settings: Pick<Settings, "azureOpenaiApiVersion">,
  baseURL: string,
): Record<string, string> | undefined {
  if (!settings.azureOpenaiApiVersion) return undefined;
  const normalized = baseURL.replace(/\/+$/, "").toLowerCase();
  if (normalized.endsWith("/openai/v1")) {
    return undefined;
  }
  return { "api-version": settings.azureOpenaiApiVersion };
}

export function deterministicEmbedding(
  text: string,
  dimensions = DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS,
): number[] {
  const values = new Array(dimensions).fill(0);
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const token of tokens) {
    let hash = 2166136261;
    for (const char of token) {
      hash ^= char.codePointAt(0) ?? 0;
      hash = Math.imul(hash, 16777619);
    }
    values[Math.abs(hash) % dimensions] += 1;
  }
  const norm = Math.hypot(...values) || 1;
  return values.map((value) => Number((value / norm).toFixed(6)));
}

export function validateEmbedding(values: number[], dimensions: number, model: string): number[] {
  if (values.length !== dimensions) {
    throw new Error(
      `Embedding model ${model} returned ${values.length} dimensions; expected ${dimensions}`,
    );
  }
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error(`Embedding model ${model} returned non-finite values`);
  }
  return values;
}
