import { InteractionControllerError } from "@opengeni/interaction";
import { unavailable as workingRuntimeUnavailable } from "../working-runtime-journal";
import { SHA256_PATTERN } from "./limits";
import {
  eligibleWorkingRuntime,
  networkRouteMaterialDigest,
  restoreAuthorityDigest,
  validateRestoreInput,
} from "./restore-authority";
import { validateBrowserNetworkRoute, validateBrowserTransport } from "./transport-options";
import type {
  BrowserRuntimeOptions,
  BrowserSupervisorSessionOptions,
  BrowserSupervisorTransport,
  ValidatedBrowserSupervisorSessionOptions,
} from "./types";
import { isUuid } from "@opengeni/contracts/values";

/** Virtual WebAuthn needs the CDP WebAuthn domain and browser-level target
 * auto-attach: managed Chromium and remote Chromium providers have both. The
 * attached user Chrome (extension debugger) and Lightpanda do not. */
export function supportsPasskeys(transport: BrowserSupervisorTransport): boolean {
  if (transport.kind === "attached_chrome") return false;
  return !(transport.kind === "managed" && transport.engine === "lightpanda");
}

export function validateSessionOptions(
  options: BrowserSupervisorSessionOptions,
): ValidatedBrowserSupervisorSessionOptions {
  if (!isUuid(options.browserSessionId)) throw new Error("browserSessionId must be a UUID");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(options.controllerGeneration)) {
    throw new Error("controllerGeneration is invalid");
  }
  if (options.initialUrl !== undefined && Buffer.byteLength(options.initialUrl) > 16_384) {
    throw new Error("initialUrl exceeds its byte envelope");
  }
  const transport = validateBrowserTransport(options.transport ?? { kind: "managed" });
  if (
    options.recoverExistingWorkingDirectory !== undefined &&
    (options.recoverExistingWorkingDirectory !== true ||
      options.initialUrl !== undefined ||
      options.restore ||
      !eligibleWorkingRuntime({ transport }) ||
      !options.workingRuntimeAuthority)
  ) {
    throw workingRuntimeUnavailable();
  }
  if (options.workingRuntimeAuthority) {
    const authority = options.workingRuntimeAuthority;
    if (
      !Number.isSafeInteger(authority.tokenGeneration) ||
      authority.tokenGeneration < 1 ||
      ![authority.placementDigest, authority.controlDigest, authority.viewDigest].every((value) =>
        SHA256_PATTERN.test(value),
      )
    ) {
      throw workingRuntimeUnavailable();
    }
  }
  if (
    transport.kind === "managed" &&
    transport.ephemeralPartition &&
    (options.headed ||
      options.restore ||
      options.linkedComputer ||
      options.networkRoute ||
      options.launchEnvironment)
  ) {
    throw new InteractionControllerError(
      "unsupported",
      "ephemeral contexts cannot use a profile, desktop, restore or network route",
    );
  }
  const networkRoute = options.networkRoute
    ? validateBrowserNetworkRoute(options.networkRoute, transport)
    : undefined;
  if (options.linkedComputer) {
    const managedHeaded =
      transport.kind === "managed" && transport.engine !== "lightpanda" && options.headed;
    const attachedChrome = transport.kind === "attached_chrome" && options.headed;
    if (!managedHeaded && !attachedChrome) {
      throw new InteractionControllerError(
        "unsupported",
        "linked ComputerSessions require a headed managed or attached browser",
      );
    }
    if (!isUuid(options.linkedComputer.computerSessionId)) {
      throw new Error("linked ComputerSession id must be a UUID");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(options.linkedComputer.controllerGeneration)) {
      throw new Error("linked ComputerSession controller generation is invalid");
    }
    if (managedHeaded && !options.launchEnvironment) {
      throw new Error("linked ComputerSession launch environment is absent");
    }
    if (attachedChrome && options.launchEnvironment) {
      throw new Error("attached Chrome does not consume a browser launch environment");
    }
  } else if (options.launchEnvironment) {
    throw new Error("browser launch environment requires a linked ComputerSession");
  }
  if (transport.kind === "attached_chrome") {
    if (!options.headed) throw new Error("attached Chrome sessions are always headed");
    if (options.restore) {
      throw new InteractionControllerError(
        "unsupported",
        "attached Chrome uses its live profile and cannot restore a BrowserIdentity revision",
      );
    }
    if (options.browserExecutablePath) {
      throw new Error("attached Chrome cannot select another browser executable");
    }
  }
  if (transport.kind === "external_provider") {
    if (options.restore) {
      throw new InteractionControllerError(
        "unsupported",
        "external browser providers cannot restore a portable BrowserIdentity revision",
      );
    }
    if (options.browserExecutablePath) {
      throw new Error("external browser providers cannot select a local browser executable");
    }
    if (options.networkRoute && options.networkRoute.kind !== "managed") {
      throw new InteractionControllerError(
        "unsupported",
        "external browser providers require a provider-managed network route",
      );
    }
  }
  if (transport.kind === "managed" && transport.engine === "lightpanda") {
    if (options.headed) {
      throw new InteractionControllerError("unsupported", "Lightpanda is headless-only");
    }
    if (options.restore) {
      throw new InteractionControllerError(
        "unsupported",
        "Lightpanda cannot restore a Chromium browser identity",
      );
    }
    if (options.networkRoute) {
      throw new InteractionControllerError(
        "unsupported",
        "Lightpanda network routes are not supported yet",
      );
    }
  }
  const { restore, transport: _transport, networkRoute: _networkRoute, ...session } = options;
  return {
    ...session,
    transport,
    ...(networkRoute ? { networkRoute } : {}),
    ...(restore ? { restore: validateRestoreInput(restore) } : {}),
  };
}

export function runtimeOptions(
  options: ValidatedBrowserSupervisorSessionOptions,
): BrowserRuntimeOptions {
  const { restore, launchEnvironment: _launchEnvironment, networkRoute, ...runtime } = options;
  return {
    ...runtime,
    restoreAuthorityDigest: restoreAuthorityDigest(restore),
    networkRouteAuthorityDigest: networkRoute?.authorityDigest ?? null,
    networkRouteMaterialDigest: networkRoute ? networkRouteMaterialDigest(networkRoute) : null,
  };
}
