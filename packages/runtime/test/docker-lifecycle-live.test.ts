import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { testSettings } from "@opengeni/testing/settings";
import {
  captureVerifiedWorkspaceArchive,
  createSandboxClientForBackend,
  deserializeSandboxSessionStateEnvelope,
  establishSandboxSessionFromEnvelope,
  sandboxProviderContinuityForState,
  serializeEstablishedSandboxEnvelope,
  RoutingSandboxSession,
  SandboxChannelAService,
  terminateManagedSandboxSession,
  NO_CODEMODE_TOKEN_FILE,
  withCodemodeTokenSession,
  withRunCredentialsSession,
} from "../src/sandbox";
import { admitSandboxCreate } from "@opengeni/config";

const TEST_SANDBOX_CREATE_ADMISSION = {
  accountId: "test-account",
  workspaceId: "test-workspace",
  sandboxGroupId: "test-group",
  leaseId: "test-lease",
  leaseEpoch: 1,
  bounded: false,
};

const execFileAsync = promisify(execFile);
const enabled = process.env.OPENGENI_DOCKER_LIFECYCLE_LIVE === "1";
const image = process.env.OPENGENI_DOCKER_LIFECYCLE_IMAGE ?? "opengeni-sandbox:local";

type DockerSession = {
  state: {
    containerId: string;
    workspaceRootPath: string;
    workspaceRootOwned: boolean;
  };
  exec(args: { cmd: string }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
};

const cleanupContainers = new Set<string>();
const cleanupRoots = new Set<string>();
const cleanupImageTags = new Set<string>();

/** Docker Desktop names this machine; Docker Engine on Linux only gives it an address. */
async function hostAddressFromContainers(): Promise<string> {
  if (process.platform !== "linux") return "host.docker.internal";
  const { stdout } = await execFileAsync("docker", [
    "network",
    "inspect",
    "bridge",
    "--format",
    "{{(index .IPAM.Config 0).Gateway}}",
  ]);
  return stdout.trim();
}

afterEach(async () => {
  for (const containerId of cleanupContainers) {
    await execFileAsync("docker", ["rm", "-f", containerId]).catch(() => undefined);
  }
  cleanupContainers.clear();
  for (const tag of cleanupImageTags) {
    await execFileAsync("docker", ["rmi", tag]).catch(() => undefined);
  }
  cleanupImageTags.clear();
  for (const root of cleanupRoots) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
  cleanupRoots.clear();
});

describe("Docker sandbox lifecycle (live daemon)", () => {
  test.skipIf(!enabled)(
    "streams placement-private download authority through routing into the exact workspace",
    async () => {
      const workspaceBaseDir = await mkdtemp(join(tmpdir(), "opengeni-docker-import-"));
      cleanupRoots.add(workspaceBaseDir);
      const settings = testSettings({
        sandboxBackend: "docker",
        dockerImage: image,
        dockerWorkspaceBaseDir: workspaceBaseDir,
      });
      const created = await establishSandboxSessionFromEnvelope(settings, null, {
        sessionId: "docker-import-created",
        recovery: "create-or-restore",
        admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
        backendOverride: "docker",
        environment: {},
      });
      cleanupContainers.add(created.instanceId);
      const createdSession = created.session as DockerSession;
      cleanupRoots.add(createdSession.state.workspaceRootPath);
      const routing = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({
          session: created.session,
          sandboxId: null,
          kind: "docker",
          providerInstanceId: created.instanceId,
          activeEpoch: 0,
        }),
      });
      const bytes = Buffer.from("docker routed import proof\n", "utf8");
      const hostAddress = await hostAddressFromContainers();
      const source = Bun.serve({
        hostname: "0.0.0.0",
        port: 0,
        fetch: () => new Response(bytes),
      });
      try {
        const credentialSession = withRunCredentialsSession(routing, "docker-import-created");
        const service = new SandboxChannelAService({
          session: withCodemodeTokenSession(credentialSession, NO_CODEMODE_TOKEN_FILE),
        });
        expect(
          await service.importWorkspaceFile({
            operationId: randomUUID(),
            destinationPath: "routed-import.txt",
            overwrite: false,
            mayReplaceExisting: false,
            sizeBytes: bytes.byteLength,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            source: {
              url: `http://${hostAddress}:${source.port}/download?authority=private`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          }),
        ).toMatchObject({
          destinationPath: "routed-import.txt",
          replayed: false,
          sizeBytes: bytes.byteLength,
        });
        expect(
          await createdSession.exec({ cmd: "cat /workspace/routed-import.txt" }),
        ).toMatchObject({ exitCode: 0, stdout: bytes.toString("utf8") });
      } finally {
        source.stop(true);
      }
    },
    180_000,
  );

  test.skipIf(!enabled)(
    "a container that was live across a sandbox image upgrade stays attachable, serializable and drainable",
    async () => {
      const workspaceBaseDir = await mkdtemp(join(tmpdir(), "opengeni-docker-upgrade-"));
      cleanupRoots.add(workspaceBaseDir);
      const before = testSettings({
        sandboxBackend: "docker",
        dockerImage: image,
        dockerWorkspaceBaseDir: workspaceBaseDir,
      });
      // The upgrade changes only the configured image reference; the running
      // container keeps the image it was created with.
      const upgradedImage = `opengeni-lifecycle-upgrade:${randomUUID()}`;
      await execFileAsync("docker", ["image", "inspect", image]).catch(
        async () => await execFileAsync("docker", ["pull", image]),
      );
      await execFileAsync("docker", ["tag", image, upgradedImage]);
      cleanupImageTags.add(upgradedImage);
      const after = testSettings({
        sandboxBackend: "docker",
        dockerImage: upgradedImage,
        dockerWorkspaceBaseDir: workspaceBaseDir,
      });

      const created = await establishSandboxSessionFromEnvelope(before, null, {
        sessionId: "docker-upgrade-created",
        recovery: "create-or-restore",
        admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
        backendOverride: "docker",
        environment: {},
      });
      cleanupContainers.add(created.instanceId);
      cleanupRoots.add((created.session as DockerSession).state.workspaceRootPath);
      expect(
        await (created.session as DockerSession).exec({
          cmd: "printf 'survives-upgrade' > /workspace/upgrade.txt",
        }),
      ).toMatchObject({ exitCode: 0 });
      const envelope = await serializeEstablishedSandboxEnvelope(created);
      expect(envelope).not.toBeNull();

      // A worker running the upgraded configuration takes the live box over.
      const exact = await establishSandboxSessionFromEnvelope(after, envelope, {
        sessionId: "docker-upgrade-exact",
        recovery: "resume-only",
        backendOverride: "docker",
        environment: {},
      });
      expect(exact.instanceId).toBe(created.instanceId);
      expect(
        await (exact.session as DockerSession).exec({ cmd: "cat /workspace/upgrade.txt" }),
      ).toMatchObject({ exitCode: 0, stdout: "survives-upgrade" });
      const upgradedEnvelope = await serializeEstablishedSandboxEnvelope(exact);
      expect(upgradedEnvelope).not.toBeNull();

      // The upgraded reaper drains it: capture, then exact teardown.
      const client = createSandboxClientForBackend("docker", after) as {
        attachWorkspaceForDrain(
          state: unknown,
          fence: () => Promise<{ archivePublished: boolean }>,
        ): Promise<{ persistWorkspace(): Promise<Uint8Array>; delete(): Promise<void> }>;
      };
      const state = await deserializeSandboxSessionStateEnvelope(
        client as never,
        (upgradedEnvelope as { sessionState: unknown }).sessionState,
        created.instanceId,
      );
      let published = false;
      const drain = await client.attachWorkspaceForDrain(state, async () => ({
        archivePublished: published,
      }));
      expect((await drain.persistWorkspace()).byteLength).toBeGreaterThan(0);
      published = true;
      await drain.delete();
      await expect(
        execFileAsync("docker", ["inspect", "--type", "container", created.instanceId]),
      ).rejects.toThrow();
      cleanupContainers.delete(created.instanceId);
    },
    180_000,
  );

  test.skipIf(!enabled)(
    "preserves one workspace across exact attach, continuity restart, capture, cold restore, and teardown",
    async () => {
      const workspaceBaseDir = await mkdtemp(join(tmpdir(), "opengeni-docker-lifecycle-"));
      cleanupRoots.add(workspaceBaseDir);
      const settings = testSettings({
        sandboxBackend: "docker",
        dockerImage: image,
        dockerWorkspaceBaseDir: workspaceBaseDir,
      });

      const created = await establishSandboxSessionFromEnvelope(settings, null, {
        sessionId: "docker-lifecycle-created",
        recovery: "create-or-restore",
        admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
        backendOverride: "docker",
        environment: {},
      });
      const createdSession = created.session as DockerSession;
      cleanupContainers.add(created.instanceId);
      cleanupRoots.add(createdSession.state.workspaceRootPath);
      expect(
        await createdSession.exec({
          cmd: "printf 'docker-continuity-proof' > /workspace/continuity.txt",
        }),
      ).toMatchObject({ exitCode: 0 });

      const createdEnvelope = await serializeEstablishedSandboxEnvelope(created);
      expect(createdEnvelope).not.toBeNull();
      const exact = await establishSandboxSessionFromEnvelope(settings, createdEnvelope, {
        sessionId: "docker-lifecycle-exact",
        recovery: "resume-only",
        backendOverride: "docker",
        environment: {},
      });
      expect(exact.instanceId).toBe(created.instanceId);
      expect(
        await (exact.session as DockerSession).exec({ cmd: "cat /workspace/continuity.txt" }),
      ).toMatchObject({ exitCode: 0, stdout: "docker-continuity-proof" });

      const continuity = sandboxProviderContinuityForState(
        "docker",
        created.sessionState,
        created.instanceId,
      );
      expect(continuity).not.toBeNull();
      await execFileAsync("docker", ["rm", "-f", created.instanceId]);
      cleanupContainers.delete(created.instanceId);
      const attributed: string[] = [];
      const restarted = await establishSandboxSessionFromEnvelope(
        settings,
        { ...createdEnvelope!, opengeniRecovery: { continuity } },
        {
          sessionId: "docker-lifecycle-restarted",
          recovery: "create-or-restore",
          admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
          backendOverride: "docker",
          environment: {},
          onSandboxCreated: async (established) => {
            attributed.push(established.instanceId);
          },
        },
      );
      cleanupContainers.add(restarted.instanceId);
      expect(restarted.instanceId).not.toBe(created.instanceId);
      expect(restarted.lostInstanceId).toBe(created.instanceId);
      expect(attributed).toEqual([restarted.instanceId]);
      expect(
        await (restarted.session as DockerSession).exec({
          cmd: "cat /workspace/continuity.txt",
        }),
      ).toMatchObject({ exitCode: 0, stdout: "docker-continuity-proof" });

      const archive = await captureVerifiedWorkspaceArchive(restarted.session);
      expect(archive.kind).toBe("tar");
      await terminateManagedSandboxSession(
        restarted.client,
        restarted.sessionState,
        restarted.session,
      );
      cleanupContainers.delete(restarted.instanceId);

      const restored = await establishSandboxSessionFromEnvelope(
        settings,
        {
          backendId: "docker",
          sessionState: {
            workspaceArchive: archive.base64,
            workspaceArchiveMeta: archive.descriptor,
          },
        },
        {
          sessionId: "docker-lifecycle-restored",
          recovery: "create-or-restore",
          admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
          backendOverride: "docker",
          environment: {},
        },
      );
      cleanupContainers.add(restored.instanceId);
      expect(restored.origin).toBe("restored");
      expect(
        await (restored.session as DockerSession).exec({ cmd: "cat /workspace/continuity.txt" }),
      ).toMatchObject({ exitCode: 0, stdout: "docker-continuity-proof" });
      await terminateManagedSandboxSession(
        restored.client,
        restored.sessionState,
        restored.session,
      );
      cleanupContainers.delete(restored.instanceId);
    },
    180_000,
  );
});
