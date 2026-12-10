import { describe, expect, test } from "bun:test";
import {
  CompatibleModelApiKey,
  CompatibleModelBaseUrl,
  CompatibleModelName,
  directModelConnectionSpec,
  googleServiceAccountKeyOf,
  isVertexAiHost,
  vertexAiBaseUrl,
  vertexAiEndpointOf,
  vertexAiModelId,
} from "../src/index";

const PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n";
const keyFile = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify(
    {
      type: "service_account",
      project_id: "example-project",
      private_key_id: "0123456789abcdef",
      private_key: PRIVATE_KEY,
      client_email: "opengeni@example-project.iam.gserviceaccount.com",
      client_id: "100000000000000000001",
      token_uri: "https://oauth2.googleapis.com/token",
      universe_domain: "googleapis.com",
      ...overrides,
    },
    null,
    2,
  );

describe("Vertex AI OpenAI-compatible base URLs", () => {
  test("the base URL is built for the global endpoint, a region and a multi-region", () => {
    expect(vertexAiBaseUrl({ project: "example-project", location: "global" })).toBe(
      "https://aiplatform.googleapis.com/v1/projects/example-project/locations/global/endpoints/openapi",
    );
    expect(vertexAiBaseUrl({ project: " example-project ", location: " Europe-West4 " })).toBe(
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/example-project/locations/europe-west4/endpoints/openapi",
    );
    expect(vertexAiBaseUrl({ project: "example-project", location: "eu" })).toBe(
      "https://aiplatform.eu.rep.googleapis.com/v1/projects/example-project/locations/eu/endpoints/openapi",
    );
    // No location means the global endpoint.
    expect(vertexAiBaseUrl({ project: "example-project", location: "" })).toBe(
      "https://aiplatform.googleapis.com/v1/projects/example-project/locations/global/endpoints/openapi",
    );
  });

  test("a built URL is read back, and passes the compatible endpoint's own URL rule", () => {
    for (const location of ["global", "us-central1", "europe-west4", "us", "eu"]) {
      const baseUrl = vertexAiBaseUrl({ project: "example-project", location });
      expect(vertexAiEndpointOf(baseUrl)).toEqual({
        project: "example-project",
        location,
        endpoint: "openapi",
      });
      expect(CompatibleModelBaseUrl.parse(baseUrl)).toBe(baseUrl);
      // A pasted operation path is trimmed like for any other endpoint.
      expect(CompatibleModelBaseUrl.parse(`${baseUrl}/chat/completions`)).toBe(baseUrl);
    }
  });

  test("v1beta1, a project number and a model the project deployed are Vertex AI too", () => {
    expect(
      vertexAiEndpointOf(
        "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/123456789012/locations/us-central1/endpoints/8811223344/",
      ),
    ).toEqual({ project: "123456789012", location: "us-central1", endpoint: "8811223344" });
  });

  test("only Google's own host for the location in the path counts", () => {
    const path = "/v1/projects/example-project/locations/europe-west4/endpoints/openapi";
    for (const baseUrl of [
      // Another server that copies the path gets no Google token.
      `https://vertex.example.com${path}`,
      `https://aiplatform.googleapis.com.example.com${path}`,
      `https://europe-west4-aiplatform.googleapis.com.evil.test${path}`,
      // The host must serve the location in the path.
      `https://aiplatform.googleapis.com${path}`,
      `https://us-central1-aiplatform.googleapis.com${path}`,
      // Plain http, a port and credentials are never Vertex AI.
      `http://europe-west4-aiplatform.googleapis.com${path}`,
      `https://europe-west4-aiplatform.googleapis.com:8443${path}`,
      `https://user:pass@europe-west4-aiplatform.googleapis.com${path}`,
      // Not the OpenAI-compatible surface.
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/example-project/locations/europe-west4/publishers/google/models/gemini-3.8-flash",
      "https://europe-west4-aiplatform.googleapis.com/v1",
      "https://generativelanguage.googleapis.com/v1beta/openai",
      "not a url",
      "",
    ]) {
      expect(vertexAiEndpointOf(baseUrl)).toBeNull();
    }
    expect(vertexAiEndpointOf(null)).toBeNull();
  });

  test("any Vertex AI host is recognized, so a mistyped path is caught", () => {
    for (const baseUrl of [
      "https://aiplatform.googleapis.com/v1",
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi",
      "https://aiplatform.eu.rep.googleapis.com/v1/projects/p",
    ]) {
      expect(isVertexAiHost(baseUrl)).toBe(true);
    }
    for (const baseUrl of [
      "https://generativelanguage.googleapis.com/v1beta/openai",
      "https://aiplatform.googleapis.com.example.com/v1",
      "https://notaiplatform.googleapis.com/v1",
      "https://api.example.com/v1",
      "nope",
      null,
    ]) {
      expect(isVertexAiHost(baseUrl)).toBe(false);
    }
  });

  test("Google's models get their publisher prefix; other publishers keep theirs", () => {
    expect(vertexAiModelId(" gemini-3.8-flash ")).toBe("google/gemini-3.8-flash");
    expect(vertexAiModelId("google/gemini-3.8-flash")).toBe("google/gemini-3.8-flash");
    expect(vertexAiModelId("meta/llama-4-maas")).toBe("meta/llama-4-maas");
    expect(vertexAiModelId("")).toBe("");
    expect(CompatibleModelName.safeParse("google/gemini-3.8-flash").success).toBe(true);
  });
});

