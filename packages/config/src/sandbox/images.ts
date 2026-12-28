import { splitCsv } from "../settings/env-values";
import type { Settings } from "../settings/schema";

/** Public, digest-pinned desktop image used by Modal unless the operator overrides it. */
export const DEFAULT_MODAL_IMAGE_REF =
  "opengenipublicneuacr.azurecr.io/opengeni-desktop@sha256:fca875a68cdce099fabaf2ffd97b99fac77578efd6ad0b422425aa2a174e973f";

const MODAL_DESKTOP_IMAGE_DIGEST_REF = /@sha256:[0-9a-f]{64}$/i;

export function isDigestPinnedModalDesktopImage(settings: Settings): boolean {
  if (settings.modalImageId) return true;
  return (
    typeof settings.modalImageRef === "string" &&
    MODAL_DESKTOP_IMAGE_DIGEST_REF.test(settings.modalImageRef)
  );
}

/** Image references a workspace may select as its default sandbox image. */
export function sandboxImageAllowlist(settings: Pick<Settings, "sandboxImageAllowlist">): string[] {
  return [...new Set(splitCsv(settings.sandboxImageAllowlist ?? ""))];
}
