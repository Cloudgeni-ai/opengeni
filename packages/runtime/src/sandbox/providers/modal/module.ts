import type { Settings } from "@opengeni/config";
import { modalSdk } from "../../../modal-sdk-loader";

type ModalModule = typeof import("modal");

export type ModalClientLike = InstanceType<ModalModule["ModalClient"]>;

// --- Modal provider-native / private-registry image resolution --------------------
//
// OPENGENI_MODAL_IMAGE_ID is the preferred immutable provider-native path. The
// Agents extension resolves it with ModalImageSelector.fromId and serializes the
// actual imageId into the session state, while modalImageRef remains the logical
// digest persisted on the Opengeni lease.
//
// The Agents-extension Modal backend resolves `modalImageRef` via
// `Image.fromRegistry(tag)` with NO secret, so it can only pull PUBLIC images. To run
// a PRIVATE image we resolve the named Modal Secret and pre-build the authenticated
// `fromRegistry(tag, secret)` image ONCE per process, then hand the provider `build`
// a `ModalImageSelector.fromImage(...)`. `build` is synchronous and modal is imported
// lazily (never loaded for non-modal backends), so resolution can't happen inside
// `build`; the worker awaits `ensureModalRegistryImage` at boot for global refs and

// images are lazy, workspace-scoped definitions, so an image built by this module's
// client is usable by the ModalSandboxClient's own client.

/** Loader seam so unit tests can inject a fake modal module. */
export type ModalModuleLoader = () => Promise<Pick<ModalModule, "ModalClient">>;

export const defaultModalLoader: ModalModuleLoader = async () => modalSdk();

export function modalClientOptions(
  settings: Settings,
): ConstructorParameters<ModalModule["ModalClient"]>[0] {
  return {
    ...(settings.modalTokenId ? { tokenId: settings.modalTokenId } : {}),
    ...(settings.modalTokenSecret ? { tokenSecret: settings.modalTokenSecret } : {}),
    ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
  };
}

export async function createModalClient(settings: Settings): Promise<ModalClientLike> {
  return new (modalSdk().ModalClient)(modalClientOptions(settings));
}
