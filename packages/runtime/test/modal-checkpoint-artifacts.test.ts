import { beforeEach, describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  deleteModalCheckpointSnapshot,
  MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE,
  ModalCheckpointBindingFencedError,
  modalSessionMatchesCheckpointProviderBinding,
  resolveModalCheckpointProviderBinding,
  resolveModalCheckpointProviderBindingForLiveSandbox,
  resolveModalCheckpointProviderBindingForSession,
} from "../src/sandbox/providers/modal/checkpoint-binding";
import { inspectModalSandboxLifecycle } from "../src/sandbox/providers/modal/lifecycle";
import {
  MODAL_TURN_BINDING_FAILURE_CACHE_MS,
  __resetModalTurnProviderBindingsForTest,
  resolveModalTurnProviderBinding,
} from "../src/sandbox/providers/modal/turn-binding";

function fakeModalClient(input?: {
  workspaceName?: string;
  profileEnvironment?: string;
  identityError?: unknown;
  deleteError?: unknown;
  sandboxError?: unknown;
  sandboxExitCode?: number | null;
}) {
  const deleted: string[] = [];
  let closed = false;
  const client = {
    cpClient: {
      workspaceNameLookup: async () => {
        if (input?.identityError) throw input.identityError;
        return {
          workspaceName: input?.workspaceName ?? "workspace-a",
          username: "fallback-user",
        };
      },
    },
    profile: { serverUrl: "https://api.modal.test" },
    environmentName: (environment?: string) => environment || input?.profileEnvironment || "",
    images: {
      delete: async (snapshotId: string) => {
        if (input?.deleteError) throw input.deleteError;
        deleted.push(snapshotId);
      },
    },
    sandboxes: {
      fromId: async (_sandboxId: string) => {
        if (input?.sandboxError) throw input.sandboxError;
        return {
          poll: async () => input?.sandboxExitCode ?? null,
        };
      },
    },
    close: () => {
      closed = true;
    },
  };
  return {
    client,
    deleted,
    isClosed: () => closed,
    factory: async () => client as never,
  };
}

