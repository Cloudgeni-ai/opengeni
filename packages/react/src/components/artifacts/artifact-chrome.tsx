import { OpenGeniApiError } from "@opengeni/sdk";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ChevronDownIcon,
  FileIcon,
  FilePenLineIcon,
  GalleryHorizontalEndIcon,
  ImageIcon,
  Loader2Icon,
  PanelsTopLeftIcon,
  RotateCcwIcon,
  Table2Icon,
  XIcon,
} from "lucide-react";
import {
  createContext,
  forwardRef,
  useContext,
  useMemo,
  type ReactNode,
  type ComponentPropsWithoutRef,
} from "react";

import { cn } from "../../lib/cn";
import { stableLabels } from "../../lib/stable-label";
import { useOpenGeniText, type OpenGeniText } from "../../messages/runtime";

/**
 * Shared chrome for artifact surfaces: the Opengeni console and embedding hosts
 * render the same header, controls, and load states. Class names use the
 * package theme aliases, so the console's own Tailwind build and the compiled
 * `.og-root` stylesheet resolve them identically.
 */

export type ArtifactKind = "document" | "spreadsheet" | "presentation" | "site" | "image" | "file";

const BUTTON_BASE =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-og-md text-sm font-medium whitespace-nowrap transition-all outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 focus-visible:ring-offset-2 focus-visible:ring-offset-og-bg disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";
const BUTTON_VARIANT = {
  ghost: "hover:bg-og-surface-2 hover:text-og-fg og-dark:hover:bg-og-surface-2/50",
  outline:
    "border bg-og-bg shadow-og-tw-xs hover:bg-og-surface-2 hover:text-og-fg og-dark:border-og-border og-dark:bg-og-surface-2/30 og-dark:hover:bg-og-surface-2/50",
} as const;
const BUTTON_SIZE = {
  sm: "h-8 gap-1.5 rounded-og-md px-3 has-[>svg]:px-2.5",
  icon: "size-9",
  "icon-sm": "size-8",
} as const;

export const ArtifactButton = /* @__PURE__ */ forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<"button"> & {
    variant?: keyof typeof BUTTON_VARIANT;
    size?: keyof typeof BUTTON_SIZE;
  }
>(function ArtifactButton(
  { variant = "ghost", size = "sm", className, type = "button", children, ...props },
  ref,
) {
  return (
    <button
      type={type}
      className={cn(BUTTON_BASE, BUTTON_VARIANT[variant], BUTTON_SIZE[size], className)}
      ref={ref}
      {...props}
    >
      {stableLabels(children)}
    </button>
  );
});

export const ArtifactBadge = /* @__PURE__ */ forwardRef<
  HTMLSpanElement,
  ComponentPropsWithoutRef<"span">
>(function ArtifactBadge({ className, ...props }, ref) {
  return (
    <span
      className={cn(
        "inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-og-border px-2 py-0.5 text-xs font-medium whitespace-nowrap text-og-fg [&>svg]:pointer-events-none [&>svg]:size-3",
        className,
      )}
      ref={ref}
      {...props}
    />
  );
});

export const ArtifactSelect = /* @__PURE__ */ forwardRef<
  HTMLSelectElement,
  ComponentPropsWithoutRef<"select">
