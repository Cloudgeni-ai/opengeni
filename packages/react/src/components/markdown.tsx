import {
  Children,
  createContext,
  useContext,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type ExtraProps,
  type UrlTransform,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import { PanelsTopLeftIcon } from "lucide-react";
import { ActivityDisclosure } from "../timeline/shared";
import { cn } from "../lib/cn";
import { isStripePaymentLink, useShowPurchasePrompts } from "../lib/purchase-presentation";
import { tableElementToTsv } from "../lib/clipboard";
import { prefersReducedMotion } from "../lib/motion";
import { MOTION_INSPECT_SCALE } from "../lib/motion-inspect";
import { CopyButton } from "./copy-button";
import { InteractiveAnswer } from "./interactive-answer";
import { INTERACTIVE_ANSWER_FENCE, trailingOpenFence } from "../interactive-answer-model";
import { PreviewLoading } from "./preview-loading";
import type { observeMarkdownTableLayout } from "./markdown-table-layout";
import { remarkSoftLineBreaks } from "./remark-soft-line-breaks";
import { remarkWrittenListNumbers } from "./remark-written-list-numbers";
import { rehypeInlineFlow } from "./rehype-inline-flow";
import { rehypeSecretRefs } from "./rehype-secret-refs";
import { mayContainSecretReference, SecretRefChip } from "./secret-ref-chip";
import { useSecretsUi } from "../secrets-ui";
import { softenStreamingMarkdown } from "./soften-streaming-markdown";
import { createStreamReveal, rehypeStreamReveal, type StreamReveal } from "./stream-reveal";
import { TooltipProvider } from "./tooltip";
import { searchMatchOffset, type TimelineSearchTarget } from "./timeline-search";
import {
  parseOpenGeniLink,
  parseSandboxLink,
  parseRetainedFileReference,
  isReservedOpenGeniLink,
  openGeniLinkScheme,
  type OpenGeniLinkTarget,
} from "@opengeni/sdk";
import {
  chainLinkRenderers,
  chainLinkResolvers,
  useOpenGeniLinkRenderer,
  useOpenGeniLinkResolver,
  type OpenGeniLinkRenderer,
  type OpenGeniLinkResolver,
} from "./open-geni-links";
import {
  rehypeStandaloneLinks,
  STANDALONE_LINK_ATTRIBUTE,
  STANDALONE_LINK_PROPERTY,
} from "./rehype-standalone-links";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { prepareMathMarkdown } from "../markdown-math";
import { useMathPlugins } from "./markdown-math-loader";
import { useArtifactLinkTarget } from "./artifact-link-scope";
import { LazyPart } from "./lazy-part";
import { displayImageSrc } from "../lib/content-hosting";
import { useAppLinks } from "../lib/app-links";
import { appLinkPath } from "../lib/app-link-path";
import { stableLabels } from "../lib/stable-label";

/**
 * The default renderer for chat message bodies in {@link MessageTimeline}.
 *
 * Agent (and user) messages arrive as GitHub-flavored markdown. This turns the
 * raw text into styled HTML using `react-markdown` + `remark-gfm`, themed to the
 * package's `og-*` design tokens so it reads as one cohesive dark surface — no
 * stock Tailwind colors leak in.
 *
 * It re-parses when the display text or a parsing option changes. A body
 * that is still arriving (an unterminated `**`, a half-open code fence, a table
 * mid-row) renders as best-effort markdown and resolves cleanly as the rest of
 * the tokens land. Consumers who want a different renderer can still pass
 * `renderMessageText` to `MessageTimeline` to override this entirely.
 */
export type MarkdownInteractiveBlock = { kind: "html" | "site"; content: string };
const InteractiveContext = createContext<{
  source: string;
  streaming?: boolean | undefined;
  render?: (block: MarkdownInteractiveBlock) => ReactNode;
  renderImage?: (image: { src: string; alt: string }) => ReactNode;
  suppressImages?: boolean;
}>({ source: "" });

export type MarkdownProps = {
  /** Resolve a retained-file reference to the host's authenticated artifact page. */
  artifactHref?: ((artifactId: string) => string) | undefined;
  /** Reveals a bounded source excerpt; closing Find retains it until explicit restore. */
  searchTarget?: TimelineSearchTarget | null | undefined;
  renderImage?: ((image: { src: string; alt: string }) => ReactNode) | undefined;
  /** Show alt text without loading image URLs (e.g. in search previews). */
  suppressImages?: boolean | undefined;
  /** Host opt-in for assistant-authored interactive fences. */
  renderInteractiveBlock?: ((block: MarkdownInteractiveBlock) => ReactNode) | undefined;
  children: string;
  className?: string | undefined;
  /**
   * Render a single newline inside prose as a line break (`<br>`), the way chat
   * apps show messages; CommonMark otherwise folds it into a space. Chat message
   * bodies enable this. Leave it off for documents and other authored Markdown.
   * Code (fenced and inline), lists, tables, and blank-line paragraphs are
   * unaffected either way.
   */
  softLineBreaks?: boolean | undefined;
  /**
   * While true, newly arrived source fades in through tip ink (`.og-stream-ink`):
   * an age window over each append batch — fast streams keep a large soft band,
   * slow streams a tight tip. Paint-only: the DOM always holds the full truthful
   * text. Once streaming ends and trailing ink settles, the body re-renders as
   * plain markdown with a short local settle breath (no page-wide view
   * transition — that blinked the whole document).
   */
  streaming?: boolean | undefined;
  /**
   * Open a session-local file link in the host's Files surface. The path is the
   * exact decoded `sandbox:` payload; `line`, when present, is 1-based.
   */
  onSandboxFile?: ((path: string, line?: number) => void | Promise<void>) | undefined;
  /**
   * Resolve Opengeni object links (`artifact:`, `sandbox:`, editable
   * artifacts, Sites) to a host URL or action. Asked before any
   * {@link OpenGeniLinkProvider} above this body; `artifactHref` and
   * `onSandboxFile` still win for their own kinds.
   */
  resolveLink?: OpenGeniLinkResolver | undefined;
  /**
   * Draw the host's own links (its scheme, in-app paths, web URLs), and
   * optionally Opengeni object links (with `target` and `resolution` set),
   * instead of the default link. Asked before any `renderLink` on an
   * {@link OpenGeniLinkProvider} above this body. A link that is the only
   * content of its paragraph or list item arrives with `standalone: true`, and
   * that paragraph renders as a block so the host may return block content.
   */
  renderLink?: OpenGeniLinkRenderer | undefined;
};

/** Exact target path plus optional 1-based line from a markdown href. */
export type SandboxFileLocation = {
  path: string;
  line: number | null;
};

/* --- element renderers (themed to og-* tokens) ------------------------------ */

/** A task-list checkbox. It says whether the task is done, since it has no label of its own. */
function TaskCheckbox(props: ComponentPropsWithoutRef<"input">) {
  const t = useOpenGeniText();
  return (
    <input
      {...props}
      type="checkbox"
      disabled
      aria-label={t(props.checked ? "markdown.taskDone" : "markdown.taskToDo")}
      className="mr-2 size-3.5 translate-y-[2px] cursor-default accent-og-accent align-baseline"
    />
  );
}

const baseComponents: Components = {
  h1: ({ children, ...props }) => (
    <h1
      className="mt-5 mb-2.5 text-xl font-semibold tracking-tight text-og-fg first:mt-0"
      {...props}
    >
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2 className="mt-5 mb-2 text-lg font-semibold tracking-tight text-og-fg first:mt-0" {...props}>
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3
      className="mt-4 mb-1.5 text-og-md font-semibold tracking-tight text-og-fg first:mt-0"
      {...props}
    >
      {children}
    </h3>
  ),
  h4: ({ children, ...props }) => (
    <h4
      className="mt-4 mb-1.5 text-og-sm font-semibold uppercase tracking-[0.04em] text-og-fg first:mt-0"
      {...props}
    >
      {children}
    </h4>
  ),
  p: ({ children, ...props }) => (
    <p className="my-2.5 leading-7 first:mt-0 last:mb-0" {...props}>
      {children}
    </p>
  ),
  strong: ({ children, ...props }) => (
    <strong className="font-semibold text-og-fg" {...props}>
      {children}
    </strong>
  ),
  em: ({ children, ...props }) => (
    <em className="italic" {...props}>
      {children}
    </em>
  ),
  ul: ({ children, ...props }) => (
    <ul
      className="my-2.5 ml-5 flex list-disc flex-col gap-1 marker:text-og-fg-subtle first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol
      className="my-2.5 ml-5 flex list-decimal flex-col gap-1 marker:text-og-fg-subtle first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </ol>
  ),
  // GFM task-list items carry a leading checkbox <input>; `list-none` + a
  // negative margin pull the checkbox back to the bullet column so it aligns
  // with the text.
  li: ({ children, ...props }) => (
    <li
      className="leading-7 marker:text-og-fg-subtle [&>ul]:my-1 [&>ol]:my-1 [&:has(>input)]:list-none [&:has(>input)]:-ml-5"
      {...props}
    >
      {children}
    </li>
  ),
  input: ({ type, ...props }) =>
    type === "checkbox" ? <TaskCheckbox {...props} /> : <input type={type} {...props} />,
  blockquote: ({ children, ...props }) => (
    <blockquote
      className="my-3 border-l-2 border-og-border-strong pl-3.5 text-og-fg-muted [&>p]:my-1.5 first:mt-0 last:mb-0"
      {...props}
    >
      {children}
    </blockquote>
  ),
  hr: (props) => <hr className="my-4 border-0 border-t border-og-border" {...props} />,
  // Inline `code` vs fenced code blocks. react-markdown v10 no longer passes an
  // `inline` flag; a fenced block is a <code> whose parent is <pre> (styled by
  // the `pre` renderer), so a `code` reaching here is treated as inline.
  code: ({ children, className: _className, ...props }) => (
    <code
      className="rounded-og-xs bg-og-surface-2 px-1 py-0.5 font-og-mono text-og-sm text-og-fg"
      {...props}
    >
      {children}
    </code>
  ),
  // Fenced code — quiet mono block (no card / no nested vertical scroll).
  pre: InteractiveCodeBlock,
  // Tables stay unboxed (hairline rules); hover reveals a TSV copy control.
  table: ({ children, ...props }) => <MarkdownTable {...props}>{children}</MarkdownTable>,
  thead: ({ children, ...props }) => <thead {...props}>{children}</thead>,
  th: ({ children, ...props }) => (
    <th
      className="border-b border-og-border px-0 py-1.5 pr-4 text-left font-medium text-og-fg first:pl-0"
      {...props}
    >
      {children}
    </th>
  ),
  td: ({ children, ...props }) => (
    <td
      className="border-b border-og-border/70 px-0 py-1.5 pr-4 align-top text-og-fg-muted"
      {...props}
    >
      {children}
    </td>
  ),
  img: MarkdownImage,
};

const MARKDOWN_LINK_CLASS = "break-words font-medium og-link";
// Inline text sits in compact chrome (card headers, labels): a long sign-in
// URL must wrap anywhere so it never widens the card.
const INLINE_MARKDOWN_LINK_CLASS = "font-medium og-link [overflow-wrap:anywhere]";

// Keep renderer component types stable: rebuilding them remounts paragraphs,
// destroys native selections, and resets embedded media on host updates.
const MarkdownLinkContext = createContext<
  Pick<MarkdownProps, "onSandboxFile" | "artifactHref" | "resolveLink" | "renderLink"> & {
    /** Links sit in an {@link InlineMarkdown} run. */
    inline?: boolean;
  }
>({});

const UNAVAILABLE_LABEL = (
  t: OpenGeniText,
): Record<Exclude<OpenGeniLinkTarget["kind"], "sandbox-file">, string> => ({
  file: t("markdown.thisFileNeedsAWorkspace"),
  "editable-artifact": t("markdown.thisArtifactNeedsAWorkspace"),
  site: t("markdown.thisSiteNeedsAWorkspace"),
  session: t("markdown.thisChatNeedsAWorkspace"),
  meeting: t("markdown.thisMeetingNeedsAWorkspace"),
});

function linkActionTitle(t: OpenGeniText, target: OpenGeniLinkTarget): string {
  if (target.kind === "sandbox-file") {
    return target.line !== null
      ? t("markdown.openPathAtLineLine", { path: target.path, line: target.line })
      : t("markdown.openPath", { path: target.path });
  }
  if (target.kind === "session") return t("markdown.openChat");
  if (target.kind === "meeting") return t("markdown.openMeeting");
  return target.kind === "file"
    ? t("markdown.openFile")
    : target.kind === "site"
      ? t("markdown.openSite")
      : t("markdown.openArtifact");
}

/** A `rehypeSecretRefs` placeholder becomes a chip; every other span passes through. */
function MarkdownSpan({
  node: _node,
  children,
  ...props
}: ComponentPropsWithoutRef<"span"> & ExtraProps) {
  const raw = (props as Record<string, unknown>)["data-og-secret-ref"];
  if (typeof raw === "string") return <MarkdownSecretRef raw={raw}>{children}</MarkdownSecretRef>;
  return <span {...props}>{children}</span>;
}

function MarkdownSecretRef({ raw, children }: { raw: string; children?: ReactNode }) {
  const ui = useSecretsUi();
  const token = ui?.tokenize(raw).find((candidate) => candidate.type === "reference");
  if (!token || token.type !== "reference") return <>{children}</>;
  return <SecretRefChip reference={token.reference} />;
}

// Module-level so react-markdown keeps stable component identities across
// renders; renderers that need host text read it through the hook.
/**
 * Open an in-app link in this view on a plain left click; ⌘/Ctrl/Shift/Alt and
 * middle clicks keep the browser's (or desktop shell's) own handling of the href.
 */
function openOnPlainClick(open: () => void) {
  return (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    open();
  };
}

const markdownComponents: Components = {
  ...baseComponents,
  span: MarkdownSpan,
  p: ({ children, node, ...props }) => {
    // Retained images and host-drawn standalone links may be block content.
    const containsBlock = node?.children.some(
      (child) =>
        child.type === "element" &&
        ((child.tagName === "img" &&
          typeof child.properties.src === "string" &&
          retainedImageId(child.properties.src)) ||
          (child.tagName === "a" && child.properties[STANDALONE_LINK_PROPERTY] !== undefined)),
    );
    const Tag = containsBlock ? "div" : "p";
    return (
      <Tag className="my-2.5 leading-7 first:mt-0 last:mb-0" {...props}>
        {children}
      </Tag>
    );
  },
  a: ({ children, href, ...linkProps }) => {
    const t = useOpenGeniText();
    const showPurchasePrompts = useShowPurchasePrompts();
    const { onSandboxFile, artifactHref, resolveLink, renderLink, inline } =
      useContext(MarkdownLinkContext);
    const linkClass = inline ? INLINE_MARKDOWN_LINK_CLASS : MARKDOWN_LINK_CLASS;
    const inherited = useOpenGeniLinkResolver();
    const appLinks = useAppLinks();
    const { [STANDALONE_LINK_ATTRIBUTE]: standaloneMarker, ...props } =
      linkProps as typeof linkProps & Record<typeof STANDALONE_LINK_ATTRIBUTE, unknown>;
    const parsed = parseOpenGeniLink(href);
    const resolved = useArtifactLinkTarget(parsed);
    if (!showPurchasePrompts && isStripePaymentLink(href)) return null;
    if (resolved.pending) return <span aria-busy="true">{children}</span>;
    // A definite answer: deleted, or hidden from this person, which the server
    // doesn't tell apart. Asking again can't help, so there is no link.
    if ((resolved.error as { status?: unknown } | null)?.status === 404)
      return (
        <span data-og-link-unavailable="file">
          {children} <span className="text-og-fg-muted">{t("markdown.artifactGone")}</span>
        </span>
      );
    if (resolved.error) {
      return (
        <ActionMarkdownLink
          className={linkClass}
          title={t("markdown.openArtifact")}
          onOpen={resolved.retry}
        >
          {children}
        </ActionMarkdownLink>
      );
    }
    const target = resolved.target;
    if (target) {
      // Explicit per-kind props keep their historical precedence.
      const fileHref =
        target.kind === "file" &&
        parsed?.kind === "file" &&
        parsed.workspaceId === null &&
        artifactHref
          ? artifactHref(target.fileId)
          : "";
      const resolution =
        fileHref && defaultUrlTransform(fileHref)
          ? { href: fileHref }
          : target.kind === "sandbox-file" && onSandboxFile
            ? { open: () => onSandboxFile(target.path, target.line ?? undefined) }
            : chainLinkResolvers(resolveLink, inherited)?.(target);
      // The host may draw the object itself (a chip or card), knowing what it
      // names and how it would open; undefined keeps the drawing below.
      if (href && renderLink) {
        const drawn = renderLink({
          href,
          children,
          standalone: standaloneMarker !== undefined,
          target,
          resolution: resolution ?? null,
        });
        if (drawn !== undefined) return <>{drawn}</>;
      }
      const destination = resolution?.href ? defaultUrlTransform(resolution.href) : "";
      const navigate = resolution?.href ? resolution.open : undefined;
      if (destination && navigate) {
        // An in-app page: a plain click stays in this view; modified clicks
        // keep the browser's own handling of the href (see openOnPlainClick).
        return (
          <a
            className={MARKDOWN_LINK_CLASS}
            href={destination}
            onClick={openOnPlainClick(navigate)}
          >
            {children}
          </a>
        );
      }
      if (destination) {
        return (
          <a className={linkClass} href={destination} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        );
      }
      if (resolution?.open) {
        return (
          <ActionMarkdownLink
            className={linkClass}
            title={linkActionTitle(t, target)}
            onOpen={resolution.open}
          >
            {children}
          </ActionMarkdownLink>
        );
      }
      if (target.kind === "sandbox-file") {
        return (
          <span
            className="break-words font-medium text-og-fg-subtle underline decoration-dotted underline-offset-2"
            aria-disabled="true"
            title={t("markdown.thisSandboxFileRequiresA")}
          >
            {children}
          </span>
        );
      }
      // Never navigate: a console path resolves against the host origin and 404s.
      // A chat or meeting reference's text is its title, which reads fine on its own.
      if (target.kind === "session" || target.kind === "meeting") {
        return (
          <span title={UNAVAILABLE_LABEL(t)[target.kind]} data-og-link-unavailable={target.kind}>
            {children}
          </span>
        );
      }
      return (
        <span title={UNAVAILABLE_LABEL(t)[target.kind]} data-og-link-unavailable={target.kind}>
          {children} {t("markdown.artifactUnavailable")}
        </span>
      );
    }
    if (!isReservedOpenGeniLink(href) && href && renderLink) {
      const drawn = renderLink({ href, children, standalone: standaloneMarker !== undefined });
      if (drawn !== undefined) return <>{drawn}</>;
    }
    // The URL transform keeps every authored href for the host renderer, so
    // the default link sanitizes here.
    const safeHref = href ? defaultUrlTransform(href) : "";
    if (isReservedOpenGeniLink(href) || !safeHref) {
      return (
        <span
          className="break-words text-og-fg-subtle"
          aria-disabled="true"
          title={
            isSandboxHref(href)
              ? t("markdown.thisSandboxFileReferenceIs")
              : t("markdown.thisLinkIsUnavailable")
          }
        >
          {children} {t("markdown.linkUnavailable")}
        </span>
      );
    }
    // A link to one of this app's workspace pages or chats opens in place,
    // like the app's own links.
    const appPath =
      appLinks && typeof window !== "undefined" ? appLinkPath(safeHref, window.location) : null;
    return (
      <a
        className={linkClass}
        target="_blank"
        rel="noreferrer noopener"
        href={safeHref}
        {...props}
        {...(appPath ? { onClick: openOnPlainClick(() => appLinks?.open(appPath)) } : {})}
      >
        {children}
      </a>
    );
  },
};

function ActionMarkdownLink({
  className,
  title,
  onOpen,
  children,
}: {
  className: string;
  title: string;
  onOpen: () => void | Promise<void>;
  children: ReactNode;
}) {
  const t = useOpenGeniText();
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  return (
    <button
      type="button"
      className={cn(
        className,
        "inline-flex min-h-7 cursor-pointer items-center aria-disabled:cursor-wait aria-disabled:opacity-70 pointer-coarse:min-h-11",
      )}
      // Not `disabled`: disabling the focused control drops focus to the page,
      // so a host viewer could not return focus to the link that opened it.
      aria-disabled={state === "loading" || undefined}
      aria-busy={state === "loading"}
      title={state === "error" ? t("markdown.couldnTOpenThisFile") : title}
      onClick={() => {
        if (state === "loading") return;
        setState("loading");
        void Promise.resolve()
          .then(onOpen)
          .then(
            () => setState("idle"),
            () => setState("error"),
          );
      }}
    >
      {stableLabels([
        ...(Array.isArray(children) ? children : [children]),
        state === "loading" ? " (opening…)" : state === "error" ? " (retry)" : null,
      ])}
    </button>
  );
}

function isSandboxHref(href: string | undefined): boolean {
  return openGeniLinkScheme(href) === "sandbox";
}

/**
 * Parse an Opengeni `sandbox:` application href (plus the historical bare
 * `/workspace/...` form). The decoded path is intentionally opaque here:
 * target selection, path policy, and filesystem authority belong to the
 * session-aware host and its FileSystem boundary.
 */
export function sandboxFileLocationFromHref(href: string | undefined): SandboxFileLocation | null {
  return parseSandboxLink(href);
}

/** Return the exact decoded path for a supported sandbox-link href. */
export function sandboxFilePathFromHref(href: string | undefined): string | null {
  return sandboxFileLocationFromHref(href)?.path ?? null;
}

export function retainedImageId(src: string): string | null {
  return parseRetainedFileReference(src);
}
function MarkdownImage({ src, alt }: ComponentPropsWithoutRef<"img">) {
  const t = useOpenGeniText();
  const { renderImage, suppressImages } = useContext(InteractiveContext);
  if (suppressImages)
    return (
      <span data-og-image-placeholder="">
        {alt || t("markdown.image")} {t("markdown.previewUnavailable")}
      </span>
    );
  if (!src) return <span>{alt ?? t("markdown.imageUnavailable")}</span>;
  if (retainedImageId(src))
    return renderImage ? (
      <LazyPart>{renderImage({ src, alt: alt ?? "" })}</LazyPart>
    ) : (
      <span>
        {alt || t("markdown.image")} {t("markdown.previewUnavailable")}
      </span>
    );
  return (
    <img
      src={displayImageSrc(src)}
      alt={alt ?? ""}
      loading="lazy"
      className="my-3 max-w-full rounded-og-md"
    />
  );
}

// Link hrefs stay as authored: Opengeni object links and host renderers need
// the exact destination, and the `a` renderer sanitizes the default link.
const markdownUrlTransform: UrlTransform = (url, key, node) =>
  (key === "href" && node.tagName === "a") ||
  (key === "src" && node.tagName === "img" && retainedImageId(url))
    ? url
    : defaultUrlTransform(url);

/** How long after the stream ends the reveal pipeline stays for trailing animations. */
/** Trailing ink window after stream end — keep ≥ {@link INK_FADE_MS}. */
const REVEAL_LINGER_MS = 480 * MOTION_INSPECT_SCALE;
/** Keep in sync with `--og-duration-markdown-crystallize` / view-transition CSS. */
const MARKDOWN_SETTLE_MS = 480 * MOTION_INSPECT_SCALE;

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(nodeText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return nodeText(node.props.children);
  }
  return "";
}

