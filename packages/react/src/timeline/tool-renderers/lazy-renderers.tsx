import {
  BrainCircuitIcon,
  FileSearchIcon,
  KeyRoundIcon,
  MessagesSquareIcon,
  PackageSearchIcon,
} from "lucide-react";
import { tryParseJson } from "../../lib/format";
import { useOpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import type { ToolRendererProps } from "../registry";
import { ActivityDisclosure, BodyNote, PayloadBlock } from "../shared";
import { useToolDetails } from "../tool-details";
import { toolDisplayName } from "../tool-display-name";
import {
  parseDisclosedTools,
  toolSearchPreview,
  toolSearchQuery,
} from "../tool-presentation/tool-search";
import { parseSearchHits } from "../tool-presentation/docs-search";
import { truncatePreview } from "../tool-presentation/text";
import { UnreviewedGenericRenderer } from "./generic-renderers";
import { ICON_SIZE, RunningPreview } from "./presented-row";

/* ---- environment_set_variable (secret-safe, write-only) -------------------- */

/** Plain tool details read this tool through the shared row model (no raw detail). */
export function SecretSetRenderer(props: ToolRendererProps) {
  return useToolDetails() === "plain" ? (
    <UnreviewedGenericRenderer {...props} />
  ) : (
    <FullSecretSetRenderer {...props} />
  );
}

function FullSecretSetRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const name = typeof args.name === "string" ? args.name : "variable";

  if (item.status === "running") {
    return (
      <ActivityDisclosure
        icon={<KeyRoundIcon className={ICON_SIZE} />}
        iconTone="running"
        title={msg("timeline.toolRenderers.setName", { name })}
        running
        preview={<RunningPreview>{msg("timeline.toolRenderers.setting")}</RunningPreview>}
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      </ActivityDisclosure>
    );
  }

  if (item.status === "failed") {
    const errorText = typeof item.output === "string" ? item.output : null;
    return (
      <ActivityDisclosure
        icon={<KeyRoundIcon className={ICON_SIZE} />}
        iconTone="failed"
        title={msg("timeline.toolRenderers.setName", { name })}
        failed
        preview={errorText ?? msg("timeline.toolRenderers.variableWriteFailed")}
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
        {errorText ? (
          <PayloadBlock label={msg("timeline.toolRenderers.error")} value={errorText} failed />
        ) : (
          <BodyNote tone="error">{msg("timeline.toolRenderers.theToolCallFailedWith")}</BodyNote>
        )}
      </ActivityDisclosure>
    );
  }

  return (
    <ActivityDisclosure
      icon={<KeyRoundIcon className={ICON_SIZE} />}
      iconTone="muted"
      title={msg("timeline.toolRenderers.setName", { name })}
      cancelled={item.status === "cancelled"}
      preview="exact value preserved"
    >
      <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      <BodyNote>{msg("timeline.toolRenderers.theConfiguredValueIsPreserved")}</BodyNote>
    </ActivityDisclosure>
  );
}

/* ---- tool_search (progressive MCP disclosure) ------------------------------ */

/** Plain tool details read this tool through the shared row model (no raw detail). */
export function ToolSearchRenderer(props: ToolRendererProps) {
  return useToolDetails() === "plain" ? (
    <UnreviewedGenericRenderer {...props} />
  ) : (
    <FullToolSearchRenderer {...props} />
  );
}

function FullToolSearchRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const query = toolSearchQuery(item);
  const icon = <PackageSearchIcon className={ICON_SIZE} />;
  const running = item.status === "running";
  const queryPreview = query ? truncatePreview(query, 64) : "";

  if (running) {
    return (
      <ActivityDisclosure
        icon={icon}
        iconTone="running"
        title={msg("timeline.toolRenderers.lookingUpTools")}
        running
        preview={
          queryPreview ? (
            <RunningPreview>{queryPreview}</RunningPreview>
          ) : (
            <RunningPreview>{msg("timeline.toolRenderers.matchingCapabilities")}</RunningPreview>
          )
        }
      >
        {query ? (
          <BodyNote>{msg("timeline.toolRenderers.capabilityQueryQuery", { query })}</BodyNote>
        ) : null}
        <PayloadBlock
          label={msg("timeline.toolRenderers.arguments")}
          value={parseToolArgs(item.arguments)}
        />
      </ActivityDisclosure>
    );
  }

  const { text: outText, isError } = unwrapMcpOutput(item.output);
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    return (
      <ActivityDisclosure
        icon={icon}
        iconTone="failed"
        title={msg("timeline.toolRenderers.toolLookupFailed")}
        failed
        preview={
          truncatePreview(outText, 80) || queryPreview || msg("timeline.toolRenderers.lookupFailed")
        }
      >
        {query ? (
          <BodyNote>{msg("timeline.toolRenderers.capabilityQueryQuery", { query })}</BodyNote>
        ) : null}
        <PayloadBlock
          label={msg("timeline.toolRenderers.arguments")}
          value={parseToolArgs(item.arguments)}
        />
        <PayloadBlock label={msg("timeline.toolRenderers.error")} value={outText} failed />
      </ActivityDisclosure>
    );
  }

  const tools = parseDisclosedTools(item.output);
  const preview = toolSearchPreview(msg, tools, item.status === "cancelled");

  return (
    <ActivityDisclosure
      icon={icon}
      iconTone="muted"
      title={msg("timeline.toolRenderers.lookedUpTools")}
      cancelled={item.status === "cancelled"}
      preview={preview}
    >
      {query ? (
        <BodyNote>{msg("timeline.toolRenderers.capabilityQueryQuery", { query })}</BodyNote>
      ) : null}
      {tools && tools.length > 0 ? (
        <ul className="grid gap-1.5">
          {tools.slice(0, 12).map((tool) => (
            <li key={tool.name} className="flex min-w-0 items-baseline gap-2">
              {tool.source ? (
                <span className="shrink-0 text-og-xs text-og-fg-subtle">{tool.source}</span>
              ) : null}
              <span className="truncate font-og-mono text-og-sm text-og-fg">{tool.leaf}</span>
            </li>
          ))}
          {tools.length > 12 ? (
            <li className="text-og-xs text-og-fg-muted">
              +{tools.length - 12} {msg("timeline.toolRenderers.more")}
            </li>
          ) : null}
        </ul>
      ) : tools && tools.length === 0 ? (
        <BodyNote>{msg("timeline.toolRenderers.noDeferredToolsMatchedThis")}</BodyNote>
      ) : null}
      <PayloadBlock
        label={msg("timeline.toolRenderers.arguments")}
        value={parseToolArgs(item.arguments)}
      />
      {tools == null && outText ? (
        <PayloadBlock label={msg("timeline.toolRenderers.result")} value={outText} />
      ) : null}
    </ActivityDisclosure>
  );
}

/* ---- docs / knowledge search ----------------------------------------------- */

/** Plain tool details read this tool through the shared row model (no raw detail). */
export function DocsSearchRenderer(props: ToolRendererProps) {
  return useToolDetails() === "plain" ? (
    <UnreviewedGenericRenderer {...props} />
  ) : (
    <FullDocsSearchRenderer {...props} />
  );
}

function FullDocsSearchRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const title = query
    ? msg("timeline.toolRenderers.searchTruncatepreview", {
        truncatePreview: truncatePreview(query, 48),
      })
    : toolDisplayName(msg, item.name, item.display);
  const running = item.status === "running";

  if (running) {
    return (
      <ActivityDisclosure
        icon={<FileSearchIcon className={ICON_SIZE} />}
        iconTone="running"
        title={title}
        running
        preview={<RunningPreview>{msg("timeline.toolRenderers.searching")}</RunningPreview>}
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      </ActivityDisclosure>
    );
  }

  const { text: outText, isError } = unwrapMcpOutput(item.output);
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    return (
      <ActivityDisclosure
        icon={<FileSearchIcon className={ICON_SIZE} />}
        iconTone="failed"
        title={title}
        failed
        preview={truncatePreview(outText, 80) || msg("timeline.toolRenderers.searchFailed")}
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
        <PayloadBlock label={msg("timeline.toolRenderers.error")} value={outText} failed />
      </ActivityDisclosure>
    );
  }

  const hits = parseSearchHits(msg, outText);
  const preview =
    item.status === "cancelled"
      ? undefined
      : hits
        ? hits.length === 0
          ? msg("timeline.toolRenderers.noHits")
          : msg("counts.hits", { count: hits.length })
        : msg("timeline.toolRenderers.done");

  return (
    <ActivityDisclosure
      icon={<FileSearchIcon className={ICON_SIZE} />}
      iconTone="muted"
      title={title}
      cancelled={item.status === "cancelled"}
      preview={preview}
    >
      {hits && hits.length > 0 ? (
        <ul className="grid gap-2">
          {hits.slice(0, 8).map((hit) => (
            <li key={`${hit.title}\u0000${hit.snippet}`} className="min-w-0">
              <div className="truncate text-og-sm font-medium text-og-fg">{hit.title}</div>
              {hit.snippet ? (
                <div className="mt-0.5 line-clamp-2 text-og-xs text-og-fg-muted">{hit.snippet}</div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      <PayloadBlock label={msg("timeline.toolRenderers.result")} value={outText} />
    </ActivityDisclosure>
  );
}

/* ---- set_session_title / set_other_session_title --------------------------- */

/** Plain tool details read this tool through the shared row model (no raw detail). */
export function SetSessionTitleRenderer(props: ToolRendererProps) {
  return useToolDetails() === "plain" ? (
    <UnreviewedGenericRenderer {...props} />
  ) : (
    <FullSetSessionTitleRenderer {...props} />
  );
}

function FullSetSessionTitleRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const titleArg = typeof args.title === "string" ? args.title.trim() : "";
  const display = toolDisplayName(msg, item.name, item.display);
  const previewTitle = titleArg ? truncatePreview(titleArg, 72) : "";
  const icon = <MessagesSquareIcon className={ICON_SIZE} />;

  if (item.status === "running") {
    return (
      <ActivityDisclosure
        icon={icon}
        iconTone="running"
        title={display}
        running
        preview={
          previewTitle ? (
            <RunningPreview>{previewTitle}</RunningPreview>
          ) : (
            <RunningPreview>{msg("timeline.toolRenderers.settingTitle")}</RunningPreview>
          )
        }
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      </ActivityDisclosure>
    );
  }

  const { text: outText, isError } = unwrapMcpOutput(item.output);
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    return (
      <ActivityDisclosure
        icon={icon}
        iconTone="failed"
        title={display}
        failed
        preview={truncatePreview(outText, 80) || msg("timeline.toolRenderers.renameFailed")}
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
        <PayloadBlock label={msg("timeline.toolRenderers.error")} value={outText} failed />
      </ActivityDisclosure>
    );
  }

  // Prefer the submitted title; fall back to a title field in the tool result.
  let settledTitle = previewTitle;
  if (!settledTitle) {
    const parsed = tryParseJson(outText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fromResult = (parsed as { title?: unknown }).title;
      if (typeof fromResult === "string" && fromResult.trim()) {
        settledTitle = truncatePreview(fromResult.trim(), 72);
      }
    }
  }

  return (
    <ActivityDisclosure
      icon={icon}
      iconTone="muted"
      title={display}
      cancelled={item.status === "cancelled"}
      preview={item.status === "cancelled" ? undefined : settledTitle || undefined}
    >
      <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      {outText ? (
        <PayloadBlock label={msg("timeline.toolRenderers.result")} value={outText} />
      ) : null}
    </ActivityDisclosure>
  );
}

/* ---- company memory propose (docs MCP) ------------------------------------- */

/** Plain tool details read this tool through the shared row model (no raw detail). */
export function MemoryProposeRenderer(props: ToolRendererProps) {
  return useToolDetails() === "plain" ? (
    <UnreviewedGenericRenderer {...props} />
  ) : (
    <FullMemoryProposeRenderer {...props} />
  );
}

function FullMemoryProposeRenderer({ item }: ToolRendererProps) {
  const msg = useOpenGeniText();
  const args = parseToolArgs(item.arguments);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const title = msg("timeline.toolRenderers.proposeMemory");
  const running = item.status === "running";

  if (running) {
    return (
      <ActivityDisclosure
        icon={<BrainCircuitIcon className={ICON_SIZE} />}
        iconTone="running"
        title={title}
        running
        preview={<RunningPreview>{msg("timeline.toolRenderers.proposing")}</RunningPreview>}
      >
        <PayloadBlock label={msg("timeline.toolRenderers.arguments")} value={args} />
      </ActivityDisclosure>
    );
  }

  const { text: outText, isError } = unwrapMcpOutput(item.output);
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    return (
      <ActivityDisclosure
        icon={<BrainCircuitIcon className={ICON_SIZE} />}
        iconTone="failed"
        title={title}
        failed
        preview={truncatePreview(outText, 80) || msg("timeline.toolRenderers.proposeFailed")}
      >
        {text ? <BodyNote>{text}</BodyNote> : null}
        <PayloadBlock label={msg("timeline.toolRenderers.error")} value={outText} failed />
      </ActivityDisclosure>
    );
  }

  return (
    <ActivityDisclosure
      icon={<BrainCircuitIcon className={ICON_SIZE} />}
      iconTone="muted"
      title={title}
      cancelled={item.status === "cancelled"}
      preview={text ? truncatePreview(text, 90) : msg("timeline.toolRenderers.done")}
    >
      {text ? <BodyNote>{text}</BodyNote> : null}
      <PayloadBlock label={msg("timeline.toolRenderers.result")} value={outText} />
    </ActivityDisclosure>
  );
}
