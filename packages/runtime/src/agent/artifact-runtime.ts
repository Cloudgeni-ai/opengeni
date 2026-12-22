import { parseVerifiedAttemptToolCatalog } from "@opengeni/codemode";
import {
  type AttemptToolCatalog,
  EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS,
  prefixedMcpToolName as sharedPrefixedMcpToolName,
} from "@opengeni/contracts";
import { isAbsolute } from "node:path";
import type { BuildAgentOptions } from "./build-options";

const ARTIFACT_RUNTIME_MANIFEST_ENV = "OPENGENI_ARTIFACT_RUNTIME_MANIFEST";

export const ARTIFACT_TOOL_ENTRY_ENV = "OPENGENI_ARTIFACT_TOOL_ENTRY";

export function artifactRuntimeIsAvailable(options: BuildAgentOptions): boolean {
  if (options.artifactRuntimeAvailable !== true) return false;
  const environment = options.sandboxEnvironment;
  const manifest = environment?.[ARTIFACT_RUNTIME_MANIFEST_ENV];
  const entrypoint = environment?.[ARTIFACT_TOOL_ENTRY_ENV];
  if (!manifest || !entrypoint || !isAbsolute(manifest) || !isAbsolute(entrypoint)) {
    throw new Error(
      "artifactRuntimeAvailable requires absolute OPENGENI_ARTIFACT_RUNTIME_MANIFEST and OPENGENI_ARTIFACT_TOOL_ENTRY paths",
    );
  }
  return true;
}

/**
 * True only when one frozen attempt catalog contains the complete canonical
 * editable-artifact tool family under its authored model and CodeMode names.
 * The catalog is the execution authority; sandbox runtime presence is unrelated.
 */
export function hasCanonicalEditableArtifactToolSurface(
  catalog: AttemptToolCatalog | null | undefined,
): boolean {
  if (!catalog) return false;
  let verified: AttemptToolCatalog;
  try {
    verified = parseVerifiedAttemptToolCatalog(catalog);
  } catch {
    return false;
  }
  return Object.entries(EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS).every(([toolName, path]) => {
    const matches = verified.entries.filter(
      (entry) => entry.identity.serverId === "opengeni" && entry.identity.toolName === toolName,
    );
    if (matches.length !== 1) return false;
    const entry = matches[0]!;
    return (
      entry.source === "opengeni" &&
      entry.modelName === sharedPrefixedMcpToolName("opengeni", toolName) &&
      entry.codemodePath.length === path.length &&
      entry.codemodePath.every((segment, index) => segment === path[index])
    );
  });
}
