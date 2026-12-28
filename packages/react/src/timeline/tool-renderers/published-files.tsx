import { parseSandboxFileArtifactReceipt } from "@opengeni/sdk";
import { DownloadIcon, ImageIcon, PanelsTopLeftIcon } from "lucide-react";
import { useState } from "react";
import { defaultUrlTransform } from "react-markdown";
import { clickDownloadLink, saveBlob } from "../../app/lib/save-blob";
import { useOpenGeniLinkResolver } from "../../components/open-geni-links";
import { formatBytes, tryParseJson } from "../../lib/format";
import { useOpenGeniText } from "../../messages/runtime";
import { unwrapMcpOutput } from "../parsers";
import { PatchApplyCommand, isPatchFilename } from "../patch-apply-command";
import type { ToolRendererProps } from "../registry";
import { isRetainedImageContentType } from "../retained-image";
import { ActivityDisclosure, BodyNote } from "../shared";
import { useToolDetails } from "../tool-details";
import { mcpToolLeaf } from "../tool-display-name";
import { GenericRenderer } from "./generic-renderers";
import { ICON_SIZE, RunningPreview } from "./presented-row";
import { RetainedSessionImageDisclosure } from "./session-images";

export function SandboxFilePublishRenderer({ item, loadRetainedArtifact }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const plain = useToolDetails() === "plain";
  const { text: output, isError } = unwrapMcpOutput(item.output);
  const receipt = parseSandboxFileArtifactReceipt(output);
  const [downloadState, setDownloadState] = useState<"idle" | "loading" | "error">("idle");
  if (item.status === "running") {
    return (
      <ActivityDisclosure
        icon={<DownloadIcon className={ICON_SIZE} />}
        iconTone="running"
        title={msg("timeline.toolRenderers.publishingFile")}
        running
        preview={
          <RunningPreview>{msg("timeline.toolRenderers.retainingWorkspaceBytes")}</RunningPreview>
        }
      />
    );
  }
  if (!receipt || isError || item.status === "failed") {
    return <GenericRenderer item={item} />;
  }

  // The closed SDK receipt has already checked the workspace-qualified route.
  const workspaceId = /^\/v1\/workspaces\/([0-9a-f-]+)\/artifacts\//.exec(
    receipt.artifact.retrieval.path,
  )?.[1];
  const openLink = workspaceId ? (
    <a
      href={`/workspaces/${workspaceId}/artifacts/files/${receipt.artifact.artifactId}`}
      aria-label={msg("timeline.toolRenderers.openFilenameInArtifacts", {
        filename: receipt.filename,
      })}
      className="inline-flex min-h-7 items-center rounded-og-sm px-2 text-og-sm font-medium text-og-accent-strong hover:bg-og-surface-2 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent pointer-coarse:min-h-10"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {msg("timeline.toolRenderers.openInArtifacts")}
    </a>
  ) : null;

  const download = async () => {
    if (!loadRetainedArtifact) {
      setDownloadState("error");
      return;
    }
    setDownloadState("loading");
    try {
      const source = await loadRetainedArtifact(receipt.artifact, new AbortController().signal);
      if (!source) throw new Error("artifact unavailable");
      if (source instanceof Uint8Array)
        saveBlob(
          new Blob([source as unknown as BlobPart], { type: receipt.artifact.contentType }),
          receipt.filename,
        );
      else clickDownloadLink(source.url, receipt.filename);
      setDownloadState("idle");
    } catch {
      setDownloadState("error");
    }
  };

  const downloadButton = (
    <button
      type="button"
      onClick={() => void download()}
      disabled={downloadState === "loading"}
      className="inline-flex items-center gap-1.5 rounded-og-sm border border-og-border px-2.5 py-1.5 text-og-sm font-medium text-og-fg transition-colors hover:border-og-border-strong hover:bg-og-surface-2 disabled:cursor-wait disabled:opacity-60"
    >
      <DownloadIcon className="size-3.5" />
      {downloadState === "loading"
        ? msg("timeline.toolRenderers.preparing")
        : downloadState === "error"
          ? msg("timeline.toolRenderers.retryDownload")
          : msg("timeline.toolRenderers.download")}
    </button>
  );

  if (isRetainedImageContentType(receipt.artifact.contentType)) {
    return (
      <RetainedSessionImageDisclosure
        artifact={receipt.artifact}
        load={loadRetainedArtifact}
        title={msg("timeline.toolRenderers.publishedFilename", { filename: receipt.filename })}
        caption={receipt.filename}
        noun="image"
        icon={<ImageIcon className={ICON_SIZE} />}
        lightboxLabel={msg("timeline.toolRenderers.image")}
        batched={null}
        failed={false}
        cancelled={false}
        filename={receipt.filename}
        defaultOpen
      >
        {downloadButton}
        {openLink}
      </RetainedSessionImageDisclosure>
    );
  }

  return (
    <ActivityDisclosure
      icon={<DownloadIcon className={ICON_SIZE} />}
      iconTone="accent"
      title={msg("timeline.toolRenderers.publishedFilename", { filename: receipt.filename })}
      defaultOpen
      preview={formatBytes(receipt.artifact.originalBytes)}
    >
      {downloadButton}
      {openLink}
      {plain ? null : isPatchFilename(receipt.filename) ? (
        <PatchApplyCommand
          artifact={receipt.artifact}
          filename={receipt.filename}
          load={loadRetainedArtifact}
        />
      ) : null}
    </ActivityDisclosure>
  );
}

