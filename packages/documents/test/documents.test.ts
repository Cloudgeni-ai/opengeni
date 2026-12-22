import { describe, expect, test } from "bun:test";
import { LiteParse } from "@llamaindex/liteparse";
import { testSettings } from "@opengeni/testing";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import {
  DeterministicEmbeddingProvider,
  HeuristicCurationProvider,
  RecursiveTextChunker,
  canViewDocument,
  chunkText,
  createDocumentEmbedder,
  createDocumentServices,
  decodeKnowledgeBrowseCursor,
  decodeDocumentIndexCheckpoint,
  deterministicEmbedding,
  documentOpenAIEmbeddingConfig,
  encodeDocumentIndexCheckpoint,
  encodeKnowledgeBrowseCursor,
  heuristicCuration,
  OpenAIEmbeddingProvider,
  parseCurationOutcome,
  parseDocumentBytes,
  resolveDocumentAuthority,
  searchEffectiveDocuments,
} from "../src";

describe("documents", () => {
  test("authorizes source bytes with the immutable initiating subject before add and index", async () => {
    const read = (module: string) =>
      readFile(new URL(`../src/${module}.ts`, import.meta.url), "utf8");
    const source = await read("documents");
    const add = source.slice(
      source.indexOf("export async function addDocumentToBase"),
      source.indexOf("export async function moveDocumentToBase"),
    );
    expect(add).toContain("subjectId: fileAuthoritySubjectId");
    expect(add).toContain("createdBy: fileAuthoritySubjectId");
    expect(add).toContain("document file authority must match the exact initiating subject");
    const indexing = await read("indexing");
    const index = indexing.slice(
      indexing.indexOf("export async function indexDocumentNow"),
      indexing.indexOf("async function requireReadyFile"),
    );
    expect(index).toContain("claimKnowledgeDocumentPreparation(db, identity)");
    expect(index).toContain("const file = preparation.file");
    const readyFile = indexing.slice(indexing.indexOf("async function requireReadyFile"));
    expect(readyFile).toContain("getFilesForSubject(db");
    expect(readyFile).not.toContain("requireFile(db");
  });

  test("binds opaque Knowledge browse cursors to subject, parent, and filters", () => {
    const scope = {
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      initiatingSubjectId: "user:owner",
      parentId: null,
      topic: "security",
      sourceKinds: ["document"] as const,
    };
    const cursor = encodeKnowledgeBrowseCursor(scope, 42n);
    expect(decodeKnowledgeBrowseCursor(cursor, scope)).toBe(42n);
    expect(() =>
      decodeKnowledgeBrowseCursor(cursor, { ...scope, initiatingSubjectId: "user:other" }),
    ).toThrow("different scope");
    expect(() =>
      decodeKnowledgeBrowseCursor(cursor, {
        ...scope,
        parentId: "document:33333333-3333-4333-8333-333333333333",
        parentRevision: "7",
      }),
    ).toThrow("invalid knowledge browse cursor");
    expect(() => decodeKnowledgeBrowseCursor(cursor, { ...scope, topic: "finance" })).toThrow(
      "different scope",
    );
    expect(() => decodeKnowledgeBrowseCursor("not-a-cursor", scope)).toThrow(
      "invalid knowledge browse cursor",
    );
    expect(() => decodeKnowledgeBrowseCursor("a".repeat(1_025), scope)).toThrow(
      "invalid knowledge browse cursor",
    );
    const oversized = encodeKnowledgeBrowseCursor(scope, 9_223_372_036_854_775_808n);
    expect(() => decodeKnowledgeBrowseCursor(oversized, scope)).toThrow(
      "invalid knowledge browse cursor",
    );

    const parentScope = {
      ...scope,
      parentId: "document:33333333-3333-4333-8333-333333333333",
      parentRevision: "7",
    };
    const parentCursor = encodeKnowledgeBrowseCursor(parentScope, 2n);
    expect(decodeKnowledgeBrowseCursor(parentCursor, parentScope)).toBe(2n);
    expect(() =>
      decodeKnowledgeBrowseCursor(parentCursor, { ...parentScope, parentRevision: "8" }),
    ).toThrow("different scope");
  });

  test("round-trips document index checkpoints only within their frozen authority scope", () => {
    const scope = {
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      initiatingSubjectId: "user:owner",
    };
    const checkpoint = encodeDocumentIndexCheckpoint({ ...scope, sequence: 42n });
    expect(decodeDocumentIndexCheckpoint(checkpoint, scope)).toBe(42n);
    expect(() =>
      decodeDocumentIndexCheckpoint(checkpoint, {
        ...scope,
        workspaceId: "33333333-3333-4333-8333-333333333333",
      }),
    ).toThrow("different workspace or subject");
    expect(() =>
      decodeDocumentIndexCheckpoint(checkpoint, {
        ...scope,
        initiatingSubjectId: "user:other",
      }),
    ).toThrow("different workspace or subject");
    expect(() => decodeDocumentIndexCheckpoint("not-a-checkpoint", scope)).toThrow(
      "invalid document index checkpoint",
    );
    expect(() => encodeDocumentIndexCheckpoint({ ...scope, sequence: -1n })).toThrow(
      "checkpoint sequence is invalid",
    );
  });

  test("requires canonical bounded subjects for legacy personal authority", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const document = {
      authorityKind: "personal",
      authorityWorkspaceId: workspaceId,
      authoritySubjectId: "subject:owner",
    } as const;

    expect(canViewDocument(document, "subject:owner", workspaceId)).toBe(true);
    expect(canViewDocument(document, "subject:other", workspaceId)).toBe(false);
    expect(canViewDocument(document, undefined, workspaceId)).toBe(false);
    expect(canViewDocument(document, null, workspaceId)).toBe(false);

    const overlongSubject = "ø".repeat(513);
    const malformedSubjects: Array<[authoritySubjectId: string, viewerSubjectId: string]> = [
      ["", ""],
      ["   ", "   "],
      [" subject:owner", " subject:owner"],
      ["subject:owner ", "subject:owner"],
      ["subject:owner", " subject:owner"],
      ["subject:owner", "subject:owner "],
      [overlongSubject, overlongSubject],
      ["subject:owner", overlongSubject],
    ];
    for (const [authoritySubjectId, viewerSubjectId] of malformedSubjects) {
      expect(
        canViewDocument({ ...document, authoritySubjectId }, viewerSubjectId, workspaceId),
      ).toBe(false);
    }
  });

  test("keeps legacy authority workspace-anchored and fails closed for ambiguous tuples", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const siblingWorkspaceId = "22222222-2222-4222-8222-222222222222";
    const document = {
      authorityKind: "personal",
      authorityWorkspaceId: workspaceId,
      authoritySubjectId: "subject:owner",
    } as const;
    expect(canViewDocument(document, undefined, workspaceId)).toBe(false);
    expect(canViewDocument(document, "subject:other", workspaceId)).toBe(false);
    expect(canViewDocument(document, "subject:owner", workspaceId)).toBe(true);
    expect(canViewDocument(document, "subject:owner", siblingWorkspaceId)).toBe(false);
    expect(canViewDocument(document, "subject:owner")).toBe(false);
    expect(
      canViewDocument(
        { authorityKind: "personal", authoritySubjectId: "subject:owner" },
        "subject:owner",
        workspaceId,
      ),
    ).toBe(false);
    expect(
      canViewDocument(
        {
          authorityKind: "workspace",
          authorityWorkspaceId: workspaceId,
          authoritySubjectId: null,
        },
        undefined,
        workspaceId,
      ),
    ).toBe(true);
    expect(
      canViewDocument(
        {
          authorityKind: "workspace",
          authorityWorkspaceId: workspaceId,
          authoritySubjectId: null,
        },
        undefined,
        siblingWorkspaceId,
      ),
    ).toBe(false);
    expect(
      canViewDocument(
        {
          authorityKind: "organization",
          authorityWorkspaceId: null,
          authoritySubjectId: null,
        },
        undefined,
        siblingWorkspaceId,
      ),
    ).toBe(true);
    expect(
      canViewDocument(
        {
          authorityKind: "legacy-ambiguous",
          authorityWorkspaceId: workspaceId,
          authoritySubjectId: null,
        },
        "subject:owner",
        workspaceId,
      ),
    ).toBe(false);
  });

  test("lets activated personal authority follow only its exact owner across workspaces", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const siblingWorkspaceId = "22222222-2222-4222-8222-222222222222";
    const document = {
      authorityKind: "personal",
      authorityWorkspaceId: null,
      authoritySubjectId: "subject:owner",
    } as const;

    expect(canViewDocument(document, "subject:owner", workspaceId)).toBe(true);
    expect(canViewDocument(document, "subject:owner", siblingWorkspaceId)).toBe(true);
    expect(canViewDocument(document, "subject:other", siblingWorkspaceId)).toBe(false);
    expect(canViewDocument(document, null, siblingWorkspaceId)).toBe(false);
  });

  test("resolves fixed authority tuples and deterministic legacy compatibility", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    expect(resolveDocumentAuthority({ kind: "organization", workspaceId })).toEqual({
      kind: "organization",
      workspaceId: null,
      subjectId: null,
    });
    expect(resolveDocumentAuthority({ kind: "workspace", workspaceId })).toEqual({
      kind: "workspace",
      workspaceId,
      subjectId: null,
    });
    expect(
      resolveDocumentAuthority({
        legacyVisibility: "private",
        workspaceId,
        initiatingSubjectId: "subject:owner",
      }),
    ).toEqual({ kind: "personal", workspaceId, subjectId: "subject:owner" });
    expect(() =>
      resolveDocumentAuthority({ kind: "personal", workspaceId, initiatingSubjectId: null }),
    ).toThrow("personal documents require an initiating subject");
    expect(() =>
      resolveDocumentAuthority({
        kind: "personal",
        workspaceId,
        initiatingSubjectId: "ø".repeat(513),
      }),
    ).toThrow("exceeds 1024 UTF-8 bytes");
    expect(() =>
      resolveDocumentAuthority({
        kind: "organization",
        legacyVisibility: "private",
        workspaceId,
        initiatingSubjectId: "subject:owner",
      }),
    ).toThrow("conflicts with legacy visibility");
  });

  test("fails before database or embedding work without an immutable initiating subject", async () => {
    let embedderCalled = false;
    await expect(
      searchEffectiveDocuments(
        {} as never,
        {
          accountId: "11111111-1111-4111-8111-111111111111",
          workspaceId: "22222222-2222-4222-8222-222222222222",
          query: "network policy",
          initiatingSubjectId: "   ",
          surface: "agent",
        },
        {
          embedder: {
            model: "test",
            dimensions: 3,
            embedMany: async () => [],
            embedQuery: async () => {
              embedderCalled = true;
              return [0, 0, 0];
            },
          },
        },
      ),
    ).rejects.toThrow("effective document retrieval requires an initiating subject");
    expect(embedderCalled).toBe(false);
  });

  test("retains exact uploaded text including whitespace and NUL", async () => {
    const parsed = await parseDocumentBytes(new TextEncoder().encode("  hello\0 world  "), {
      id: "file-1",
      filename: "notes.txt",
      safeFilename: "notes.txt",
      contentType: "text/plain",
      sizeBytes: 14,
      status: "ready",
      bucket: "opengeni-files",
      objectKey: "files/file-1/original/notes.txt",
      sha256: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(parsed.text).toBe("  hello\0 world  ");
  });

  test("recognizes ordinary text filenames when browsers send a generic MIME type", async () => {
    const parsed = await parseDocumentBytes(new TextEncoder().encode("generic mime text"), {
      id: "file-1",
      filename: "notes.txt",
      safeFilename: "notes.txt",
      contentType: "application/octet-stream",
      sizeBytes: 17,
      status: "ready",
      bucket: "opengeni-files",
      objectKey: "files/file-1/original/notes.txt",
      sha256: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(parsed.text).toBe("generic mime text");
  });

  test("converts PNG bytes without an ImageMagick runtime", async () => {
    const png = await sharp({
      create: { width: 32, height: 32, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    const parsed = await new LiteParse({ ocrEnabled: false, numWorkers: 1, quiet: true }).parse(
      png,
    );
    expect(parsed.totalPages).toBe(1);
  });

  test("rejects empty parsed documents", async () => {
    await expect(
      parseDocumentBytes(new TextEncoder().encode("   "), {
        id: "file-1",
        filename: "empty.txt",
        safeFilename: "empty.txt",
        contentType: "text/plain",
        sizeBytes: 3,
        status: "ready",
        bucket: "opengeni-files",
        objectKey: "files/file-1/original/empty.txt",
        sha256: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    ).rejects.toThrow("Parsed document is empty");
  });

  test("delegates non-text documents to the configured parser", async () => {
    const parsed = await parseDocumentBytes(
      new Uint8Array([1, 2, 3]),
      {
        id: "file-1",
        filename: "scan.pdf",
        safeFilename: "scan.pdf",
        contentType: "application/pdf",
        sizeBytes: 3,
        status: "ready",
        bucket: "opengeni-files",
        objectKey: "files/file-1/original/scan.pdf",
        sha256: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        name: "fake-parser",
        parse: async () => ({ text: "parsed pdf text", metadata: { page: 1 } }),
      },
    );
    expect(parsed).toEqual({ text: "parsed pdf text", metadata: { page: 1 } });
  });

  test("surfaces parser failures for unsupported binary documents", async () => {
    await expect(
      parseDocumentBytes(
        new Uint8Array([1, 2, 3]),
        {
          id: "file-1",
          filename: "scan.png",
          safeFilename: "scan.png",
          contentType: "image/png",
          sizeBytes: 3,
          status: "ready",
          bucket: "opengeni-files",
          objectKey: "files/file-1/original/scan.png",
          sha256: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          name: "fake-parser",
          parse: async () => {
            throw new Error("Unsupported document type");
          },
        },
      ),
    ).rejects.toThrow("Unsupported document type");
  });

  test("chunks text with paragraph boundaries and stable overlap", () => {
    const chunks = chunkText("alpha beta gamma\n\n delta epsilon zeta", 18, 6);
    expect(chunks).toEqual(["alpha beta gamma", "delta epsilon zeta"]);
  });

  test("chunker preserves parser and file metadata", () => {
    const chunks = new RecursiveTextChunker(80, 10).chunk(
      {
        text: "network policy runbook",
        metadata: { parser: "fake" },
      },
      {
        id: "file-1",
        filename: "runbook.txt",
        safeFilename: "runbook.txt",
        contentType: "text/plain",
        sizeBytes: 22,
        status: "ready",
        bucket: "opengeni-files",
        objectKey: "files/file-1/original/runbook.txt",
        sha256: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    );
    expect(chunks[0]?.metadata).toMatchObject({
      parser: "fake",
      filename: "runbook.txt",
      chunkIndex: 0,
    });
  });

  test("embeds text into deterministic unit-length vectors", async () => {
    const first = deterministicEmbedding("network policy network", 32);
    const second = await new DeterministicEmbeddingProvider(32).embedQuery(
      "network policy network",
    );
    expect(first).toEqual(second);
    expect(first).toHaveLength(32);
    expect(Math.hypot(...first)).toBeCloseTo(1, 5);
  });

  test("resolves Azure OpenAI config for document embeddings", () => {
    const config = documentOpenAIEmbeddingConfig({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "azure-key",
      azureOpenaiApiVersion: "2025-04-01-preview",
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
    } as Parameters<typeof documentOpenAIEmbeddingConfig>[0]);
    expect(config).toMatchObject({
      apiKey: "azure-key",
      baseURL: "https://example.openai.azure.com/openai/v1",
    });
    expect(config.defaultQuery).toBeUndefined();
  });

  test("keeps Azure api-version for deployment-style document embedding base URLs", () => {
    const config = documentOpenAIEmbeddingConfig({
      openaiProvider: "azure",
      azureOpenaiEndpoint: "https://example.openai.azure.com",
      azureOpenaiDeployment: "gpt-5.6-sol",
      azureOpenaiApiKey: "azure-key",
      azureOpenaiApiVersion: "2025-04-01-preview",
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
    } as Parameters<typeof documentOpenAIEmbeddingConfig>[0]);

    expect(config).toMatchObject({
      apiKey: "azure-key",
      baseURL: "https://example.openai.azure.com/openai/deployments/gpt-5.6-sol",
      defaultQuery: { "api-version": "2025-04-01-preview" },
    });
  });

  test("a keyless Azure chat sign-in leaves embeddings without a credential", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        seen.push(request.url);
        return Response.json({ error: { message: "unauthorized" } }, { status: 401 });
      },
    });
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "environment-key";
    try {
      for (const azureOpenaiAuthMode of [
        "managed_identity",
        "workload_identity",
        "deployment_identity",
      ]) {
        const config = documentOpenAIEmbeddingConfig({
          openaiProvider: "azure",
          azureOpenaiAuthMode,
          azureOpenaiBaseUrl: `http://127.0.0.1:${server.port}/openai/v1`,
          azureOpenaiApiKey: undefined,
          azureOpenaiAdToken: undefined,
          openaiApiKey: undefined,
          openaiBaseUrl: undefined,
        } as unknown as Parameters<typeof documentOpenAIEmbeddingConfig>[0]);
        expect(config.apiKey).toBeNull();
        const embedder = new OpenAIEmbeddingProvider(config);
        expect(embedder.available).toBe(false);
        await expect(embedder.embedMany(["private text"])).rejects.toThrow(
          "OpenAI document embeddings require an API key",
        );
      }
      expect(seen).toEqual([]);
    } finally {
      server.stop(true);
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  test("an OpenAI embedder without any credential reports itself unavailable", () => {
    const previous = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(new OpenAIEmbeddingProvider({}).available).toBe(false);
      expect(new OpenAIEmbeddingProvider({ apiKey: "key" }).available).toBe(true);
      process.env.OPENAI_API_KEY = "environment-key";
      expect(new OpenAIEmbeddingProvider({}).available).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
    // Local embeddings never need a credential.
    expect(new DeterministicEmbeddingProvider(3).available).not.toBe(false);
  });

  // Where Knowledge and tool-search text goes for a self-hosted deployment:
  // only to an endpoint the operator configured a credential for. Changing any
  // of these changes who receives document text; update "Document embeddings"
  // in docs/deployment.md too.
  describe("where document text is sent", () => {
    const PUBLIC_OPENAI = "https://api.openai.com/v1";
    const embedderFor = (settings: Parameters<typeof testSettings>[0]) =>
      createDocumentEmbedder(
        testSettings({
          documentEmbeddingProvider: "openai",
          openaiApiKey: undefined,
          ...settings,
        }),
      );
    const withoutOpenAIEnvironment = async (run: () => void | Promise<void>) => {
      const previous = {
        key: process.env.OPENAI_API_KEY,
        base: process.env.OPENAI_BASE_URL,
      };
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
      try {
        await run();
      } finally {
        if (previous.key !== undefined) process.env.OPENAI_API_KEY = previous.key;
        if (previous.base !== undefined) process.env.OPENAI_BASE_URL = previous.base;
      }
    };

    test("no credential: nothing is sent and the embedder reports itself unavailable", async () => {
      await withoutOpenAIEnvironment(async () => {
        const embedder = embedderFor({});
        expect(embedder.available).toBe(false);
        // Refused before a client exists, so no request reaches any endpoint.
        await expect(embedder.embedMany(["document text"])).rejects.toThrow("require an API key");
        // An embedding base URL alone is not a credential either.
        const gateway = embedderFor({ documentEmbeddingBaseUrl: "https://gateway.example/v1" });
        expect(gateway.available).toBe(false);
      });
    });

    test("only Azure OpenAI configured for chat: text goes to that Azure resource", async () => {
      await withoutOpenAIEnvironment(() => {
        const byDeployment = embedderFor({
          openaiProvider: "azure",
          azureOpenaiEndpoint: "https://example.openai.azure.com",
          azureOpenaiDeployment: "chat-deployment",
          azureOpenaiApiKey: "azure-key",
        });
        expect(byDeployment.available).toBe(true);
        expect(byDeployment.endpoint).toBe(
          "https://example.openai.azure.com/openai/deployments/chat-deployment",
        );
        const byBaseUrl = embedderFor({
          openaiProvider: "azure",
          azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
          azureOpenaiApiKey: "azure-key",
        });
        expect(byBaseUrl.endpoint).toBe("https://example.openai.azure.com/openai/v1");
        for (const embedder of [byDeployment, byBaseUrl])
          expect(embedder.endpoint).not.toBe(PUBLIC_OPENAI);
      });
    });

    test("a private OpenAI-compatible gateway receives the text", async () => {
      await withoutOpenAIEnvironment(() => {
        // Set for embeddings alone.
        expect(
          embedderFor({
            documentEmbeddingBaseUrl: "https://gateway.example/v1",
            documentEmbeddingApiKey: "gateway-key",
          }).endpoint,
        ).toBe("https://gateway.example/v1");
        // Set as the deployment's OpenAI-compatible provider.
        expect(
          embedderFor({ openaiApiKey: "gateway-key", openaiBaseUrl: "https://gateway.example/v1" })
            .endpoint,
        ).toBe("https://gateway.example/v1");
        // An embedding base URL wins over the Azure chat resource.
        expect(
          embedderFor({
            openaiProvider: "azure",
            azureOpenaiEndpoint: "https://example.openai.azure.com",
            azureOpenaiDeployment: "chat-deployment",
            azureOpenaiApiKey: "azure-key",
            documentEmbeddingBaseUrl: "https://gateway.example/v1",
          }).endpoint,
        ).toBe("https://gateway.example/v1");
      });
    });

    test("OpenAI's public API is used only with a key and no base URL", async () => {
      await withoutOpenAIEnvironment(() => {
        expect(embedderFor({ openaiApiKey: "openai-key" }).endpoint).toBe(PUBLIC_OPENAI);
        // Documented in docs/deployment.md: an embedding key without an embedding
        // base URL means OpenAI, also beside an Azure chat resource that is
        // configured by endpoint and deployment.
        expect(
          embedderFor({
            openaiProvider: "azure",
            azureOpenaiEndpoint: "https://example.openai.azure.com",
            azureOpenaiDeployment: "chat-deployment",
            azureOpenaiApiKey: "azure-key",
            documentEmbeddingApiKey: "embedding-key",
          }).endpoint,
        ).toBe(PUBLIC_OPENAI);
      });
    });
  });

  describe("signing in as the deployment identity", () => {
    const identity = {
      azureTenantId: "00000000-0000-4000-8000-000000000001",
      azureClientId: "00000000-0000-4000-8000-000000000002",
      azureClientSecret: "client-secret",
    };
    const embeddingBase = "https://embeddings.example.openai.azure.com/openai/v1";

    test("uses a token source for the embedding resource", () => {
      const config = documentOpenAIEmbeddingConfig(
        testSettings({
          ...identity,
          documentEmbeddingProvider: "openai",
          documentEmbeddingAuth: "deployment_identity",
          documentEmbeddingBaseUrl: embeddingBase,
          documentEmbeddingApiKey: "ignored-key",
        }),
      );
      expect(typeof config.apiKey).toBe("function");
      expect(config.baseURL).toBe(embeddingBase);
    });

    test("without the identity or base URL it is unavailable and tries no other key", () => {
      const previous = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = "environment-key";
      try {
        for (const settings of [
          { documentEmbeddingBaseUrl: embeddingBase },
          { ...identity, documentEmbeddingBaseUrl: undefined },
        ]) {
          const config = documentOpenAIEmbeddingConfig(
            testSettings({
              ...settings,
              documentEmbeddingProvider: "openai",
              documentEmbeddingAuth: "deployment_identity",
              documentEmbeddingApiKey: "ignored-key",
            }),
          );
          expect(config.apiKey).toBeNull();
          expect(new OpenAIEmbeddingProvider(config).available).toBe(false);
        }
      } finally {
        if (previous === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = previous;
      }
    });

    test("retry: false sends one HTTP attempt; the default keeps the client's retries", async () => {
      for (const status of [429, 500]) {
        let attempts = 0;
        const server = Bun.serve({
          port: 0,
          fetch() {
            attempts += 1;
            return Response.json(
              { error: { message: "try again" } },
              { status, headers: { "retry-after-ms": "1" } },
            );
          },
        });
        try {
          const embedder = new OpenAIEmbeddingProvider({
            apiKey: "test-key",
            baseURL: `http://127.0.0.1:${server.port}/openai/v1`,
            model: "embedding-deployment",
            dimensions: 3,
          });
          await expect(embedder.embedMany(["hello"], { retry: false })).rejects.toMatchObject({
            status,
          });
          expect(attempts).toBe(1);
          attempts = 0;
          await expect(embedder.embedMany(["hello"])).rejects.toMatchObject({ status });
          expect(attempts).toBe(3);
          attempts = 0;
          await expect(embedder.embedQuery("hello")).rejects.toMatchObject({ status });
          expect(attempts).toBe(3);
        } finally {
          server.stop(true);
        }
      }
    });

    test("signal aborts the request in flight and starts none once it has aborted", async () => {
      let received = 0;
      const server = Bun.serve({
        port: 0,
        async fetch() {
          received += 1;
          // Slower than the test waits: only an abort ends this request.
          await Bun.sleep(5_000);
          return Response.json({ data: [{ embedding: [1, 0, 0] }] });
        },
      });
      try {
        const embedder = new OpenAIEmbeddingProvider({
          apiKey: "test-key",
          baseURL: `http://127.0.0.1:${server.port}/openai/v1`,
          model: "embedding-deployment",
          dimensions: 3,
        });
        const stop = new AbortController();
        const startedAt = Date.now();
        setTimeout(() => stop.abort(), 100);
        await expect(
          embedder.embedMany(["hello"], { retry: false, signal: stop.signal }),
        ).rejects.toThrow();
        expect(Date.now() - startedAt).toBeLessThan(3_000);
        expect(received).toBe(1);
        // A call made with a signal that has already aborted reaches no server.
        await expect(
          embedder.embedMany(["hello"], { retry: false, signal: stop.signal }),
        ).rejects.toThrow();
        expect(received).toBe(1);
      } finally {
        server.stop(true);
      }
    });

    test("sends the token and drops one the provider rejects", async () => {
      const seen: (string | null)[] = [];
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          seen.push(request.headers.get("authorization"));
          return Response.json({ error: { message: "bad token" } }, { status: 401 });
        },
      });
      try {
        const discarded: string[] = [];
        const token = Object.assign(async () => "entra-token", {
          discard: (value: string) => void discarded.push(value),
        });
        const embedder = new OpenAIEmbeddingProvider({
          apiKey: token,
          baseURL: `http://127.0.0.1:${server.port}/openai/v1`,
          model: "embedding-deployment",
          dimensions: 3,
        });
        expect(embedder.available).toBe(true);
        await expect(embedder.embedMany(["hello"])).rejects.toThrow();
        expect(seen).toEqual(["Bearer entra-token"]);
        expect(discarded).toEqual(["entra-token"]);
      } finally {
        server.stop(true);
      }
    });

    test("curation at another address does not receive the token", async () => {
      const services = createDocumentServices(
        testSettings({
          ...identity,
          documentEmbeddingProvider: "openai",
          documentEmbeddingAuth: "deployment_identity",
          documentEmbeddingBaseUrl: embeddingBase,
          documentCurationProvider: "openai",
          documentCurationBaseUrl: "https://curation.example.com/v1",
        }),
      );
      await expect(
        services.curator!.curate({ text: "x", filename: "x.txt", title: "x", bases: [] }),
      ).rejects.toThrow("requires an API key");
    });
  });
});

describe("document curation", () => {
  const bases = [
    { id: "11111111-1111-4111-8111-111111111111", name: "Engineering", description: "Eng docs" },
    { id: "22222222-2222-4222-8222-222222222222", name: "Sales", description: null },
  ];

  test("heuristic curation names from the first meaningful line and summarizes", () => {
    const outcome = heuristicCuration(
      {
        text: "# Q3 Incident Review\n\nOn July 3rd the API returned 500s for 12 minutes because...",
        filename: "notes.txt",
        title: "notes.txt",
        bases,
      },
      "text/plain",
    );
    expect(outcome.title).toBe("Q3 Incident Review");
    expect(outcome.summary).toContain("Q3 Incident Review");
    expect(outcome.targetBaseId).toBeNull();
    expect(outcome.confidence).toBe(0);
  });

  test("heuristic curation falls back to the current title for unusable text", () => {
    const outcome = heuristicCuration(
      { text: "-\n*\n>", filename: "x.bin", title: "x.bin", bases: [] },
      "application/octet-stream",
    );
    expect(outcome.title).toBe("x.bin");
  });

  test("heuristic curation guesses source kind from filename/content type", async () => {
    const provider = new HeuristicCurationProvider();
    const transcript = await provider.curate({
      text: "00:01 Alice: welcome everyone",
      filename: "standup-transcript.vtt",
      title: "standup-transcript.vtt",
      bases: [],
    });
    expect(transcript.sourceKind).toBe("meeting_transcript");
    expect(provider.model).toBe("heuristic");
  });

  test("parseCurationOutcome clamps confidence and drops unknown base ids", () => {
    const outcome = parseCurationOutcome(
      JSON.stringify({
        title: "API Incident Postmortem",
        summary: "A postmortem of the July outage.",
        sourceKind: "document",
        topics: ["incident", "API ", "incident"],
        targetBaseId: "99999999-9999-4999-8999-999999999999",
        confidence: 3.5,
        reason: "looks like an eng doc",
      }),
      bases,
    );
    // Unknown base → no target and confidence zeroed, so no auto-file can happen.
    expect(outcome.targetBaseId).toBeNull();
    expect(outcome.confidence).toBe(0);
    expect(outcome.topics).toEqual(["incident", "api"]);
  });

  test("parseCurationOutcome accepts a known base and normalizes fields", () => {
    const outcome = parseCurationOutcome(
      JSON.stringify({
        title: "  Pricing Proposal  ",
        summary: "Draft pricing for enterprise tier.",
        sourceKind: "not-a-kind",
        topics: "nope",
        targetBaseId: bases[1]?.id,
        confidence: 0.9,
        reason: null,
      }),
      bases,
    );
    expect(outcome.title).toBe("Pricing Proposal");
    expect(outcome.targetBaseId).toBe(bases[1]?.id ?? "");
    expect(outcome.confidence).toBe(0.9);
    expect(outcome.sourceKind).toBe("other");
    expect(outcome.topics).toEqual([]);
  });

  test("parseCurationOutcome rejects non-object payloads", () => {
    expect(() => parseCurationOutcome("[]", bases)).toThrow();
    expect(() => parseCurationOutcome("null", bases)).toThrow("non-object");
  });
});
