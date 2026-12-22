import { ModalImageSelector } from "@openai/agents-extensions/sandbox/modal";
import type { Settings } from "@opengeni/config";
import { type ModalModuleLoader, defaultModalLoader, modalClientOptions } from "./module";

/** Settled, synchronously-readable resolved images, keyed per config. */
const resolvedRegistryImages = new Map<string, unknown>();

/** In-flight resolutions, for cross-call de-duplication. */
const inFlightRegistryImages = new Map<string, Promise<void>>();

const MODAL_AUTHENTICATED_REGISTRY_LABEL = "LABEL io.opengeni.registry-import=authenticated";

function registryImageCacheKey(settings: Settings): string {
  return [
    settings.modalImageRef ?? "",
    settings.modalImageRegistrySecret ?? "",
    settings.modalEnvironment ?? "",
  ].join("|");
}

export async function ensureModalRegistryImage(
  settings: Settings,
  loadModal: ModalModuleLoader = defaultModalLoader,
): Promise<void> {
  // A provider-native immutable image ID bypasses registry import entirely.
  // ModalImageSelector.fromId resolves it during sandbox creation and the
  // provider session state records that exact ID.
  if (settings.modalImageId) {
    return;
  }
  if (!settings.modalImageRegistrySecret || !settings.modalImageRef) {
    return;
  }
  const key = registryImageCacheKey(settings);
  if (resolvedRegistryImages.has(key)) {
    return;
  }
  let pending = inFlightRegistryImages.get(key);
  if (!pending) {
    pending = (async () => {
      const modal = await loadModal();
      const client = new modal.ModalClient(modalClientOptions(settings));
      // Resolve the Secret via the AUTHENTICATED client (client.secrets.fromName),
      // NOT the static `modal.Secret.fromName`, which resolves against
      // `getDefaultClient()` — i.e. the standard MODAL_TOKEN_ID/MODAL_TOKEN_SECRET env
      // or ~/.modal.toml — and so would throw "Profile is missing token_id" in any host
      // that supplies the token only through Opengeni settings (OPENGENI_MODAL_TOKEN_ID).
      const secret = await client.secrets.fromName(
        settings.modalImageRegistrySecret!,
        settings.modalEnvironment ? { environment: settings.modalEnvironment } : undefined,
      );
      // fromRegistry is synchronous and returns a lazy image definition. Build it
      // here with the same authenticated client that resolved the registry Secret.
      // Passing the lazy definition into ModalSandboxClient crosses a ModalClient
      // boundary and makes every sandbox creation hydrate/import it again; registry
      // auth can then be lost and failed imports become sticky image builds. A built
      // provider-native Image is immutable, reusable, and contains no registry
      // credential boundary for the sandbox client to reconstruct.
      const app = await client.apps.fromName(settings.modalAppName, {
        ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
        createIfMissing: true,
      });
      const registryImage = (forceBuild: boolean) =>
        client.images
          .fromRegistry(settings.modalImageRef!, secret)
          .dockerfileCommands([MODAL_AUTHENTICATED_REGISTRY_LABEL], {
            ...(forceBuild ? { forceBuild: true } : {}),
          });
      let builtImage;
      try {
        builtImage = await registryImage(false).build(app);
      } catch {
        // Modal memoizes registry-import failures by image definition. A
        // corrected/rotated Secret would otherwise receive the same stale
        // failed Image forever. Retry exactly once with the same deterministic
        // definition and Modal's explicit force-build bit; successful imports
        // remain cached normally on later worker starts.
        builtImage = await registryImage(true).build(app);
      }
      resolvedRegistryImages.set(key, builtImage);
    })().finally(() => {
      inFlightRegistryImages.delete(key);
    });
    inFlightRegistryImages.set(key, pending);
  }
  await pending;
}

/** The resolved private-registry image for these settings, or undefined if none. */
function cachedModalRegistryImage(settings: Settings): unknown | undefined {
  if (!settings.modalImageRegistrySecret || !settings.modalImageRef) {
    return undefined;
  }
  return resolvedRegistryImages.get(registryImageCacheKey(settings));
}

/**
 * Choose the image selector for a Modal sandbox client from settings. Returns:
 *  - `fromId(modalImageId)` when a provider-native immutable ID is configured;
 *  - `fromImage(resolved)` when a private-registry secret is configured AND the
 *    image has been resolved (ensureModalRegistryImage ran before create);
 *  - `fromTag(modalImageRef)` for the public path (no secret, or cold cache — the
 *    resume/attach paths never pull an image so the tag branch is harmless there);
 *  - `undefined` when no image ref is set (Modal uses its default image).
 * Exported for unit tests.
 */
export function resolveModalImageSelector(settings: Settings): ModalImageSelector | undefined {
  if (settings.modalImageId) {
    return ModalImageSelector.fromId(settings.modalImageId);
  }
  if (!settings.modalImageRef) {
    return undefined;
  }
  const registryImage = cachedModalRegistryImage(settings);
  return registryImage
    ? ModalImageSelector.fromImage(
        registryImage as Parameters<typeof ModalImageSelector.fromImage>[0],
      )
    : ModalImageSelector.fromTag(settings.modalImageRef);
}

/** Test-only: clear the resolved/in-flight image caches. */
export function __resetModalRegistryImageCacheForTest(): void {
  resolvedRegistryImages.clear();
  inFlightRegistryImages.clear();
}