function fenceLanguage(children: ReactNode): string | null {
  let found: string | null = null;
  Children.forEach(children, (child) => {
    if (found || !isValidElement<{ className?: string }>(child)) {
      return;
    }
    const match = /language-([a-zA-Z0-9_+-]+)/.exec(child.props.className ?? "");
    if (match?.[1]) {
      found = match[1];
    }
  });
  return found;
}

/** Whether a fenced code node's closing fence has arrived in the message source. */
function fenceIsClosed(node: ExtraProps["node"], source: string): boolean {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  const original =
    start !== undefined && end !== undefined && end <= source.length
      ? source.slice(start, end)
      : "";
  const lines = original.trimEnd().split("\n");
  const opening = lines[0]?.match(/^ {0,3}([\x60]{3,}|~{3,})/);
  const closing = lines
    .at(-1)
    ?.replace(/^\s*(?:>\s*)+/, "")
    .trim();
  return Boolean(
    opening &&
    lines.length > 1 &&
    closing &&
    closing.length >= opening[1]!.length &&
    [...closing].every((c) => c === opening[1]![0]),
  );
}

function InteractiveCodeBlock({ children, node }: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const t = useOpenGeniText();
  const { source, render, streaming } = useContext(InteractiveContext);
  const language = fenceLanguage(children);
  if (language === INTERACTIVE_ANSWER_FENCE) {
    // Drawn by the package itself: no scripts, so no host opt-in is needed.
    // Whether it is still open is read from the message as written: node
    // offsets point into the parsed copy, which softening and math rewrite.
    const body = nodeText(children).replace(/\n$/, "");
    const tail = source.includes(INTERACTIVE_ANSWER_FENCE) ? trailingOpenFence(source) : null;
    const open = tail !== null && tail.trimEnd() === body.trimEnd();
    const state = !open ? "complete" : streaming ? "streaming" : "incomplete";
    return (
      <InteractiveAnswer
        source={body}
        state={state}
        renderSource={() => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>}
      />
    );
  }
  if (render && (language === "opengeni-html" || language === "opengeni-site")) {
    if (!fenceIsClosed(node, source)) {
      return (
        <div role="status" aria-live="polite" aria-busy={streaming === true} className="my-3">
          {streaming ? (
            <PreviewLoading />
          ) : (
            <ActivityDisclosure
              icon={<PanelsTopLeftIcon aria-hidden className="size-3.5" />}
              title={t("markdown.previewIncomplete")}
              running={false}
              expandable={false}
              preview={t("markdown.generationStoppedBeforeThePreview")}
            />
          )}
        </div>
      );
    }
    return (
      <LazyPart>
        {render({
          kind: language === "opengeni-html" ? "html" : "site",
          content: nodeText(children).replace(/\n$/, ""),
        })}
      </LazyPart>
    );
  }
  return <MarkdownCodeBlock>{children}</MarkdownCodeBlock>;
}

