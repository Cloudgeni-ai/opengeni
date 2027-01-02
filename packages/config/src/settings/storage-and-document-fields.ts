import { z } from "zod";
import {
  DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  MAX_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  MAX_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  MAX_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
} from "../defaults";
import { EnvBoolean } from "./env-values";

/** A whole number inside the bounds the Knowledge indexing pass can honor. */
function knowledgeIndexSetting(env: string, min: number, max: number) {
  const message = `${env} must be a whole number from ${min} to ${max}`;
  return z.coerce.number({ message }).int(message).min(min, message).max(max, message);
}

/** Every object storage backend a deployment can configure. */
export const OBJECT_STORAGE_BACKENDS = ["s3-compatible", "aws-s3", "azure-blob", "gcs"] as const;

export const objectStorageFields = {
  objectStorageEndpoint: z.string().url().optional(),
  objectStorageInternalEndpoint: z.string().url().optional(),
  objectStorageSandboxEndpoint: z.string().url().optional(),
  objectStorageBackend: z.enum(OBJECT_STORAGE_BACKENDS).default("s3-compatible"),
  objectStorageBucket: z.string().min(1).default("opengeni-files"),
  objectStorageRegion: z.string().min(1).default("us-east-1"),
  objectStorageS3Provider: z.string().min(1).default("Minio"),
  objectStorageAccessKeyId: z.string().optional(),
  objectStorageSecretAccessKey: z.string().optional(),
  objectStorageForcePathStyle: EnvBoolean.default(true),
  objectStorageAzureConnectionString: z.string().optional(),
  objectStorageAzureAccountName: z.string().optional(),
  objectStorageAzureAccountKey: z.string().optional(),
  objectStorageAzureEndpoint: z.string().url().optional(),
  // How the Azure Blob backend signs in (OPENGENI_OBJECT_STORAGE_AZURE_AUTH).
  // `shared_key` uses the connection string or account key and signs URLs
  // with it. `deployment_identity` (AZURE_TENANT_ID and AZURE_CLIENT_ID with
  // AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET) and `managed_identity`
  // (the host's managed identity; AZURE_CLIENT_ID picks a user-assigned one)
  // sign in with a Microsoft Entra token and sign URLs as user delegation SAS,
  // so the storage account can turn Shared Key access off.
  objectStorageAzureAuth: z
    .enum(["shared_key", "deployment_identity", "managed_identity"])
    .default("shared_key"),
  objectStorageGcsProjectId: z.string().optional(),
  objectStorageGcsCredentialsJson: z.string().optional(),
  objectStorageGcsKeyFilename: z.string().optional(),
  objectStorageGcsApiEndpoint: z.string().url().optional(),
};

export const documentFields = {
  documentParser: z.string().min(1).default("liteparse"),
  // Languages scanned pages and pictures are read in, as Tesseract names them,
  // joined with "+": "nor+eng". The worker image has data for eng and nor.
  // OPENGENI_DOCUMENT_OCR_LANGUAGES
  documentOcrLanguages: z
    .string()
    .regex(/^[A-Za-z_]+(?:\+[A-Za-z_]+)*$/u)
    .default("eng"),
  documentChunkSize: z.coerce.number().int().positive().default(1200),
  documentChunkOverlap: z.coerce.number().int().nonnegative().default(160),
  documentEmbeddingProvider: z.enum(["openai", "deterministic"]).default("openai"),
  documentEmbeddingModel: z.string().min(1).default("text-embedding-3-large"),
  documentEmbeddingDimensions: z.coerce.number().int().positive().default(3072),
  documentEmbeddingApiKey: z.string().optional(),
  documentEmbeddingBaseUrl: z.string().url().optional(),
  // How OpenAI-compatible document embeddings sign in. `deployment_identity`
  // is for an Azure OpenAI v1 resource (OPENGENI_DOCUMENT_EMBEDDING_BASE_URL
  // set to its /openai/v1 URL, the deployment name as the model): a Microsoft
  // Entra token for the deployment's own identity, the standard
  // AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or
  // AZURE_CLIENT_SECRET, instead of a static key.
  // OPENGENI_DOCUMENT_EMBEDDING_AUTH
  documentEmbeddingAuth: z.enum(["api_key", "deployment_identity"]).default("api_key"),
  documentEmbeddingBillingMode: z.enum(["usage_only", "shadow", "credits"]).default("usage_only"),
  // Knowledge vector indexing throughput (the control worker's indexKnowledge
  // pass, docs/knowledge.md). A pass claims a round of jobs, embeds one
  // request per job and repeats until nothing is due or its budget is spent.
  // Jobs claimed per round. Env: OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND.
  knowledgeIndexJobsPerRound: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND",
    1,
    MAX_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  ).default(DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND),
  // Chunks sent in one embedding request and stored in one transaction.
  // Env: OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST.
  knowledgeIndexChunksPerRequest: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST",
    1,
    MAX_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  ).default(DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST),
  // How long one pass keeps claiming new rounds. 0 runs one round per pass,
  // which is the cadence before this setting existed (the round still waits
  // for the chunk rate below). Env: OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS.
  knowledgeIndexPassBudgetMs: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS",
    0,
    MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  ).default(DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS),
  // The long-run cap on chunks Knowledge indexing sends to a remote embedder
  // per minute (any 60 seconds hold at most this plus one round). Each request
  // waits until the cap allows its own chunks, and a cap below the configured
  // round shrinks its requests. 0 removes the limit, leaving one request at a
  // time as the only bound.
  // Env: OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE.
  knowledgeIndexMaxChunksPerMinute: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE",
    0,
    MAX_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  ).default(DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE),
};

export const documentCurationFields = {
  // Explicit commercial cutover. Existing queued revisions remain unpriced;
  // only jobs created at or after this instant may enter the paid rail.
  documentEmbeddingCreditsActivatedAt: z.iso.datetime().optional(),
  // Customer tariff for the exact UTF-8 bytes sent to the embedder. Zero leaves
  // the paid mode unavailable; no commercial rate is selected by this PR.
  documentEmbeddingRateMicrosPerMillionBytes: z.coerce.number().int().nonnegative().default(0),
  documentCurationProvider: z.enum(["openai", "heuristic", "none"]).default("openai"),
  documentCurationModel: z.string().min(1).default("gpt-4o-mini"),
  documentCurationApiKey: z.string().optional(),
  documentCurationBaseUrl: z.string().url().optional(),
};