describe("Google service account key files", () => {
  test("a key file is read, whitespace around it ignored", () => {
    expect(googleServiceAccountKeyOf(`\n${keyFile()}\n`)).toEqual({
      clientEmail: "opengeni@example-project.iam.gserviceaccount.com",
      privateKey: PRIVATE_KEY,
      privateKeyId: "0123456789abcdef",
      projectId: "example-project",
    });
    expect(googleServiceAccountKeyOf(keyFile({ private_key_id: undefined }))).toMatchObject({
      privateKeyId: null,
    });
    // A real key file fits the field a compatible endpoint's key is sent in.
    const realistic = keyFile({ private_key: `${PRIVATE_KEY}${"A".repeat(1_700)}` });
    expect(CompatibleModelApiKey.safeParse(realistic).success).toBe(true);
  });

  test("anything else is not a service account key", () => {
    for (const value of [
      "sk-an-ordinary-api-key",
      "AIzaSyAnApiKeyThatIsNotJson",
      "ya29.an-access-token",
      "{not json",
      "[]",
      "null",
      keyFile({ type: "authorized_user" }),
      keyFile({ type: "external_account" }),
      keyFile({ client_email: "" }),
      keyFile({ client_email: "not an email" }),
      keyFile({ private_key: "" }),
      keyFile({ private_key: 42 }),
      `${"x".repeat(20_000)}`,
      "",
      null,
      undefined,
    ]) {
      expect(googleServiceAccountKeyOf(value)).toBeNull();
    }
  });
});

test("a Vertex AI endpoint is an ordinary compatible connection, named by its Google host", () => {
  const baseUrl = vertexAiBaseUrl({ project: "example-project", location: "europe-west4" });
  const spec = directModelConnectionSpec({
    id: "00000000-0000-4000-8000-00000000be01",
    version: 3,
    subjectId: null,
    kind: "api_key",
    status: "active",
    providerDomain: "europe-west4-aiplatform.googleapis.com",
    metadata: {
      credentialRole: "direct_openai_compatible",
      directModelProvider: {
        provider: "openai_compatible",
        baseUrl,
        model: "google/gemini-3.8-flash",
        api: "chat",
        label: "Vertex AI",
      },
    },
  });
  expect(spec).toMatchObject({
    provider: "openai_compatible",
    baseUrl,
    providerId: "workspace-compatible-00000000-0000-4000-8000-00000000be01",
    modelId: "workspace-compatible-00000000-0000-4000-8000-00000000be01/3/google/gemini-3.8-flash",
  });
});