function MarkdownCodeBlock({ children }: { children?: ReactNode }) {
  const t = useOpenGeniText();
  const code = nodeText(children).replace(/\n$/, "");
  const language = fenceLanguage(children);
  // mt-only (no mb / last:mb-0): next sibling streaming in used to flip a
  // previous block's bottom margin on and yank tip-follow. Copy is overlay-only.
  // Fixed leading + overflow-x:auto with stable block chrome so wide ASCII lines
  // don't pop a scrollbar gutters mid-stream (another tip bob).
  // On touch the label and copy button are always shown, so they sit beside
  // the code (which scrolls in the space left) instead of on top of it.
  return (
    <div className="group/copy relative mt-3 first:mt-0 pointer-coarse:flex pointer-coarse:items-start pointer-coarse:rounded-og-md pointer-coarse:bg-og-surface-1/70">
      <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-1 pointer-coarse:static pointer-coarse:order-last pointer-coarse:shrink-0 pointer-coarse:py-0 pointer-coarse:pr-0.5">
        {language ? (
          <span className="rounded-og-md px-1 py-0.5 font-og-mono text-[10px] uppercase tracking-wide text-og-fg-subtle/80 opacity-0 transition-opacity group-hover/copy:opacity-100 pointer-coarse:opacity-70">
            {language}
          </span>
        ) : null}
        <div className="pointer-events-auto">
          <CopyButton text={code} label={t("markdown.copyCode")} reveal="group-hover" />
        </div>
      </div>
      <pre
        tabIndex={0}
        className="overflow-x-auto overflow-y-hidden rounded-og-md bg-og-surface-1/70 px-3 py-2.5 font-og-mono text-og-sm leading-5 text-og-fg-muted [scrollbar-gutter:stable] pointer-coarse:min-w-0 pointer-coarse:flex-1 pointer-coarse:bg-transparent [&>code]:block [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:leading-5 [&>code]:text-inherit"
      >
        {children}
      </pre>
    </div>
  );
}

