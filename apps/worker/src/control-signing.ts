import { resolveControlSigning, type Settings } from "@opengeni/config";
import { createControlRequestSigner, type EventBusOptions } from "@opengeni/events";

/**
 * Event bus options that sign the Connected Machine control requests this
 * worker sends, when the deployment has a control signing key. An unreadable
 * key throws, so a misconfigured worker fails at start.
 */
export function controlSignedEventBusOptions<T extends EventBusOptions>(
  settings: Pick<Settings, "selfhostedControlSigningKey" | "selfhostedControlSignaturesEnforced">,
  options: T,
): T {
  const signing = resolveControlSigning(settings);
  if (!signing) return options;
  return { ...options, controlRequestSigner: createControlRequestSigner(signing.privateKeyPem) };
}
