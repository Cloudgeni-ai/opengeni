import { GlobeIcon } from "lucide-react";
import { type ReactNode, useContext } from "react";
import { SecretRefText } from "../../components/secret-ref-chip";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { useTimelineComputeLabel } from "../compute-label";
import { ConnectorLogoIcon } from "../provider-logo";
import {
  ActivityDisclosure,
  BodyNote,
  CompactActivityContext,
  PayloadBlock,
  TermBlock,
} from "../shared";
import { useToolDetails } from "../tool-details";
import { RawPatch, ToolDiff } from "../tool-diff";
import { toolIcon } from "../tool-icon";
import {
  type ToolBody,
  type ToolPreview,
  type ToolRowPresentation,
  type WebSearchResult,
} from "../tool-presentation/types";
import { pathBasename, pathDirname } from "../tool-presentation/patches";
import { plainToolRow } from "../tool-presentation";
import type { ToolCallItem } from "../types";

/* ----------------------------------------------------------------------------
   Per-tool renderers
   Each renderer takes one projected `ToolCallItem` and returns an `ActivityDisclosure`
   tuned for that tool's real wire shape. The defaults below populate the
   registry; the mapping is registered at the bottom of the file.
   Restraint is the rule: compact title + one quiet preview, secondary detail
   only on expand. No loud right-side badges — at most a single settle chip.
   -------------------------------------------------------------------------- */

export const ICON_SIZE = "size-3.5";

/**
 * The single in-flight locus for a running row: a pulse dot immediately left of
 * the status word, riding the preview line — NOT a detached gutter badge. The
 * title already shimmers; this keeps the live signal in one place the eye reads
 * left-to-right.
 */