function MarkdownTable({ children, className, ...props }: ComponentPropsWithoutRef<"table">) {
  const t = useOpenGeniText();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const layoutRef = useRef<ReturnType<typeof observeMarkdownTableLayout>>(undefined);
  useEffect(() => {
    const wrapper = wrapperRef.current;
    const table = tableRef.current;
    if (!wrapper?.closest("[data-og-wide-table-message]") || !table) return;
    let disposed = false;
    // Ordinary tables remain usable even if this optional layout chunk fails.
    void import("./markdown-table-layout")
      .then(({ observeMarkdownTableLayout }) => {
        if (!disposed) layoutRef.current = observeMarkdownTableLayout(wrapper, table);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      layoutRef.current?.disconnect();
      layoutRef.current = undefined;
    };
  }, []);
  // ReactMarkdown recreates table children even when only later prose changes.
  // Remeasure genuine content changes without collapsing the expanded wrapper
  // between cleanup and the asynchronous observer-module import on each update.
  useEffect(() => {
    layoutRef.current?.measure();
  }, [children]);
  return (
    // Touch shows the copy action permanently at full touch size, so it sits
    // under the table there instead of covering the right-aligned header.
    <div
      ref={wrapperRef}
      data-og-table=""
      className="group/copy relative mt-3 max-w-full first:mt-0 pointer-coarse:pb-11"
    >
      <div className="pointer-events-none absolute top-0 right-0 z-10 pointer-coarse:top-auto pointer-coarse:bottom-0">
        <div className="pointer-events-auto">
          <CopyButton
            text={() => tableElementToTsv(tableRef.current)}
            label={t("markdown.copyTable")}
            reveal="group-hover"
          />
        </div>
      </div>
      <div className="overflow-x-auto" tabIndex={0}>
        <table
          ref={tableRef}
          className={cn(
            // Leading `&` only: a trailing one (`tr:last-child>&`) under the scoped
            // selector list needs `:is()`, which bundlers warn about for older targets.
            "w-full min-w-0 border-collapse text-og-base [&_tr:last-child>td]:border-b-0",
            className,
          )}
          {...props}
        >
          {children}
        </table>
      </div>
    </div>
  );
}

type RemarkPlugins = NonNullable<Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]>;
// Structural plugin types (see remark-soft-line-breaks.ts) need one cast at the seam.
const REMARK_PLUGINS = [remarkGfm, remarkWrittenListNumbers] as unknown as RemarkPlugins;
const SOFT_LINE_BREAK_REMARK_PLUGINS = [
  remarkGfm,
  remarkWrittenListNumbers,
  remarkSoftLineBreaks,
] as unknown as RemarkPlugins;