describe("Modal checkpoint provider binding", () => {
  test("persists only the non-secret authoritative workspace binding", async () => {
    const fake = fakeModalClient();
    const settings = testSettings({
      modalTokenId: "token-id",
      modalTokenSecret: "token-secret",
      modalEnvironment: "production",
    });

    const resolved = await resolveModalCheckpointProviderBinding(settings, fake.factory);

    expect(resolved).toEqual({
      key: JSON.stringify({
        version: 1,
        serverUrl: "https://api.modal.test",
        workspaceName: "workspace-a",
        environment: "production",
      }),
      binding: {
        version: 1,
        serverUrl: "https://api.modal.test",
        workspaceName: "workspace-a",
        environment: "production",
      },
    });
    expect(resolved.key).not.toContain("token-id");
    expect(resolved.key).not.toContain("token-secret");
    expect(fake.isClosed()).toBe(true);
  });

  test("binds the effective profile environment when no override is configured", async () => {
    const fake = fakeModalClient({ profileEnvironment: "profile-main" });

    await expect(
      resolveModalCheckpointProviderBinding(testSettings(), fake.factory),
    ).resolves.toMatchObject({
      binding: { environment: "profile-main" },
    });
    expect(fake.isClosed()).toBe(true);
  });

  test("checks identity and deletes through one exact client", async () => {
    const fake = fakeModalClient();
    const settings = testSettings({ modalEnvironment: "main" });
    const bindingKey = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-a",
      environment: "main",
    });

    await expect(
      deleteModalCheckpointSnapshot(settings, bindingKey, "im-123", fake.factory),
    ).resolves.toBe("deleted");
    expect(fake.deleted).toEqual(["im-123"]);
    expect(fake.isClosed()).toBe(true);
  });

  test("binds capture to the exact live session client without closing it", async () => {
    const fake = fakeModalClient();
    const settings = testSettings({ modalEnvironment: "main" });
    const resolved = await resolveModalCheckpointProviderBindingForSession(settings, {
      modal: fake.client,
    });

    expect(resolved.key).toBe(
      JSON.stringify({
        version: 1,
        serverUrl: "https://api.modal.test",
        workspaceName: "workspace-a",
        environment: "main",
      }),
    );
    expect(fake.isClosed()).toBe(false);
  });

  test("matches restore ownership against the exact created session client", async () => {
    const fake = fakeModalClient();
    const settings = testSettings({ modalEnvironment: "main" });
    const session = { modal: fake.client };
    const correct = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-a",
      environment: "main",
    });
    const wrong = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-b",
      environment: "main",
    });

    await expect(
      modalSessionMatchesCheckpointProviderBinding(settings, session, correct),
    ).resolves.toBe(true);
    await expect(
      modalSessionMatchesCheckpointProviderBinding(settings, session, wrong),
    ).resolves.toBe(false);
    expect(fake.isClosed()).toBe(false);
  });

  test("adopts legacy ownership only after the same namespace proves the box live", async () => {
    const fake = fakeModalClient();
    const settings = testSettings({ modalEnvironment: "main" });

    await expect(
      resolveModalCheckpointProviderBindingForLiveSandbox(settings, "sb-live", fake.factory),
    ).resolves.toMatchObject({
      binding: { workspaceName: "workspace-a", environment: "main" },
    });
    expect(fake.isClosed()).toBe(true);

    const exited = fakeModalClient({ sandboxExitCode: 137 });
    await expect(
      resolveModalCheckpointProviderBindingForLiveSandbox(settings, "sb-dead", exited.factory),
    ).rejects.toThrow("no longer running");
    expect(exited.isClosed()).toBe(true);
  });

  test("fails closed before deletion when the credential workspace changed", async () => {
    const fake = fakeModalClient({ workspaceName: "workspace-b" });
    const settings = testSettings({ modalEnvironment: "main" });
    const staleBindingKey = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-a",
      environment: "main",
    });

    await expect(
      deleteModalCheckpointSnapshot(settings, staleBindingKey, "im-123", fake.factory),
    ).rejects.toBeInstanceOf(ModalCheckpointBindingFencedError);
    expect(fake.deleted).toEqual([]);
    expect(fake.isClosed()).toBe(true);
  });

  test("the fence refusal is exactly the text the checkpoint settle routine stops retrying", async () => {
    // Migration 1934 matches this message, also from binaries that predate
    // the error class; changing it would bring back endless fenced retries.
    expect(new ModalCheckpointBindingFencedError().message).toBe(
      MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE,
    );
    expect(MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE).toBe(
      "Modal checkpoint deletion refused because the configured credential workspace changed",
    );
    const migration = await Bun.file(
      new URL("../../db/drizzle/1934_checkpoint_delete_fenced.sql", import.meta.url),
    ).text();
    expect(migration).toContain(`'${MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE}'`);
  });

  test("treats provider NotFound as idempotent deletion success", async () => {
    const notFound = Object.assign(new Error("image not found"), { code: 5 });
    const fake = fakeModalClient({ deleteError: notFound });
    const settings = testSettings();
    const bindingKey = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-a",
      environment: "",
    });

    await expect(
      deleteModalCheckpointSnapshot(settings, bindingKey, "im-gone", fake.factory),
    ).resolves.toBe("not_found");
    expect(fake.isClosed()).toBe(true);
  });

  test("does not turn arbitrary message text into deletion proof", async () => {
    const transportFailure = new Error("proxy route not found while deleting image");
    const fake = fakeModalClient({ deleteError: transportFailure });
    const settings = testSettings();
    const bindingKey = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-a",
      environment: "",
    });

    await expect(
      deleteModalCheckpointSnapshot(settings, bindingKey, "im-unknown", fake.factory),
    ).rejects.toThrow("proxy route not found");
    expect(fake.isClosed()).toBe(true);
  });

  test("never mistakes an identity-probe NotFound for snapshot deletion", async () => {
    const fake = fakeModalClient({
      identityError: Object.assign(new Error("workspace not found"), { code: 5 }),
    });
    const settings = testSettings();
    const bindingKey = JSON.stringify({
      version: 1,
      serverUrl: "https://api.modal.test",
      workspaceName: "workspace-a",
      environment: "",
    });

    await expect(
      deleteModalCheckpointSnapshot(settings, bindingKey, "im-still-owned", fake.factory),
    ).rejects.toThrow("workspace not found");
    expect(fake.deleted).toEqual([]);
    expect(fake.isClosed()).toBe(true);
  });

  test("inspects one historical sandbox lifecycle without a lease envelope", async () => {
    const settings = testSettings();
    const providerBinding = {
      providerBindingKey: JSON.stringify({
        version: 1,
        serverUrl: "https://api.modal.test",
        workspaceName: "workspace-a",
        environment: "",
      }),
      providerBinding: {
        version: 1 as const,
        serverUrl: "https://api.modal.test",
        workspaceName: "workspace-a",
        environment: "",
      },
    };
    const running = fakeModalClient({ sandboxExitCode: null });
    await expect(
      inspectModalSandboxLifecycle(settings, "sb-running", null, running.factory),
    ).resolves.toEqual({ status: "running", ...providerBinding });
    expect(running.isClosed()).toBe(true);

    const terminated = fakeModalClient({ sandboxExitCode: 137 });
    await expect(
      inspectModalSandboxLifecycle(settings, "sb-terminated", null, terminated.factory),
    ).resolves.toEqual({ status: "terminated", exitCode: 137, ...providerBinding });
    expect(terminated.isClosed()).toBe(true);

    const missing = fakeModalClient({
      sandboxError: Object.assign(new Error("sandbox not found"), { code: 5 }),
    });
    await expect(
      inspectModalSandboxLifecycle(settings, "sb-missing", null, missing.factory),
    ).resolves.toEqual({ status: "not_found", ...providerBinding });
    expect(missing.isClosed()).toBe(true);
  });
});

