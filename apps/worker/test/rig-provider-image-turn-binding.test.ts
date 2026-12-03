import { expect, mock, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { RigProviderImage, RigVersion } from "@opengeni/contracts";
import {
  resolveRigProviderImageForRun,
  rigProviderImageBuildRequestId,
  rigProviderImageContentHash,
  rigProviderImageProviderBindingKeyHash,
  rigProviderImageSetupHash,
  rigProviderImageSourceImage,
} from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";

// The Modal identity lookup costs a fresh client and an API round trip. In
// production it ran before every Rig turn's session settings could load.
const LOOKUP_MS = 150;
let clientsCreated = 0;
let lookups = 0;

class FakeModalClient {
  readonly profile = { serverUrl: "https://api.modal.com" };
  readonly cpClient = {
    workspaceNameLookup: async () => {
      lookups += 1;
      await Bun.sleep(LOOKUP_MS);
      return { workspaceName: "workspace-a", username: "fallback-user" };
    },
  };
  constructor() {
    clientsCreated += 1;
  }
  environmentName(environment?: string): string {
    return environment ?? "";
  }
  close(): void {}
}

mock.module("modal", () => ({ ModalClient: FakeModalClient }));

const PROVIDER_BINDING_KEY = JSON.stringify({
  version: 1,
  serverUrl: "https://api.modal.com",
  workspaceName: "workspace-a",
  environment: "main",
});

function settings(): Settings {
  return testSettings({
    sandboxBackend: "modal",
    modalImageRef: "registry.example.com/opengeni-desktop@sha256:platform",
    modalTokenId: "turn-binding-token",
    modalTokenSecret: "turn-binding-secret",
    modalEnvironment: "main",
  });
}

function rigVersionWithReadyImage(logical: Settings): RigVersion {
  const definition: RigVersion = {
    id: "11111111-1111-4111-8111-111111111111",
    rigId: "22222222-2222-4222-8222-222222222222",
    version: 1,
    image: "ubuntu:24.04",
    setupScript: "printf setup-ran > /tmp/rig-setup-proof",
    checks: [{ name: "shell", command: "bash --version" }],
    credentialHooks: [],
    changelog: null,
    providerImages: {},
    createdBy: "user:test",
    active: true,
    createdAt: "2026-08-10T00:00:00.000Z",
  };
  const sourceImage = rigProviderImageSourceImage(logical, "modal");
  const contentHash = rigProviderImageContentHash({ backend: "modal", sourceImage, definition });
  const image: RigProviderImage = {
    backend: "modal",
    provider: "modal",
    status: "ready",
    contentHash,
    setupHash: rigProviderImageSetupHash(definition),
    sourceImage,
    buildRequestId: rigProviderImageBuildRequestId({
      targetId: definition.id,
      backend: "modal",
      contentHash,
    }),
    imageId: "im-reused-rig-image",
    imageDigest: null,
    artifactId: "44444444-4444-4444-8444-444444444444",
    providerBindingKeyHash: rigProviderImageProviderBindingKeyHash(PROVIDER_BINDING_KEY),
    coldBootValidation: { version: 1, checkedAt: "2026-08-10T00:00:00.500Z" },
    provenance: { kind: "rig_verification", targetKind: "version", targetId: definition.id },
    startedAt: "2026-08-10T00:00:00.000Z",
    finishedAt: "2026-08-10T00:00:01.000Z",
    error: null,
  };
  return { ...definition, providerImages: { modal: image } };
}

test("Rig turns resolve the Modal identity once per worker, not once per turn", async () => {
  const logical = settings();
  const version = rigVersionWithReadyImage(logical);
  const turns = 5;
  const durations: number[] = [];

  for (let turn = 0; turn < turns; turn += 1) {
    const started = performance.now();
    const selection = await resolveRigProviderImageForRun(logical, version, "modal");
    durations.push(performance.now() - started);
    expect(selection.reason).toBe("selected");
    expect(selection.imageId).toBe("im-reused-rig-image");
  }

  // Before the cache every turn opened a client and asked Modal again
  // (5 clients, ~5 x LOOKUP_MS of serial startup).
  expect(clientsCreated).toBe(1);
  expect(lookups).toBe(1);
  for (const later of durations.slice(1)) expect(later).toBeLessThan(LOOKUP_MS / 3);
});
