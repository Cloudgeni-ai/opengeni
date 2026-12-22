export const REPOSITORY_DISCOVERY_STATUS_PREFIX = "__OPENGENI_REPOSITORY_DISCOVERY_STATUS__:";

export const NUL = String.fromCharCode(0); // \0 NUL — find/porcelain/numstat -z separator

export const FS_LIST_TRUNCATED_MARKER = "__OPENGENI_FS_LIST_TRUNCATED__";

// Both the local and Modal SDK sessions retain at most 1 MiB per active output
// stream. Leave ample framing/translation headroom and emit an explicit marker
// instead of allowing the SDK to drop the tree's leading parent records.
export const FS_LIST_MAX_OUTPUT_BYTES = 768 * 1024;

// Modal and the local SDK retain at most 1 MiB of command output and discard
// the prefix when that limit is crossed. Git's NUL-delimited metadata and
// unified patches therefore travel as bounded base64 chunks. 512 KiB of raw
// data expands to ~683 KiB, leaving room for confinement/provider framing.
export const GIT_COMMAND_CHUNK_BYTES = 512 * 1024;

// Fast-path a normal review as one bounded capture per data family. Large
// workspaces fall back to the per-file reader below, preserving the existing
// per-file truncation contract without making every small Modal diff pay a
// second control-plane round trip.
export const GIT_COMBINED_DIFF_MAX_BYTES = 32 * 1024 * 1024;

export const GIT_METADATA_MAX_BYTES = 2 * 1024 * 1024;

export const GIT_MEASURE_FRAME = "__OPENGENI_GIT_MEASURE_V1__";

export const GIT_CHUNK_FRAME = "__OPENGENI_GIT_CHUNK_V1__";

export const GIT_CHUNK_FRAME_END = "__OPENGENI_GIT_CHUNK_END_V1__";

export const GIT_STATUS_REPO_FRAME = "__OPENGENI_GIT_STATUS_REPO_V1__";

// ════════════════════════════ pure parsers/helpers ══════════════════════════

// Strip the formatExecResponse banner (Chunk ID / Wall time / Process … / Output:)
// — only used when exec() is absent and we fall back to execCommand's string.
export function stripExecBanner(raw: string): string {
  const marker = raw.indexOf("\nOutput:\n");
  if (marker >= 0) return raw.slice(marker + "\nOutput:\n".length);
  if (raw.startsWith("Output:\n")) return raw.slice("Output:\n".length);
  return raw;
}