>(({ className, children, ...props }, ref) => (
  <span className="relative inline-block max-w-full">
    <select
      ref={ref}
      className={cn(
        "peer h-9 w-full appearance-none rounded-og-md border border-og-border bg-og-bg px-2.5 pr-8 text-sm text-og-fg transition-colors hover:border-og-border-strong focus-visible:border-og-accent focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {children}
    </select>
    <ChevronDownIcon
      aria-hidden="true"
      className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-og-fg-subtle"
    />
  </span>
));
ArtifactSelect.displayName = "ArtifactSelect";

export function artifactKindIcon(kind: ArtifactKind): ReactNode {
  if (kind === "image") return <ImageIcon className="size-4" />;
  if (kind === "file") return <FileIcon className="size-4" />;
  if (kind === "site") return <PanelsTopLeftIcon className="size-4" />;
  if (kind === "document") return <FilePenLineIcon className="size-4" />;
  if (kind === "spreadsheet") return <Table2Icon className="size-4" />;
  return <GalleryHorizontalEndIcon className="size-4" />;
}

export function artifactKindSubtitle(t: OpenGeniText, kind: ArtifactKind): string {
  if (kind === "site") return t("artifacts.artifactChrome.sitePublishedPreview");
  if (kind === "image") return t("artifacts.artifactChrome.imageRetainedFile");
  if (kind === "file") return t("artifacts.artifactChrome.fileRetainedFile");
  return t("artifacts.artifactChrome.uppercaseSliceSharedEditor", {
    upperCase: kind[0]!.toUpperCase(),
    slice: kind.slice(1),
  });
}

type LoadErrorCopy = Readonly<
  Record<
    "unavailable" | "invalid" | "transient",
    {
      title: string;
      message: string;
    }
  >
>;

/**
 * Every user-facing string in the artifact surfaces (inline Site preview, Site
 * frame, viewer header and states). Hosts translate by passing a partial
 * `labels` object; unspecified keys keep the English defaults.
 */
export type ArtifactLabels = Readonly<{
  back: string;
  close: string;
  /** Header title and loading copy until an artifact's title is known. */
  opening: string;
  /** Header title when an artifact cannot be opened. */
  artifact: string;
  startingEditor: string;
  kindSubtitle: (kind: ArtifactKind) => string;
  live: string;
  /** The Live label while a newer version of the Site loads. */
  liveUpdating: string;
  /** The Live label while new versions can't be checked for. */
  liveReconnecting: string;
  /** The Live label while new versions can't be checked for because the device is offline. */
  liveOffline: string;
  reloadSite: string;
  openFullScreen: string;
  editWithAgent: string;
  editShort: string;
  preview: string;
  loadPreview: string;
  loadSitePreview: string;
  siteVersion: string;
  savedVersion: string;
  version: (revision: number) => string;
  openSite: string;
  loadingSite: string;
  siteArchived: string;
  siteUnpublished: string;
  siteReferenceInvalid: string;
  siteLoadFailed: string;
  /** A chat preview's frame could not be loaded. */
  previewLoadFailed: string;
  /** Announced while a chat preview loads. */
  preparingPreview: string;
  retry: string;
  tryAgain: string;
  toolCount: (count: number) => string;
  toolsAvailable: (count: number) => string;
  sourceFileCount: (count: number) => string;
  viewingDisabled: { title: string; message: string };
  editorsMissing: { title: string; message: string };
  siteErrors: LoadErrorCopy;
  editableErrors: LoadErrorCopy;
  reference: (id: string) => string;
}>;

export const DEFAULT_ARTIFACT_LABELS = (t: OpenGeniText): ArtifactLabels =>
  Object.freeze({
    back: t("artifacts.artifactChrome.back"),
    close: t("artifacts.artifactChrome.close"),
    opening: t("artifacts.artifactChrome.openingArtifact"),
    artifact: t("artifacts.artifactChrome.artifact"),
    startingEditor: t("artifacts.artifactChrome.startingTheSecureEditingSession"),
    kindSubtitle: (kind: ArtifactKind) => artifactKindSubtitle(t, kind),
    live: t("artifacts.artifactChrome.live"),
    liveUpdating: t("artifacts.artifactChrome.liveUpdating"),
    liveReconnecting: t("artifacts.artifactChrome.liveReconnecting"),
    liveOffline: t("artifacts.artifactChrome.liveOffline"),
    reloadSite: t("artifacts.artifactChrome.reloadSite"),
    openFullScreen: t("artifacts.artifactChrome.openSiteFullScreen"),
    editWithAgent: t("artifacts.artifactChrome.editWithOpengeni"),
    editShort: t("artifacts.artifactChrome.edit"),
    preview: t("artifacts.artifactChrome.preview"),
    loadPreview: t("artifacts.artifactChrome.loadPreview"),
    loadSitePreview: t("artifacts.artifactChrome.loadSitePreview"),
    siteVersion: t("artifacts.artifactChrome.siteVersion"),
    savedVersion: t("artifacts.artifactChrome.savedVersion"),
    version: (revision: number) => t("artifacts.artifactChrome.versionRevision", { revision }),
    openSite: t("artifacts.artifactChrome.openSite"),
    loadingSite: t("artifacts.artifactChrome.loadingSite"),
    siteArchived: t("artifacts.artifactChrome.thisSiteIsArchived"),
    siteUnpublished: t("artifacts.artifactChrome.thisSiteIsArchivedOr"),
    siteReferenceInvalid: t("artifacts.artifactChrome.thisSiteReferenceIsInvalid"),
    siteLoadFailed: t("artifacts.artifactChrome.couldnTLoadThisSite"),
    previewLoadFailed: t("artifacts.artifactChrome.couldnTLoadThisPreview"),
    preparingPreview: t("previewLoading.preparingPreview"),
    retry: t("artifacts.artifactChrome.retry"),
    tryAgain: t("artifacts.artifactChrome.tryAgain"),
    toolCount: (count: number) => t("counts.tools", { count }),
    toolsAvailable: (count: number) =>
      t("artifacts.artifactChrome.countvalueWorkspaceToolsAvailableTo", { countValue: count }),
    sourceFileCount: (count: number) => t("counts.sourceFiles", { count }),
    viewingDisabled: {
      title: t("artifacts.artifactChrome.artifactViewingIsnTEnabled"),
      message: t("artifacts.artifactChrome.thisAppDoesnTServe"),
    },
    editorsMissing: {
      title: t("artifacts.artifactChrome.thisArtifactCanTOpen"),
      message: t("artifacts.artifactChrome.thisAppHasnTInstalled"),
    },
    siteErrors: {
      unavailable: {
        title: t("artifacts.artifactChrome.thisSiteIsnTAvailable"),
        message: t("artifacts.artifactChrome.itMayHaveBeenRemoved"),
      },
      invalid: {
        title: t("artifacts.artifactChrome.thisSiteLinkIsnT"),
        message: t("artifacts.artifactChrome.checkTheAddressAndOpen"),
      },
      transient: {
        title: t("artifacts.artifactChrome.couldnTLoadThisSite2"),
        message: t("artifacts.artifactChrome.aTemporaryProblemPreventedThis"),
      },
    },
    editableErrors: {
      unavailable: {
        title: t("artifacts.artifactChrome.thisArtifactIsnTAvailable"),
        message: t("artifacts.artifactChrome.itMayHaveBeenRemoved"),
      },
      invalid: {
        title: t("artifacts.artifactChrome.thisArtifactLinkIsnT"),
        message: t("artifacts.artifactChrome.checkTheAddressAndOpen2"),
      },
      transient: {
        title: t("artifacts.artifactChrome.couldNotOpenThisArtifact"),
        message: t("artifacts.artifactChrome.aTemporaryProblemPreventedThis2"),
      },
    },
    reference: (id: string) => t("artifacts.artifactChrome.referenceId", { id }),
  });

// Host overrides only; the defaults come from the active message catalog.
const ArtifactLabelsContext = createContext<Partial<ArtifactLabels>>({});

/** Translate every artifact surface below; nested providers override outer ones. */
export function ArtifactLabelsProvider({
  labels,
  children,
}: {
  labels: Partial<ArtifactLabels> | undefined;
  children: ReactNode;
}) {
  const parent = useContext(ArtifactLabelsContext);
  const value = useMemo(() => (labels ? { ...parent, ...labels } : parent), [labels, parent]);
  return <ArtifactLabelsContext.Provider value={value}>{children}</ArtifactLabelsContext.Provider>;
}

export function useArtifactLabels(): ArtifactLabels {
  const t = useOpenGeniText();
  const overrides = useContext(ArtifactLabelsContext);
  return useMemo(() => ({ ...DEFAULT_ARTIFACT_LABELS(t), ...overrides }), [t, overrides]);
}

/**
 * The words for a Site's live state. Updating means a newer version of the
 * Site is loading; a Site that can't check for versions says Offline when the
 * device has no network, otherwise a neutral Reconnecting.
 */
export function siteLiveStateText(
  labels: Pick<ArtifactLabels, "live" | "liveUpdating" | "liveReconnecting" | "liveOffline">,
  state: "live" | "updating" | "reconnecting" | undefined,
  online: boolean,
): string {
  if (state === "updating") return labels.liveUpdating;
  if (state === "reconnecting") return online ? labels.liveReconnecting : labels.liveOffline;
  return labels.live;
}

/**
 * One artifact header: optional Back, the kind tile, title (or a host-supplied
 * title control), trailing actions, and optional Close. The console dock and
 * embedded viewers share it.
 */
export function ArtifactViewerHeader({
  kind,
  title,
  subtitle,
  titleSlot,
  onBack,
  backLabel,
  actions,
  onClose,
  closeLabel,
}: Readonly<{
  /** `null` while the host does not know the modality yet. */
  kind: ArtifactKind | null;
  title: string;
  subtitle?: string | undefined;
  /** Replaces the title text, for example with a picker. */
  titleSlot?: ReactNode;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  actions?: ReactNode;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
}>) {
  const labels = useArtifactLabels();
  backLabel ??= labels.back;
  closeLabel ??= labels.close;
  return (
    <div
      data-og-artifact-header=""
      className="flex min-h-11 shrink-0 items-center gap-2 border-b border-og-border px-2"
    >
      {onBack ? (
        <ArtifactButton size="icon-sm" aria-label={backLabel} title={backLabel} onClick={onBack}>
          <ArrowLeftIcon className="size-4" />
        </ArtifactButton>
      ) : null}
      <span className="flex size-7 shrink-0 items-center justify-center rounded-og-md bg-og-surface-2 text-og-fg">
        {kind ? artifactKindIcon(kind) : <FileIcon className="size-4" />}
      </span>
      {titleSlot ?? (
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-sm font-medium">{title}</p>
          {(subtitle ?? (kind ? labels.kindSubtitle(kind) : "")) ? (
            <p className="m-0 truncate text-xs text-og-fg-subtle">
              {subtitle ?? (kind ? labels.kindSubtitle(kind) : "")}
            </p>
          ) : null}
        </div>
      )}
      {actions}
      {onClose ? (
        <ArtifactButton
          size="icon-sm"
          className="shrink-0"
          aria-label={closeLabel}
          title={closeLabel}
          onClick={onClose}
        >
          <XIcon className="size-4" />
        </ArtifactButton>
      ) : null}
    </div>
  );
}

export function ArtifactLoading({ label }: { label: string }) {
  return (
    <section
      role="status"
      className="grid h-full min-h-0 flex-1 grid-cols-[minmax(0,1fr)] place-items-center px-4 text-center"
    >
      <div className="max-w-sm rounded-og-lg border border-og-border bg-og-surface-1 p-5 text-sm text-og-fg-muted">
        <Loader2Icon aria-hidden className="mx-auto mb-3 size-5 animate-og-tw-spin text-og-fg" />
        {label}
      </div>
    </section>
  );
}

export function ArtifactProblem({
  view,
  onRetry,
}: {
  view: ArtifactLoadErrorView;
  onRetry?: (() => void) | undefined;
}) {
  const t = useOpenGeniText();
  const labels = useArtifactLabels();
  return (
    <section
      role="alert"
      className="grid h-full min-h-0 flex-1 grid-cols-[minmax(0,1fr)] place-items-center px-4 text-center"
    >
      <div className="w-full max-w-md rounded-og-lg border border-og-border bg-og-surface-1 p-5">
        <AlertTriangleIcon aria-hidden className="mx-auto mb-3 size-5 text-og-status-waiting" />
        <h2 className="m-0 text-base font-semibold">{view.title}</h2>
        <p className="mb-0 mt-2 text-sm leading-5 text-og-fg-muted">
          {artifactLoadErrorMessage(t, view, labels)}
        </p>
        {view.retryable && onRetry ? (
          <div className="mt-4 flex justify-center">
            <ArtifactButton variant="outline" onClick={onRetry}>
              <RotateCcwIcon aria-hidden="true" />
              {labels.tryAgain}
            </ArtifactButton>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export type ArtifactLoadErrorKind = "site" | "editable";

export type ArtifactLoadErrorView = Readonly<{
  title: string;
  message: string;
  retryable: boolean;
  correlationId?: string;
}>;

/** Site/editor load copy. Never surfaces raw Opengeni API status text. */
export function artifactLoadErrorView(
  t: OpenGeniText,
  error: unknown,
  kind: ArtifactLoadErrorKind,
  labels: ArtifactLabels = DEFAULT_ARTIFACT_LABELS(t),
): ArtifactLoadErrorView {
  const copy = kind === "site" ? labels.siteErrors : labels.editableErrors;
  const correlationId = error instanceof OpenGeniApiError ? error.correlationId : undefined;
  const withSupport = (view: {
    title: string;
    message: string;
    retryable: boolean;
  }): ArtifactLoadErrorView => (correlationId ? { ...view, correlationId } : view);
  if (error instanceof OpenGeniApiError) {
    if (error.status === 401 || error.status === 403 || error.status === 404) {
      return withSupport({ ...copy.unavailable, retryable: false });
    }
    if (error.status === 422) return withSupport({ ...copy.invalid, retryable: false });
    return withSupport({ ...copy.transient, retryable: error.retryable });
  }
  return { ...copy.transient, retryable: true };
}

export function artifactLoadErrorMessage(
  t: OpenGeniText,
  view: ArtifactLoadErrorView,
  labels: ArtifactLabels = DEFAULT_ARTIFACT_LABELS(t),
): string {
  return view.correlationId
    ? `${view.message} ${labels.reference(view.correlationId)}`
    : view.message;
}