describe("Modal turn provider binding", () => {
  beforeEach(() => __resetModalTurnProviderBindingsForTest());

  function countingFactory(fake: ReturnType<typeof fakeModalClient>) {
    let created = 0;
    return {
      created: () => created,
      factory: async () => {
        created += 1;
        return fake.client as never;
      },
    };
  }

  test("resolves once per process and credential, including concurrent turns", async () => {
    const fake = fakeModalClient();
    const counter = countingFactory(fake);
    const settings = testSettings({
      modalTokenId: "token-id",
      modalTokenSecret: "token-secret",
      modalEnvironment: "main",
    });

    const concurrent = await Promise.all([
      resolveModalTurnProviderBinding(settings, counter.factory),
      resolveModalTurnProviderBinding(settings, counter.factory),
    ]);
    const later = await resolveModalTurnProviderBinding(settings, counter.factory);

    expect(counter.created()).toBe(1);
    expect(fake.isClosed()).toBe(true);
    expect(concurrent[0]).toEqual(later);
    expect(concurrent[1]).toEqual(later);
    expect(later.binding).toMatchObject({ workspaceName: "workspace-a", environment: "main" });
  });

  test("asks again for another credential or environment", async () => {
    const fake = fakeModalClient();
    const counter = countingFactory(fake);
    const base = { modalTokenId: "token-id", modalTokenSecret: "token-secret" };

    await resolveModalTurnProviderBinding(
      testSettings({ ...base, modalEnvironment: "main" }),
      counter.factory,
    );
    await resolveModalTurnProviderBinding(
      testSettings({ ...base, modalEnvironment: "staging" }),
      counter.factory,
    );
    await resolveModalTurnProviderBinding(
      testSettings({ ...base, modalTokenSecret: "rotated-secret", modalEnvironment: "main" }),
      counter.factory,
    );

    expect(counter.created()).toBe(3);
  });

  test("remembers a failed lookup briefly, then asks again", async () => {
    const failing = countingFactory(fakeModalClient({ identityError: new Error("unavailable") }));
    const settings = testSettings({ modalTokenId: "token-id", modalTokenSecret: "token-secret" });
    let clock = 1_000_000;
    const now = () => clock;

    await expect(resolveModalTurnProviderBinding(settings, failing.factory, now)).rejects.toThrow(
      "unavailable",
    );
    await expect(resolveModalTurnProviderBinding(settings, failing.factory, now)).rejects.toThrow(
      "unavailable",
    );
    expect(failing.created()).toBe(1);

    clock += MODAL_TURN_BINDING_FAILURE_CACHE_MS;
    const healthy = countingFactory(fakeModalClient());
    await expect(
      resolveModalTurnProviderBinding(settings, healthy.factory, now),
    ).resolves.toMatchObject({ binding: { workspaceName: "workspace-a" } });
    expect(healthy.created()).toBe(1);
  });

  test("a stalled lookup times out and is remembered as a failure", async () => {
    const callOptions: unknown[] = [];
    let created = 0;
    let closed = 0;
    const factory = async () => {
      created += 1;
      return {
        cpClient: {
          workspaceNameLookup: (_request: unknown, options?: unknown) => {
            callOptions.push(options);
            return new Promise<never>(() => {});
          },
        },
        profile: { serverUrl: "https://api.modal.test" },
        environmentName: (environment?: string) => environment || "",
        close: () => {
          closed += 1;
        },
      } as never;
    };
    const settings = testSettings({ modalTokenId: "token-id", modalTokenSecret: "token-secret" });
    const clock = 1_000_000;
    const now = () => clock;

    await expect(
      Promise.all([
        resolveModalTurnProviderBinding(settings, factory, now, 20),
        resolveModalTurnProviderBinding(settings, factory, now, 20),
      ]),
    ).rejects.toThrow("timed out after 20 ms");
    await expect(resolveModalTurnProviderBinding(settings, factory, now, 20)).rejects.toThrow(
      "timed out after 20 ms",
    );

    expect(created).toBe(1);
    // Only `timeoutMs`: Modal 0.9.0 drops the deadline when `retries: 0` is set.
    expect(callOptions).toEqual([{ timeoutMs: 20 }]);
    expect(closed).toBe(0);
  });

  test("shares a frozen result", async () => {
    const settings = testSettings({ modalTokenId: "token-id", modalTokenSecret: "token-secret" });
    const resolved = await resolveModalTurnProviderBinding(
      settings,
      countingFactory(fakeModalClient()).factory,
    );
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.binding)).toBe(true);
  });

  test("leaves the checkpoint binding uncached for destructive callers", async () => {
    const fake = fakeModalClient();
    const counter = countingFactory(fake);
    const settings = testSettings({ modalTokenId: "token-id", modalTokenSecret: "token-secret" });

    await resolveModalTurnProviderBinding(settings, counter.factory);
    await resolveModalCheckpointProviderBinding(settings, counter.factory);
    await resolveModalCheckpointProviderBinding(settings, counter.factory);

    expect(counter.created()).toBe(3);
  });
});
