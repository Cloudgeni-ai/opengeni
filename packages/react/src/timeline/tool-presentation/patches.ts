import type { GitFileDiff } from "@opengeni/sdk";
import type { OpenGeniText } from "../../messages/runtime";
import { type ApplyPatchOperation, applyPatchOpsFromToolItem, v4aToGitFileDiff } from "../parsers";
import type { ToolCallItem } from "../types";
import { textPreview } from "./text";
import type { ToolPatchFile, ToolRowPresentation } from "./types";

/* ---- apply_patch ----------------------------------------------------------- */

export function patchVerb(t: OpenGeniText, op: ApplyPatchOperation | undefined): string {
  if (!op) {
    return t("timeline.toolPresentation.edited");
  }
  return op.type === "create_file"
    ? t("timeline.toolPresentation.created")
    : op.type === "delete_file"
      ? t("timeline.toolPresentation.deleted")
      : op.moveTo
        ? t("timeline.toolPresentation.renamed")
        : t("timeline.toolPresentation.edited");
}

export function pathBasename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : path;
}

export function pathDirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx + 1) : "";
}

export function safeParsePatchOp(op: ApplyPatchOperation): GitFileDiff | null {
  try {
    return v4aToGitFileDiff(op);
  } catch {
    return null;
  }
}

function patchFiles(
  ops: ApplyPatchOperation[],
  parsed?: Array<GitFileDiff | null>,
): ToolPatchFile[] {
  return ops.map((op, index) => ({
    key: `${op.type}:${op.path}:${index}`,
    path: op.path,
    file: parsed ? (parsed[index] ?? null) : safeParsePatchOp(op),
    diff: op.diff ?? "",
  }));
}

/** Returns null when a settled patch has no op (renderers fall back to generic). */
export function applyPatchPresentation(
  t: OpenGeniText,
  item: ToolCallItem,
): ToolRowPresentation | null {
  const ops = applyPatchOpsFromToolItem(item);
  const cancelled = item.status === "cancelled";
  const firstOp = ops[0];
  const base = { tool: "apply_patch" as const, icon: "file-diff" as const };

  if (item.status === "running") {
    // Show the patch structure from the arguments, marked clearly in-progress.
    const fileCount = ops.length;
    const titleVerb = firstOp
      ? t("timeline.toolPresentation.applyingPathbasename", {
          pathBasename: pathBasename(firstOp.path),
        })
      : t("timeline.toolPresentation.applyingPatch");
    return {
      ...base,
      iconTone: "running",
      title:
        fileCount > 1
          ? t("timeline.toolPresentation.applyingFilecountFiles", { fileCount })
          : titleVerb,
      running: true,
      preview: textPreview(
        fileCount > 1 ? `${fileCount} files` : firstOp ? firstOp.path : "applying…",
        true,
      ),
      body: { kind: "patch", files: patchFiles(ops) },
    };
  }

  if (item.status === "failed") {
    return {
      ...base,
      iconTone: "failed",
      title: firstOp ? `${patchVerb(t, firstOp)} ${pathBasename(firstOp.path)}` : "apply_patch",
      chip: { tone: "bad", text: t("timeline.chip.failed") },
      preview: textPreview(
        typeof item.output === "string" ? item.output : t("timeline.toolPresentation.patchFailed"),
      ),
      body: {
        kind: "payloads",
        blocks: [{ label: t("timeline.toolPresentation.error"), value: item.output, failed: true }],
      },
    };
  }

  // Multi-file edit: magnitude stays a single muted glyph pair.
  if (ops.length > 1) {
    const parsed = ops.map((op) => safeParsePatchOp(op));
    const goodFiles = parsed.filter((f): f is GitFileDiff => f !== null);
    const add = goodFiles.reduce((n, f) => n + f.additions, 0);
    const del = goodFiles.reduce((n, f) => n + f.deletions, 0);
    return {
      ...base,
      iconTone: "accent",
      title: t("timeline.toolPresentation.editedLengthFiles", { length: ops.length }),
      cancelled,
      preview: { kind: "files", count: ops.length, add, del },
      body: { kind: "patch", files: patchFiles(ops, parsed) },
    };
  }

  if (!firstOp) {
    return null;
  }
  if (firstOp.type === "delete_file") {
    return {
      ...base,
      iconTone: "failed",
      title: t("timeline.toolPresentation.deletedPathbasename", {
        pathBasename: pathBasename(firstOp.path),
      }),
      cancelled,
      preview: { kind: "path", path: firstOp.path },
      body: { kind: "note", text: t("timeline.toolPresentation.fileDeletedNoDiffTo") },
    };
  }

  const file = safeParsePatchOp(firstOp);
  if (!file) {
    return {
      ...base,
      iconTone: "accent",
      title: `${patchVerb(t, firstOp)} ${pathBasename(firstOp.path)}`,
      cancelled,
      preview: { kind: "malformed", name: pathBasename(firstOp.path) },
      body: { kind: "patch", files: patchFiles([firstOp], [null]), bare: true },
    };
  }

  return {
    ...base,
    iconTone: "accent",
    title: `${patchVerb(t, firstOp)} ${pathBasename(file.path)}`,
    cancelled,
    preview: {
      kind: "path",
      path: file.path,
      add: file.additions,
      del: file.deletions,
    },
    body: { kind: "patch", files: patchFiles([firstOp], [file]) },
  };
}
