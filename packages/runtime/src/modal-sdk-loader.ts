import type { Settings } from "@opengeni/config";

type ModalSdk = typeof import("./modal-sdk");

/** The Modal SDK, evaluated on first use. The literal synchronous require stays
 * visible to the release bundler. It must name the ESM wrapper: requiring
 * "modal" itself selects the package's CommonJS build, a second copy whose
 * error classes would not match the ones the Agents adapter throws. */
export function modalSdk(): ModalSdk {
  return require("./modal-sdk.js");
}

/** Load the SDK at boot where Modal is configured, so the first sandbox of the
 * process does not wait for it. */
export function prepareModalSdk(
  settings: Pick<Settings, "sandboxBackend" | "modalTokenId" | "modalTokenSecret">,
): void {
  if (settings.sandboxBackend === "modal" || settings.modalTokenId || settings.modalTokenSecret) {
    modalSdk();
  }
}

type ModalErrorName = Extract<keyof ModalSdk, `${string}Error`>;

/** Whether the Modal SDK itself threw this error, as one of these classes. The
 * name only avoids loading the SDK for an unrelated error; the class decides. */
export function isModalSdkError(error: unknown, ...names: ModalErrorName[]): boolean {
  if (!(error instanceof Error)) return false;
  return names.some((name) => error.name === name && error instanceof modalSdk()[name]);
}
