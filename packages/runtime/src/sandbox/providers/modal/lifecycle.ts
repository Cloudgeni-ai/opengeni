import type { Settings } from "@opengeni/config";
import {
  type ModalCheckpointProviderBinding,
  canonicalModalCheckpointProviderBinding,
} from "@opengeni/contracts";
import { modalCheckpointProviderBindingForClient } from "./checkpoint-binding";
import { isModalNotFoundError } from "./exec-errors";
import { type ModalClientLike, createModalClient } from "./module";
import { confirmModalTermination } from "./session-policy";

/** Positive discovery only. A missing/expired provider listing never proves
 * that a dispatched create did not happen, and never authorizes a retry. */
export async function findModalProviderCreateReceipt(
  settings: Settings,
  attempt: {
    operationId: string;
    providerBindingKey: string;
    appId: string;
    providerName: string;
    imageId: string | null;
  },
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<string | null> {
  if (
    !attempt.imageId ||
    !attempt.appId ||
    attempt.providerName !== `opengeni-create-${attempt.operationId}`
  )
    throw new Error("Modal create recovery requires exact persisted provider identity");
  const modal = await createClient(settings);
  try {
    const binding = canonicalModalCheckpointProviderBinding(
      await modalCheckpointProviderBindingForClient(settings, modal),
    );
    if (binding?.key !== attempt.providerBindingKey)
      throw new Error("Modal create recovery refused a different authenticated namespace");
    let beforeTimestamp: number | undefined;
    const found = new Set<string>();
    // An operation normally has one result. Bound malformed/ambiguous provider
    // inventory without treating partial pagination as a unique receipt.
    for (let page = 0; page < 16; page++) {
      const response = await modal.cpClient.sandboxList({
        appId: attempt.appId,
        environmentName: modal.environmentName(settings.modalEnvironment),
        includeFinished: true,
        tags: [{ tagName: "opengeni_provider_create_operation_id", tagValue: attempt.operationId }],
        ...(beforeTimestamp === undefined ? {} : { beforeTimestamp }),
      });
      if (!response.sandboxes.length) return found.size === 1 ? [...found][0]! : null;
      for (const info of response.sandboxes) {
        if (
          !info.id.startsWith("sb-") ||
          info.appId !== attempt.appId ||
          info.name !== attempt.providerName ||
          info.imageId !== attempt.imageId ||
          info.tags.filter((tag) => tag.tagName === "opengeni_provider_create_operation_id")
            .length !== 1 ||
          !info.tags.some(
            (tag) =>
              tag.tagName === "opengeni_provider_create_operation_id" &&
              tag.tagValue === attempt.operationId,
          )
        )
          throw new Error("Modal create discovery returned inconsistent operation identity");
        found.add(info.id);
        if (found.size > 1) throw new Error("Modal create discovery is ambiguous; preserve fence");
      }
      const oldest = Math.min(...response.sandboxes.map((info) => info.createdAt));
      if (
        !Number.isFinite(oldest) ||
        oldest <= 0 ||
        (beforeTimestamp !== undefined && oldest >= beforeTimestamp)
      )
        throw new Error("Modal create discovery pagination did not advance");
      beforeTimestamp = oldest;
    }
    throw new Error("Modal create discovery exceeded its bounded inventory");
  } finally {
    modal.close();
  }
}

/**
 * Observe one exact historical Modal sandbox without consulting the current
 * lease or its (possibly successor-owned) resume envelope. This is deliberately
 * lifecycle-only: a running sandbox does not prove whether an individual
 * retained process is still running, while a terminal/missing sandbox proves
 * that none of its processes can still execute.
 */
export async function inspectModalSandboxLifecycle(
  settings: Settings,
  sandboxId: string,
  expectedBindingKey?: string | null,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<
  | {
      status: "running";
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
  | {
      status: "terminated";
      exitCode: number;
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
  | {
      status: "not_found";
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
> {
  if (!sandboxId) throw new Error("Modal lifecycle inspection requires a sandbox id");
  const modal = await createClient(settings);
  try {
    const binding = canonicalModalCheckpointProviderBinding(
      await modalCheckpointProviderBindingForClient(settings, modal),
    )!;
    if (expectedBindingKey && binding.key !== expectedBindingKey) {
      throw new Error(
        "Modal lifecycle inspection refused because the configured credential workspace changed",
      );
    }
    try {
      const sandbox = await modal.sandboxes.fromId(sandboxId);
      const exitCode = await sandbox.poll();
      return exitCode === null
        ? {
            status: "running",
            providerBindingKey: binding.key,
            providerBinding: binding.binding,
          }
        : {
            status: "terminated",
            exitCode,
            providerBindingKey: binding.key,
            providerBinding: binding.binding,
          };
    } catch (error) {
      if (isModalNotFoundError(error)) {
        return {
          status: "not_found",
          providerBindingKey: binding.key,
          providerBinding: binding.binding,
        };
      }
      throw error;
    }
  } finally {
    modal.close();
  }
}

export async function terminateModalSandboxById(
  settings: Settings,
  sandboxId: string,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
  expectedProviderBindingKey?: string,
): Promise<boolean> {
  if (!sandboxId) {
    return true;
  }
  const modal = await createClient(settings);
  try {
    if (expectedProviderBindingKey) {
      const binding = canonicalModalCheckpointProviderBinding(
        await modalCheckpointProviderBindingForClient(settings, modal),
      );
      if (binding?.key !== expectedProviderBindingKey)
        throw new Error("Modal create cleanup refused a different authenticated namespace");
    }
    const sandbox = await modal.sandboxes.fromId(sandboxId);
    await confirmModalTermination(sandbox.terminate.bind(sandbox));
    return true;
  } finally {
    modal.close();
  }
}
