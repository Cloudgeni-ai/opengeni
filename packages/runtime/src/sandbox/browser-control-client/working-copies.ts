import { isRecord } from "@opengeni/contracts/values";
import { BrowserControlProtocolError } from "./errors";
import {
  BROWSER_WORKING_COPY_ADOPTION_PHASES,
  BROWSER_WORKING_COPY_REFUSALS,
  type PlacementBrowserSessionReference,
  type PlacementBrowserWorkingCopyAdoption,
  type PlacementBrowserWorkingCopyAdoptionPhase,
  type PlacementBrowserWorkingCopyAuthority,
  type PlacementBrowserWorkingCopyInspection,
  type PlacementBrowserWorkingCopyRefusal,
} from "./types";
import {
  nonnegativeSafeInteger,
  positiveSafeInteger,
  requireGeneration,
  requireOpaqueId,
  requireToken,
  requireUuid,
  sha256,
  timestamp,
} from "./value-checks";

export function workingCopyAuthorityBody(
  reference: PlacementBrowserSessionReference,
  input: PlacementBrowserWorkingCopyAuthority,
) {
  return {
    controllerGeneration: reference.controllerGeneration,
    tokenGeneration: positiveSafeInteger(input.tokenGeneration, "token generation"),
    controlToken: requireToken(input.controlToken, "control token"),
    viewToken: requireToken(input.viewToken, "view token"),
  };
}

/**
 * An adoption record. `generation: "current"` (a new adoption) requires the
 * record to belong to the requesting controller generation. `"recorded"`
 * (status, revert, inspection) keeps the generation the adoption was recorded
 * under: recovering an unfinished adoption after a controller restart means
 * reading and reverting a record made by an earlier generation, under the
 * browser's legitimate current control. The browser and operation always
 * have to match exactly.
 */
export function parseWorkingCopyAdoption(
  value: unknown,
  reference: PlacementBrowserSessionReference,
  generation: "current" | "recorded",
): PlacementBrowserWorkingCopyAdoption {
  if (
    !isRecord(value) ||
    value.browserSessionId !== reference.browserSessionId ||
    (generation === "current" && value.controllerGeneration !== reference.controllerGeneration) ||
    !BROWSER_WORKING_COPY_ADOPTION_PHASES.includes(
      value.phase as PlacementBrowserWorkingCopyAdoptionPhase,
    ) ||
    !(value.failureCode === null || typeof value.failureCode === "string") ||
    !Array.isArray(value.retainedDirectories) ||
    value.retainedDirectories.length > 64 ||
    !value.retainedDirectories.every(
      (name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(name),
    )
  ) {
    throw new BrowserControlProtocolError("browser controller returned a malformed adoption");
  }
  return {
    browserSessionId: reference.browserSessionId,
    controllerGeneration:
      generation === "current"
        ? reference.controllerGeneration
        : requireGeneration(value.controllerGeneration),
    operationId: requireUuid(value.operationId, "working copy adoption id"),
    manifestDigest: sha256(value.manifestDigest, "working copy manifest digest"),
    phase: value.phase as PlacementBrowserWorkingCopyAdoptionPhase,
    failureCode:
      value.failureCode === null ? null : requireOpaqueId(value.failureCode, "failure code"),
    retainedDirectories: value.retainedDirectories as string[],
    createdAt: timestamp(value.createdAt, "adoption created at"),
    updatedAt: timestamp(value.updatedAt, "adoption updated at"),
  };
}

export function parseWorkingCopyInspection(
  value: unknown,
  reference: PlacementBrowserSessionReference,
): PlacementBrowserWorkingCopyInspection {
  if (
    !isRecord(value) ||
    value.browserSessionId !== reference.browserSessionId ||
    value.controllerGeneration !== reference.controllerGeneration ||
    typeof value.platformSupported !== "boolean" ||
    typeof value.profileIdentityMatches !== "boolean" ||
    !(value.profileInUse === null || typeof value.profileInUse === "boolean") ||
    !(
      value.refusal === null ||
      BROWSER_WORKING_COPY_REFUSALS.includes(value.refusal as PlacementBrowserWorkingCopyRefusal)
    )
  ) {
    throw new BrowserControlProtocolError("browser controller returned a malformed inspection");
  }
  let manifest: PlacementBrowserWorkingCopyInspection["manifest"] = null;
  if (value.manifest !== null) {
    if (!isRecord(value.manifest)) {
      throw new BrowserControlProtocolError("browser controller returned a malformed manifest");
    }
    manifest = {
      digest: sha256(value.manifest.digest, "working copy manifest digest"),
      entries: nonnegativeSafeInteger(value.manifest.entries, "working copy entries"),
      bytes: nonnegativeSafeInteger(value.manifest.bytes, "working copy bytes"),
      excluded: excludedWorkingCopyEntries(value.manifest.excluded),
    };
  }
  let receipt: PlacementBrowserWorkingCopyInspection["receipt"] = null;
  if (value.receipt !== null) {
    const raw = value.receipt;
    if (
      !isRecord(raw) ||
      !["launch", "suspend", "retire", "adopt"].includes(raw.intent as string) ||
      typeof raw.state !== "string" ||
      typeof raw.directoryLaunchAllowed !== "boolean" ||
      typeof raw.authorityMatches !== "boolean" ||
      !(raw.restoreAuthorityDigest === null || typeof raw.restoreAuthorityDigest === "string") ||
      !(raw.adoption === null || isRecord(raw.adoption))
    ) {
      throw new BrowserControlProtocolError("browser controller returned a malformed receipt");
    }
    receipt = {
      operationId: requireUuid(raw.operationId, "working runtime receipt id"),
      intent: raw.intent as "launch" | "suspend" | "retire" | "adopt",
      state: requireOpaqueId(raw.state, "working runtime receipt state"),
      directoryLaunchAllowed: raw.directoryLaunchAllowed,
      authorityMatches: raw.authorityMatches,
      launchedFromCheckpoint: raw.restoreAuthorityDigest !== null,
      adoption: isRecord(raw.adoption)
        ? {
            operationId: requireUuid(raw.adoption.operationId, "working copy adoption id"),
            manifestDigest: sha256(raw.adoption.manifestDigest, "working copy manifest digest"),
          }
        : null,
    };
  }
  return {
    browserSessionId: reference.browserSessionId,
    controllerGeneration: reference.controllerGeneration,
    platformSupported: value.platformSupported,
    refusal: value.refusal as PlacementBrowserWorkingCopyRefusal | null,
    manifest,
    profileIdentityMatches: value.profileIdentityMatches,
    profileInUse: value.profileInUse,
    receipt,
    activeAdoption:
      value.activeAdoption === null || value.activeAdoption === undefined
        ? null
        : parseWorkingCopyAdoption(value.activeAdoption, reference, "recorded"),
  };
}

function excludedWorkingCopyEntries(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 16 ||
    !value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 256)
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned malformed working copy exclusions",
    );
  }
  return [...value];
}