// Link navigation and host preview callbacks live in context, below the
// parser. Keep the parsed tree when only those callbacks (or shell state)
// change. Context still reaches the individual link and preview components.
const MarkdownContent = memo(function MarkdownContent({
  text,
  softLineBreaks,
  mathPlugins,
  annotateStandaloneLinks,
  tokenize,
  reveal,
  revealTime,
}: {
  text: string;
  softLineBreaks: boolean;
  mathPlugins: ReturnType<typeof useMathPlugins>;
  annotateStandaloneLinks: boolean;
  tokenize: NonNullable<ReturnType<typeof useSecretsUi>>["tokenize"] | undefined;
  reveal: StreamReveal | null;
  revealTime: number;
}) {
  const baseRemarkPlugins = softLineBreaks ? SOFT_LINE_BREAK_REMARK_PLUGINS : REMARK_PLUGINS;
  const remarkPlugins = mathPlugins
    ? ([...baseRemarkPlugins, mathPlugins.remarkMathPlugin] as unknown as RemarkPlugins)
    : baseRemarkPlugins;
  const rehypePlugins = [
    ...(annotateStandaloneLinks ? [rehypeStandaloneLinks] : []),
    ...(tokenize ? [[rehypeSecretRefs, { tokenize }]] : []),
    ...(reveal ? [[rehypeStreamReveal, { reveal, now: revealTime }]] : []),
    ...(mathPlugins ? [mathPlugins.rehypeKatexPlugin] : []),
  ] as unknown as Parameters<typeof ReactMarkdown>[0]["rehypePlugins"];
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={markdownComponents}
      urlTransform={markdownUrlTransform}
    >
      {text}
    </ReactMarkdown>
  );
});