export function RunningPreview({ children }: { children: ReactNode }) {
  const compact = useContext(CompactActivityContext);
  return (
    <span className="inline-flex items-center gap-1.5">
      {!compact && (
        <span className="size-1.5 shrink-0 animate-og-pulse rounded-full bg-og-status-running" />
      )}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

/**
 * The collapsed-row path preview. Diff magnitude is rendered as a SINGLE muted
 * "+N −M" glyph pair — the saturated add/del green/red is reserved exclusively
 * for the expanded DiffView gutter, so the one-line rail stays a calm, single
 * hue (the file path) with no competing colored numerics.
 */
function PathPreview({
  path,
  add,
  del,
}: {
  path: string;
  add?: number | undefined;
  del?: number | undefined;
}) {
  return (
    <span className="inline-flex items-center gap-2 truncate font-og-mono">
      <span className="truncate">
        <span className="text-og-fg-subtle">{pathDirname(path)}</span>
        <span className="text-og-fg-muted">{pathBasename(path)}</span>
      </span>
      {add != null || del != null ? (
        <span className="shrink-0 text-og-fg-subtle">
          {add != null ? `+${add}` : ""}
          {add != null && del != null ? " " : ""}
          {del != null ? `−${del}` : ""}
        </span>
      ) : null}
    </span>
  );
}

/* ---- shared-model rows ------------------------------------------------------
   exec_command, write_stdin, apply_patch, web search, request_human_input,
   run_on and the generic fallback draw their row from the renderer-neutral
   presentation model in ./tool-presentation, which non-DOM renderers share.
   -------------------------------------------------------------------------- */

function presentedPreviewNode(msg: OpenGeniText, preview: ToolPreview): ReactNode {
  switch (preview.kind) {
    case "text":
      return preview.running ? <RunningPreview>{preview.text}</RunningPreview> : preview.text;
    case "path":
      return <PathPreview path={preview.path} add={preview.add} del={preview.del} />;
    case "files":
      return (
        <span className="inline-flex items-center gap-2 font-og-mono">
          <span className="text-og-fg-muted">
            {msg("timeline.toolRenderers.filesCount", { count: preview.count })}
          </span>
          <span className="text-og-fg-subtle">
            +{preview.add} −{preview.del}
          </span>
        </span>
      );
    case "malformed":
      return (
        <span className="inline-flex items-center gap-2 font-og-mono">
          <span className="text-og-fg-muted">{preview.name}</span>
          <span className="text-og-fg-subtle">{msg("timeline.toolRenderers.malformedPatch")}</span>
        </span>
      );
  }
}

export function PresentedBody({ body }: { body: ToolBody }) {
  switch (body.kind) {
    case "term":
      return (
        <>
          {/* A command row's title says what it did; the command itself heads its output here. */}
          <TermBlock
            command={body.command}
            {...(body.workdir !== null || body.command === null ? { workdir: body.workdir } : {})}
            output={body.output}
            {...(body.live ? { live: true } : {})}
            {...(body.failed !== undefined ? { failed: body.failed } : {})}
          />
          {body.note ? <BodyNote>{body.note}</BodyNote> : null}
        </>
      );
    case "note":
      return body.tone ? (
        <BodyNote tone={body.tone}>{body.text}</BodyNote>
      ) : (
        <BodyNote>{body.text}</BodyNote>
      );
    case "payloads":
      return (
        <>
          {body.note ? <p className="m-0 py-1 text-og-sm text-og-fg-muted">{body.note}</p> : null}
          {body.blocks.map((block) =>
            block.failed ? (
              <PayloadBlock key={block.label} label={block.label} value={block.value} failed />
            ) : (
              <PayloadBlock key={block.label} label={block.label} value={block.value} />
            ),
          )}
        </>
      );
    case "patch":
      if (body.bare) {
        return <RawPatch diff={body.files[0]?.diff ?? ""} />;
      }
      return (
        <>
          {body.files.map((entry) =>
            entry.file ? (
              <ToolDiff key={entry.key} files={[entry.file]} />
            ) : (
              <div key={entry.key}>
                <p className="mb-1 font-og-mono text-og-xs text-og-fg-muted">{entry.path}</p>
                <RawPatch diff={entry.diff} />
              </div>
            ),
          )}
        </>
      );
    case "web-results":
      return <WebSearchResults results={body.results} />;
    case "none":
      return null;
  }
}

function WebSearchResults({ results }: { results: WebSearchResult[] | null }) {
  const msg = useOpenGeniText();
  const resultOccurrences = new Map<string, number>();
  const keyedResults = results?.map((result) => {
    const contentKey = `${result.domain}\u0000${result.title}\u0000${result.snippet}`;
    const occurrence = (resultOccurrences.get(contentKey) ?? 0) + 1;
    resultOccurrences.set(contentKey, occurrence);
    return { key: `${contentKey}\u0000${occurrence}`, result };
  });
  if (!keyedResults || !keyedResults.length) {
    return <BodyNote>{msg("timeline.toolRenderers.resultsFoldedIntoModelContext")}</BodyNote>;
  }
  return (
    <ul className="flex flex-col gap-2">
      {keyedResults.map(({ key, result }) => (
        <li key={key} className="flex gap-2.5">
          <GlobeIcon className="mt-0.5 size-3.5 shrink-0 text-og-fg-subtle" />
          <div className="min-w-0">
            <p className="truncate text-og-base text-og-fg">
              {result.title} <span className="text-og-fg-subtle">{result.domain}</span>
            </p>
            <p className="text-og-sm leading-5 text-og-fg-muted">{result.snippet}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Draw one shared-model row with the web disclosure primitives. */
export function PresentedToolRow({
  presentation,
  item,
  logo = null,
}: {
  presentation: ToolRowPresentation;
  /** The call the row presents; plain tool details reduce the row from it. */
  item: ToolCallItem;
  /** A connector's logo, drawn in place of the row's icon. */
  logo?: string | null;
}) {
  const msg = useOpenGeniText();
  const computeLabel = useTimelineComputeLabel();
  const p =
    useToolDetails() === "plain"
      ? plainToolRow(msg, item, presentation, { computeLabel })
      : presentation;
  const Icon = toolIcon(p.icon);
  return (
    <ActivityDisclosure
      icon={<ConnectorLogoIcon src={logo} fallback={<Icon className={ICON_SIZE} />} />}
      iconTone={p.iconTone}
      // A chip inside the row's own toggle never links.
      title={<SecretRefText text={p.title} linkable={false} />}
      {...(p.titleMono ? { titleMono: true } : {})}
      {...(p.running ? { running: true } : {})}
      {...(p.chip ? { chip: p.chip } : {})}
      {...(p.failed !== undefined ? { failed: p.failed } : {})}
      {...(p.cancelled !== undefined ? { cancelled: p.cancelled } : {})}
      preview={p.preview ? presentedPreviewNode(msg, p.preview) : undefined}
      {...(p.outcomePreview ? { outcomePreview: true } : {})}
      expandable={p.body.kind !== "none"}
    >
      <PresentedBody body={p.body} />
    </ActivityDisclosure>
  );
}
