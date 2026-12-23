import type { Settings } from "@opengeni/config";
import {
  type ModalCheckpointProviderBinding,
  canonicalModalCheckpointProviderBinding,
} from "@opengeni/contracts";
import { isModalNotFoundError } from "./exec-errors";
import { type ModalClientLike, createModalClient } from "./module";

export async function modalCheckpointProviderBindingForClient(
  settings: Settings,
  modal: ModalClientLike,
  callOptions?: { timeoutMs: number },
): Promise<ModalCheckpointProviderBinding> {
  const identity = callOptions
    ? await modal.cpClient.workspaceNameLookup({}, callOptions)
    : await modal.cpClient.workspaceNameLookup({});
  const workspaceName = identity.workspaceName || identity.username;
  if (!workspaceName) {
    throw new Error("Modal credential resolved no workspace identity");
  }
  const resolved = canonicalModalCheckpointProviderBinding({
    version: 1,
    serverUrl: modal.profile.serverUrl,
    workspaceName,
    // Resolve through the authenticated client, not the optional Opengeni
    // override alone. When the override is absent Modal may select a profile
    // environment; persisting "" would fail to fence a later profile change.
    environment: modal.environmentName(settings.modalEnvironment),
  });
  if (!resolved) {
    throw new Error("Modal credential resolved an invalid checkpoint provider identity");
  }
  return resolved.binding;
}

// Keyed by the authenticated client, not the session: every session on the
// shared process-wide client has the same identity, so it is looked up once.
const modalClientCheckpointBindings = new WeakMap<
  object,
  Map<string, Promise<{ key: string; binding: ModalCheckpointProviderBinding }>>
>();

/**
 * Resolve checkpoint ownership through the exact authenticated Modal client
 * embedded in the session that creates the snapshot. The field is private in
 * the pinned Agents extension, so this adapter is intentionally fail-closed:
 * an upstream shape change disables native publication instead of guessing
 * ownership from a newly-resolved ambient profile.
 */
export async function resolveModalCheckpointProviderBindingForSession(
  settings: Settings,
  session: unknown,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  if (!session || typeof session !== "object") {
    throw new Error("Modal checkpoint session identity is unavailable");
  }
  const modal = (session as { modal?: unknown }).modal as ModalClientLike | undefined;
  if (
    !modal ||
    typeof modal.cpClient?.workspaceNameLookup !== "function" ||
    typeof modal.profile?.serverUrl !== "string" ||
    typeof modal.environmentName !== "function"
  ) {
    throw new Error("Pinned Modal session no longer exposes its authenticated checkpoint identity");
  }
  let byEnvironment = modalClientCheckpointBindings.get(modal);
  if (!byEnvironment) modalClientCheckpointBindings.set(modal, (byEnvironment = new Map()));
  const environmentKey = settings.modalEnvironment ?? "";
  const cached = byEnvironment.get(environmentKey);
  if (cached) return await cached;
  const pending = modalCheckpointProviderBindingForClient(settings, modal).then((binding) =>
    canonicalModalCheckpointProviderBinding(binding)!,
  );
  byEnvironment.set(environmentKey, pending);
  try {
    return await pending;
  } catch (error) {
    if (byEnvironment.get(environmentKey) === pending) byEnvironment.delete(environmentKey);
    throw error;
  }
}

/** Compare a restore receipt against the exact authenticated Modal client
 * embedded in the created session. This deliberately does not resolve a second
 * ambient client: the session that will consume the snapshot is the authority. */
export async function modalSessionMatchesCheckpointProviderBinding(
  settings: Settings,
  session: unknown,
  expectedBindingKey: string,
): Promise<boolean> {
  const identity = await resolveModalCheckpointProviderBindingForSession(settings, session);
  return identity.key === expectedBindingKey;
}

/** Resolve the authoritative Modal workspace behind the configured credential.
 * Snapshot ids are workspace-scoped; persisting this non-secret binding lets GC
 * reject a credential rotation that points at a different workspace instead of
 * issuing a destructive call under ambient credentials. */
export async function resolveModalCheckpointProviderBinding(
  settings: Settings,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  return await resolveModalProviderBindingWithClient(settings, createClient);
}

export async function resolveModalProviderBindingWithClient(
  settings: Settings,
  createClient: (settings: Settings) => Promise<ModalClientLike>,
  callOptions?: { timeoutMs: number },
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  const modal = await createClient(settings);
  try {
    const binding = await modalCheckpointProviderBindingForClient(settings, modal, callOptions);
    return canonicalModalCheckpointProviderBinding(binding)!;
  } finally {
    modal.close();
  }
}

/** Prove a legacy lease's live sandbox is visible in the same Modal namespace
 * whose identity will own the adopted checkpoint row. */
export async function resolveModalCheckpointProviderBindingForLiveSandbox(
  settings: Settings,
  sandboxId: string,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  if (!sandboxId) throw new Error("Modal live-sandbox identity requires a sandbox id");
  const modal = await createClient(settings);
  try {
    const binding = await modalCheckpointProviderBindingForClient(settings, modal);
    const sandbox = await modal.sandboxes.fromId(sandboxId);
    const exitCode = await sandbox.poll();
    if (exitCode !== null) {
      throw new Error(`Modal sandbox ${sandboxId} is no longer running`);
    }
    return canonicalModalCheckpointProviderBinding(binding)!;
  } finally {
    modal.close();
  }
}

/**
 * The exact refusal deleteModalCheckpointSnapshot raises when this
 * deployment's credential resolves to a different binding than the one the
 * checkpoint was made under. The checkpoint settle routine (migration 1934)
 * matches this text, also from binaries that predate the error class, to stop
 * retrying a checkpoint this deployment cannot delete; keep them identical.
 */
export const MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE =
  "Modal checkpoint deletion refused because the configured credential workspace changed";

/** The configured credential does not own the checkpoint's Modal binding. */
export class ModalCheckpointBindingFencedError extends Error {
  constructor() {
    super(MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE);
    this.name = "ModalCheckpointBindingFencedError";
  }
}

export async function deleteModalCheckpointSnapshot(
  settings: Settings,
  expectedBindingKey: string,
  snapshotId: string,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<"deleted" | "not_found"> {
  if (!snapshotId) throw new Error("Modal checkpoint deletion requires a snapshot id");
  // Resolve identity and delete through the same authenticated client. A cached
  // or separately-created identity probe could approve workspace A and then
  // issue the destructive call through a rotated ambient profile for workspace B.
  const modal = await createClient(settings);
  try {
    const binding = await modalCheckpointProviderBindingForClient(settings, modal);
    const identity = canonicalModalCheckpointProviderBinding(binding)!;
    if (expectedBindingKey !== identity.key) {
      throw new ModalCheckpointBindingFencedError();
    }
    try {
      await modal.images.delete(snapshotId);
      return "deleted";
    } catch (error) {
      if (isModalNotFoundError(error)) return "not_found";
      throw error;
    }
  } finally {
    modal.close();
  }
}