function MarkdownImpl({
  children,
  artifactHref,
  className,
  softLineBreaks = false,
  streaming = false,
  onSandboxFile,
  renderInteractiveBlock,
  renderImage,
  resolveLink,
  renderLink,
  suppressImages,
}: MarkdownProps) {
  // Tip-ink engine for THIS body: created on the first streaming render, kept
  // through a short linger after the stream ends (so the last age window can
  // finish), then dropped so settled bodies pay zero cost. Observing during
  // render is idempotent per text length — StrictMode double-renders are safe.
  const revealRef = useRef<StreamReveal | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [settling, setSettling] = useState(false);
  const hadRevealRef = useRef(false);
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();

  // Local settle breath only — View Transitions with `::view-transition-*(*)`
  // were fading the document root and felt like a full-page blink / focus loss
  // right as a turn ended (just before the next user message in the seed loop).
  const crystallize = (mutate: () => void) => {
    mutate();
    setSettling(true);
    bump();
    return setTimeout(() => setSettling(false), MARKDOWN_SETTLE_MS);
  };
  if (streaming && revealRef.current === null && !prefersReducedMotion()) {
    revealRef.current = createStreamReveal();
  }
  const reveal = revealRef.current;
  if (reveal !== null && streaming) {
    reveal.observe(children, now);
  }
  if (reveal !== null) {
    hadRevealRef.current = true;
  }
  const revealActive = reveal !== null && (streaming || reveal.hasActive(now));
  const secretsUi = useSecretsUi();
  const inheritedRenderer = useOpenGeniLinkRenderer();
  const linkRenderer = useMemo(
    () => chainLinkRenderers(renderLink, inheritedRenderer) ?? undefined,
    [renderLink, inheritedRenderer],
  );
  // Secret references become chip placeholders before the ink split, so a
  // reference is never cut into ink spans. Without a host tokenizer, or when
  // the text names no reference, the pipeline is unchanged.
  const tokenize =
    secretsUi && mayContainSecretReference(children) ? secretsUi.tokenize : undefined;

  // Drop tip ink after trailing age windows finish. Same commit crystallizes:
  // ink spans → final plain markdown (soften off) + a short local settle breath.
  useEffect(() => {
    if (streaming || revealRef.current === null) {
      return;
    }
    let clearSettle: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      const shouldSettle = hadRevealRef.current && !prefersReducedMotion();
      if (shouldSettle) {
        hadRevealRef.current = false;
      }
      if (shouldSettle) {
        clearSettle = crystallize(() => {
          revealRef.current = null;
        });
      } else {
        revealRef.current = null;
        bump();
      }
    }, REVEAL_LINGER_MS);
    return () => {
      clearTimeout(timer);
      if (clearSettle !== undefined) {
        clearTimeout(clearSettle);
      }
    };
  }, [streaming]);

  // No-reveal path (stream ended before any ink batch): soften already dropped
  // with `streaming`; keep the same local settle breath.
  const wasStreamingRef = useRef(streaming);
  useEffect(() => {
    const ended = wasStreamingRef.current && !streaming;
    wasStreamingRef.current = streaming;
    if (!ended || revealRef.current !== null || prefersReducedMotion()) {
      return;
    }
    setSettling(true);
    const timer = setTimeout(() => setSettling(false), MARKDOWN_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [streaming]);

  // Soften unfinished markers for DISPLAY while the reveal pipeline is alive
  // (stream + linger) — not only while `streaming` — so task lists / tables /
  // fences don't snap to final GFM one commit before the crystallize morph.
  // Reveal identity still tracks the true source (`children`).
  const parseText = streaming || revealActive ? softenStreamingMarkdown(children) : children;
  // Math typesets once its renderer has loaded (on the first message that has math);
  // KaTeX runs last so it reads math text whole, whatever earlier plugins did.
  const math = useMemo(() => prepareMathMarkdown(parseText), [parseText]);
  const mathPlugins = useMathPlugins(math.hasMath);
  const linkContext = useMemo(
    () => ({ onSandboxFile, artifactHref, resolveLink, renderLink: linkRenderer }),
    [onSandboxFile, artifactHref, resolveLink, linkRenderer],
  );

  const interactiveContext = useMemo(
    () => ({
      source: children,
      streaming,
      ...(renderInteractiveBlock ? { render: renderInteractiveBlock } : {}),
      ...(renderImage ? { renderImage } : {}),
      ...(suppressImages ? { suppressImages } : {}),
    }),
    [children, streaming, renderInteractiveBlock, renderImage, suppressImages],
  );

  // `min-w-0` lets the prose shrink inside flex parents (message bubbles) so
  // long links and code blocks wrap/scroll instead of forcing overflow.
  return (
    <MarkdownLinkContext.Provider value={linkContext}>
      <InteractiveContext.Provider value={interactiveContext}>
        <TooltipProvider delayDuration={400}>
          <div
            ref={bodyRef}
            className={cn(
              "og-markdown-body min-w-0 break-words",
              settling && "og-markdown-settle",
              className,
            )}
          >
            <MarkdownContent
              text={mathPlugins ? math.text : parseText}
              softLineBreaks={softLineBreaks}
              mathPlugins={mathPlugins}
              annotateStandaloneLinks={linkRenderer !== undefined}
              tokenize={tokenize}
              reveal={revealActive ? reveal : null}
              revealTime={revealActive ? now : 0}
            />
          </div>
        </TooltipProvider>
      </InteractiveContext.Provider>
    </MarkdownLinkContext.Provider>
  );
}

// Phrasing content only, so a run fits inside a heading, label or paragraph.
const INLINE_MARKDOWN_ELEMENTS = ["a", "br", "code", "del", "em", "span", "strong"];

const inlineMarkdownComponents: Components = {
  a: markdownComponents.a!,
  // Code follows the surrounding text size (help text and options are smaller).
  code: ({ children, className: _className, node: _node, ...props }) => (
    <code
      className="rounded-og-xs bg-og-surface-2 px-1 py-0.5 font-og-mono text-[0.9em] text-og-fg"
      {...props}
    >
      {children}
    </code>
  ),
  em: baseComponents.em!,
  span: MarkdownSpan,
  strong: baseComponents.strong!,
};

const INLINE_FLOW_BREAK = [[rehypeInlineFlow, { separator: "break" }]];
const INLINE_FLOW_SPACE = [[rehypeInlineFlow, { separator: "space" }]];

/**
 * Short agent-written text inside host chrome (question prompts, help text,
 * option descriptions) with the chat renderer's inline Markdown: links
 * (including `artifact:` and app-relative links, resolved by the nearest
 * {@link OpenGeniLinkProvider}), emphasis, inline code and secret
 * references, under the same link safety rules as chat bodies. It renders
 * no wrapper of its own: block structure flows into one inline run, broken
 * at paragraph and line boundaries, or joined by spaces with `singleLine`.
 */
export const InlineMarkdown = memo(function InlineMarkdown({
  children,
  singleLine = false,
}: {
  children: string;
  /** Fold line and paragraph breaks into spaces (truncated one-line chrome). */
  singleLine?: boolean | undefined;
}) {
  const secretsUi = useSecretsUi();
  const renderLink = useOpenGeniLinkRenderer() ?? undefined;
  const linkContext = useMemo(() => ({ renderLink, inline: true }), [renderLink]);
  const rehypePlugins = [
    ...(singleLine ? INLINE_FLOW_SPACE : INLINE_FLOW_BREAK),
    ...(secretsUi && mayContainSecretReference(children)
      ? [[rehypeSecretRefs, { tokenize: secretsUi.tokenize }]]
      : []),
  ] as unknown as NonNullable<Parameters<typeof ReactMarkdown>[0]["rehypePlugins"]>;
  return (
    <MarkdownLinkContext.Provider value={linkContext}>
      <ReactMarkdown
        remarkPlugins={singleLine ? REMARK_PLUGINS : SOFT_LINE_BREAK_REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={inlineMarkdownComponents}
        urlTransform={markdownUrlTransform}
        allowedElements={INLINE_MARKDOWN_ELEMENTS}
        unwrapDisallowed
      >
        {children}
      </ReactMarkdown>
    </MarkdownLinkContext.Provider>
  );
});

/** Memoized so streaming re-renders of the parent don't re-parse settled bodies. */
export const Markdown = memo(function SearchableMarkdown(props: MarkdownProps) {
  const t = useOpenGeniText();
  const [retained, setRetained] = useState<{ text: string; target: TimelineSearchTarget } | null>(
    null,
  );
  if (
    props.searchTarget &&
    (retained?.target !== props.searchTarget || retained.text !== props.children)
  ) {
    setRetained({ text: props.children, target: props.searchTarget });
  }
  // Closing Find only removes the highlight. Retain the source window so a huge
  // formatted message cannot replace it and unexpectedly move the reading point.
  const target = props.searchTarget ?? (retained?.text === props.children ? retained.target : null);
  if (!target) return <MarkdownImpl {...props} />;
  const offset = searchMatchOffset(props.children, target);
  if (offset < 0)
    return props.searchTarget ? (
      <div role="status">{t("markdown.thisMatchIsNoLonger")}</div>
    ) : (
      <MarkdownImpl {...props} />
    );
  // Bound mounted text even for multi-megabyte messages. Do not split a UTF-16 pair
  // at excerpt edges; the selected range itself is validated against the source.
  let start = Math.max(0, offset - 240);
  let end = Math.min(props.children.length, offset + target.query.length + 240);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(props.children[start]!)) start--;
  if (end < props.children.length && /[\uDC00-\uDFFF]/.test(props.children[end]!)) end++;
  const MatchTag = props.searchTarget ? "mark" : "span";
  return (
    <div className={cn("og-markdown-body min-w-0 break-words", props.className)}>
      <div data-og-annotation-chrome="" className="text-xs opacity-70">
        {t("markdown.matchInMessageSourceExcerpt")}
        <button
          type="button"
          disabled={!!props.searchTarget}
          title={props.searchTarget ? t("markdown.closeFindToShowThe") : undefined}
          className="ml-2 inline-flex min-h-7 items-center rounded-og-sm px-1.5 text-og-xs font-medium text-og-fg-muted outline-hidden hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/45 pointer-coarse:min-h-11 disabled:opacity-50"
          onClick={() => setRetained(null)}
        >
          {t("markdown.showFormattedMessage")}
        </button>
      </div>
      <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {start > 0 ? "…" : ""}
        {props.children.slice(start, offset)}
        <MatchTag
          data-og-search-occurrence={target.occurrence ?? 0}
          data-og-search-sequence={target.sequence}
          data-og-search-query={target.query}
          data-og-search-offset={offset}
        >
          {props.children.slice(offset, offset + target.query.length)}
        </MatchTag>
        {props.children.slice(offset + target.query.length, end)}
        {end < props.children.length ? "…" : ""}
      </div>
    </div>
  );
});