type PublishedSiteReceipt = {
  workspaceId: string;
  artifactId: string;
  title: string;
  revision: number;
  replayed: boolean;
};

function publishedSiteReceipt(output: unknown): PublishedSiteReceipt | null {
  const { text, isError } = unwrapMcpOutput(output);
  if (isError) return null;
  const parsed = tryParseJson(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const artifact = (parsed as Record<string, unknown>).artifact;
  const version = (parsed as Record<string, unknown>).version;
  if (
    !artifact ||
    typeof artifact !== "object" ||
    Array.isArray(artifact) ||
    !version ||
    typeof version !== "object" ||
    Array.isArray(version)
  ) {
    return null;
  }
  const artifactRecord = artifact as Record<string, unknown>;
  const versionRecord = version as Record<string, unknown>;
  if (
    typeof artifactRecord.workspaceId !== "string" ||
    typeof artifactRecord.id !== "string" ||
    typeof artifactRecord.title !== "string" ||
    typeof versionRecord.revision !== "number" ||
    !Number.isInteger(versionRecord.revision) ||
    versionRecord.revision < 1
  ) {
    return null;
  }
  return {
    workspaceId: artifactRecord.workspaceId,
    artifactId: artifactRecord.id,
    title: artifactRecord.title,
    revision: versionRecord.revision,
    replayed: (parsed as Record<string, unknown>).replayed === true,
  };
}

const SITE_OPEN_CLASS =
  "inline-flex min-h-7 items-center rounded-og-sm px-2 text-og-sm font-medium text-og-accent-strong hover:bg-og-surface-2 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent pointer-coarse:min-h-10";

function SiteOpenLink({ receipt }: { receipt: PublishedSiteReceipt }) {
  const msg = useOpenGeniText();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // The console route only exists in the Opengeni console; a host decides.
  const resolution = useOpenGeniLinkResolver()?.({
    kind: "site",
    artifactId: receipt.artifactId,
    workspaceId: receipt.workspaceId,
  });
  const destination = resolution?.href ? defaultUrlTransform(resolution.href) : "";
  if (destination) {
    return (
      <a
        href={destination}
        aria-label={msg("timeline.toolRenderers.openTitle", { title: receipt.title })}
        className={SITE_OPEN_CLASS}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {msg("timeline.toolRenderers.open")}
      </a>
    );
  }
  if (resolution?.open) {
    const open = resolution.open;
    return (
      <button
        type="button"
        aria-label={msg("timeline.toolRenderers.openTitle", { title: receipt.title })}
        aria-busy={pending}
        disabled={pending}
        className={SITE_OPEN_CLASS}
        onClick={(event) => {
          event.stopPropagation();
          if (pending) return;
          setPending(true);
          setFailed(false);
          void Promise.resolve()
            .then(open)
            .catch(() => setFailed(true))
            .finally(() => setPending(false));
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {pending
          ? msg("timeline.toolRenderers.opening")
          : failed
            ? msg("timeline.toolRenderers.retryOpen")
            : msg("timeline.toolRenderers.open")}
      </button>
    );
  }
  return null;
}

export function SiteArtifactRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const leaf = mcpToolLeaf(item.name);
  const publishingExisting = leaf === "artifacts_publish";
  if (item.status === "running") {
    return (
      <ActivityDisclosure
        icon={<PanelsTopLeftIcon className={ICON_SIZE} />}
        iconTone="running"
        title={
          publishingExisting
            ? msg("timeline.toolRenderers.publishingSiteUpdate")
            : msg("timeline.toolRenderers.publishingSite")
        }
        running
        preview={
          <RunningPreview>
            {msg("timeline.toolRenderers.retainingSourceAndCompiledHtml")}
          </RunningPreview>
        }
      />
    );
  }
  const receipt = publishedSiteReceipt(item.output);
  if (!receipt || item.status === "failed") return <GenericRenderer item={item} />;
  return (
    <ActivityDisclosure
      icon={<PanelsTopLeftIcon className={ICON_SIZE} />}
      iconTone="accent"
      title={
        publishingExisting
          ? msg("timeline.toolRenderers.updatedTitle", { title: receipt.title })
          : msg("timeline.toolRenderers.publishedTitle", { title: receipt.title })
      }
      media={<SiteOpenLink receipt={receipt} />}
    >
      <BodyNote>
        {msg("timeline.toolRenderers.versionRevisionIsLive", { revision: receipt.revision })}
        {receipt.replayed
          ? ` ${msg("timeline.toolRenderers.replayedFromTheOriginalPublication")}`
          : "."}
      </BodyNote>
    </ActivityDisclosure>
  );
}
