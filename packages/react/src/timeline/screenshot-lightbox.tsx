import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  LoaderCircleIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Dialog } from "radix-ui";
import { containedPortal } from "../ui/portal-container";
import {
  useZoomPan,
  useZoomPanShortcuts,
  ZoomControls,
  ZoomPanSurface,
} from "../components/zoom-pan-image";
import { saveBlob } from "../app/lib/save-blob";
import { cn } from "../lib/cn";
import { isTextEntryTarget } from "../lib/keyboard-targets";
import { ModalLayer } from "../lib/modal-layer";
import { usePortalTokenStyle } from "../lib/use-portal-token-style";
import { useOpenGeniText } from "../messages/runtime";

const DialogContainedPortal = containedPortal(Dialog.Portal);

/* ----------------------------------------------------------------------------
   Screenshot lightbox

   A single, app-level lightbox the computer_call / view_image renderers open by
   `src`. Built on Radix Dialog so it is focus-trapped, ESC-closable, and
   scroll-locked — fixing the v1 mockup's broken expand (an absolutely-positioned
   <img> that overflowed its row). The image is centered, constrained to the
   viewport (`max-w/max-h` + `object-contain`), and sits on a dimmed backdrop.

   Consumers render `<LightboxProvider>` once near the timeline; renderers call
   `useLightbox().open(src)`.
   -------------------------------------------------------------------------- */

/**
 * Reads a link that works now. The links to stored images are signed and run
 * out within minutes, long before the page showing them closes. `refresh`
 * asks for a new one, because the last one didn't load.
 */
export type LightboxImageLink = (options: { refresh: boolean }) => Promise<string>;

type LightboxController = {
  open: (
    src: string,
    caption?: string,
    source?: HTMLElement | null,
    label?: string,
    downloadFilename?: string,
    controlLabels?: LightboxControlLabels,
    releaseSource?: () => void,
    link?: LightboxImageLink,
  ) => void;
};

export type LightboxControlLabels = {
  download?: string | undefined;
  close?: string | undefined;
  previous?: string | undefined;
  next?: string | undefined;
  zoomIn?: string | undefined;
  zoomOut?: string | undefined;
  fit?: string | undefined;
};

const LightboxContext = createContext<LightboxController | null>(null);

/** One image the open lightbox can page to, resolved only when it is shown. */
export type LightboxGalleryImage = {
  src: string;
  caption?: string | undefined;
  label?: string | undefined;
  /** Replaces `src` once it has run out. */
  link?: LightboxImageLink | undefined;
  /** Releases a source owned by this load, such as an object URL. */
  release?: (() => void) | undefined;
};

export type LightboxGalleryEntry = {
  /** Whether this entry currently resolves to an image; defaults to yes. */
  isImage?: (() => Promise<boolean>) | undefined;
  load: () => Promise<LightboxGalleryImage | null>;
};

type RegisteredGalleryEntry = {
  element: HTMLElement;
  entry: { current: LightboxGalleryEntry };
};

type LightboxGalleryRegistry = {
  register: (item: RegisteredGalleryEntry) => () => void;
};

const LightboxGalleryContext = createContext<LightboxGalleryRegistry | null>(null);

/** Images in one timeline page together; elsewhere the whole document does. */
const GALLERY_ROOT_SELECTOR = "[data-og-timeline-scroller]";

/**
 * Parts of an open lightbox a click acts on instead of closing it: its buttons
 * and links, the zoom controls, and the zoom surface, which closes on its own
 * when a click misses the image.
 */
const LIGHTBOX_INTERACTIVE_SELECTOR = "a, button, [data-zoom-controls], [data-zoom-pan-surface]";

/** True for a press on the lightbox's empty space or caption: anything but its controls and image. */
function isLightboxBackdrop(target: EventTarget | null, content: Element): boolean {
  return (
    target instanceof Element &&
    content.contains(target) &&
    !target.closest(LIGHTBOX_INTERACTIVE_SELECTOR)
  );
}

/**
 * The open lightbox covers the whole window, so in a desktop shell (Electron)
 * no part of it may move the window. Painting over a drag area does not cancel
 * it; only an explicit no-drag does. Without it, draggable title bars underneath,
 * such as the session header, keep capturing presses through the lightbox, which
 * swallowed the lower half of the close button and the backdrop beside it.
 * Browsers ignore this property.
 */
const NO_WINDOW_DRAG = "[-webkit-app-region:no-drag] [app-region:no-drag]";

/** The lightbox's round buttons: visible hover and press feedback over the dark backdrop. */
const ROUND_BUTTON = cn(
  "inline-flex items-center justify-center rounded-full",
  "border border-white/15 bg-black/60 text-white/70 backdrop-blur",
  "transition-colors hover:border-white/30 hover:bg-white/15 hover:text-white",
  "active:border-white/40 active:bg-white/25 active:text-white",
  "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/50",
);

/**
 * Adds the element's image to the lightbox gallery so an open lightbox can page
 * to it with the arrow controls, in document order. The entry is resolved only
 * when it is shown, so deferred images that never scrolled into view still page.
 * A lightbox opened from inside the element starts at this entry.
 */
export function useLightboxGalleryItem(
  ref: RefObject<HTMLElement | null>,
  entry: LightboxGalleryEntry | null,
): void {
  const registry = useContext(LightboxGalleryContext);
  const latest = useRef(entry);
  latest.current = entry;
  const enabled = entry !== null;
  useEffect(() => {
    const element = ref.current;
    if (!registry || !element || !enabled) return;
    return registry.register({
      element,
      entry: latest as { current: LightboxGalleryEntry },
    });
  }, [registry, ref, enabled]);
}

/** Open the app-level screenshot lightbox. No-op outside a `LightboxProvider`. */
export function useLightbox(): LightboxController {
  return useContext(LightboxContext) ?? NOOP;
}

/**
 * The lightbox controller when one is mounted, or `null` outside a
 * `LightboxProvider`. Lets a media primitive degrade to a non-interactive image
 * (rather than a dead "Expand" button that announces an action it cannot do).
 */
export function useLightboxOptional(): LightboxController | null {
  return useContext(LightboxContext);
}

const NOOP: LightboxController = { open: () => {} };

/** @internal Owns one optional retained lightbox source and releases it exactly once. */
export function createLightboxSourceOwner() {
  let releaseCurrent: (() => void) | null = null;
  return {
    replace(release?: (() => void) | undefined) {
      const previous = releaseCurrent;
      releaseCurrent = release ?? null;
      previous?.();
    },
    release() {
      const release = releaseCurrent;
      releaseCurrent = null;
      release?.();
    },
  };
}

/**
 * The app-level screenshot lightbox. Render once near the timeline; renderers
 * call `useLightbox().open(src)`.
 *
 * Idempotent by design: when an ancestor `LightboxProvider` already exists (e.g.
 * a `MessageTimeline` mounted inside an app that already wraps its shell), this
 * one becomes a pass-through and does NOT mount a second focus-trapping Dialog.
 * That keeps `MessageTimeline` self-sufficient (it owns its own provider) while
 * composing cleanly when nested.
 */
export function LightboxProvider({ children }: { children: ReactNode }) {
  const ancestor = useContext(LightboxContext);
  if (ancestor) {
    return <>{children}</>;
  }
  return <LightboxRoot>{children}</LightboxRoot>;
}

type OpenLightboxImage = {
  /** The opening or paging that showed this image, so late answers never reach the next one. */
  id: number;
  src: string;
  caption?: string;
  label: string;
  downloadFilename?: string;
  controlLabels?: LightboxControlLabels;
  link?: LightboxImageLink;
  /** Set once the first link didn't load. */
  renewed?: { attempt: number; src?: string; state: "loading" | "shown" | "failed" };
};

function LightboxRoot({ children }: { children: ReactNode }) {
  const t = useOpenGeniText();
  const [state, setState] = useState<OpenLightboxImage | null>(null);
  const [tokenSource, setTokenSource] = useState<HTMLElement | null>(null);
  const sourceOwner = useMemo(() => createLightboxSourceOwner(), []);
  const portalStyle = usePortalTokenStyle(tokenSource);
  const entries = useRef(new Set<RegisteredGalleryEntry>());
  const [gallery, setGallery] = useState<{
    items: RegisteredGalleryEntry[];
    index: number;
  } | null>(null);
  // Fences stale gallery discovery and navigation after a newer open or step.
  const generation = useRef(0);
  // Whether the press that ends in a click began on the backdrop, so a drag that
  // starts on the image or a control and is released beside it never closes.
  const pressedBackdrop = useRef(false);
  // Each image opens fitted; paging to the next one starts fitted again.
  const zoom = useZoomPan(state?.src ?? "");
  const renewed = state?.renewed;
  const shownSrc = renewed?.src ?? state?.src ?? "";
  useZoomPanShortcuts(zoom, state !== null);

  const registry = useMemo<LightboxGalleryRegistry>(
    () => ({
      register(item) {
        entries.current.add(item);
        return () => {
          entries.current.delete(item);
        };
      },
    }),
    [],
  );

  const releaseCurrentSource = useCallback(() => {
    sourceOwner.release();
  }, [sourceOwner]);

  // Unmount also fences in-flight discovery and paging, so a load that settles
  // afterwards releases its own source instead of handing it to a dead owner.
  useEffect(
    () => () => {
      generation.current++;
      releaseCurrentSource();
    },
    [releaseCurrentSource],
  );

  const discoverGallery = useCallback((source: HTMLElement, token: number) => {
    const root = source.closest(GALLERY_ROOT_SELECTOR) ?? source.ownerDocument.body;
    const candidates = [...entries.current]
      .filter((item) => item.element.isConnected && root.contains(item.element))
      .sort((a, b) =>
        a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      );
    // The innermost entry holding the clicked image comes last in document order.
    const current = candidates.filter((item) => item.element.contains(source)).pop();
    if (!current) return;
    void Promise.all(
      candidates.map((item) =>
        item === current
          ? Promise.resolve(true)
          : (item.entry.current.isImage?.() ?? Promise.resolve(true)).catch(() => false),
      ),
    ).then((images) => {
      if (generation.current !== token) return;
      const items = candidates.filter((_, index) => images[index]);
      if (items.length > 1) setGallery({ items, index: items.indexOf(current) });
    });
  }, []);

  const open = useCallback(
    (
      src: string,
      caption?: string,
      source?: HTMLElement | null,
      label = t("timeline.screenshotLightbox.screenshot"),
      downloadFilename?: string,
      controlLabels?: LightboxControlLabels,
      releaseSource?: () => void,
      link?: LightboxImageLink,
    ) => {
      const token = ++generation.current;
      sourceOwner.replace(releaseSource);
      setTokenSource(source ?? null);
      setGallery(null);
      setState({
        id: token,
        src,
        label,
        ...(caption ? { caption } : {}),
        ...(downloadFilename ? { downloadFilename } : {}),
        ...(controlLabels ? { controlLabels } : {}),
        ...(link ? { link } : {}),
      });
      if (source) discoverGallery(source, token);
    },
    [sourceOwner, discoverGallery, t],
  );

  const close = useCallback(() => {
    generation.current++;
    releaseCurrentSource();
    setState(null);
    setTokenSource(null);
    setGallery(null);
  }, [releaseCurrentSource]);

  const step = useCallback(
    (delta: 1 | -1) => {
      if (!gallery) return;
      const token = ++generation.current;
      const count = gallery.items.length;
      void (async () => {
        // Skip entries that no longer resolve, but never loop past the start.
        for (let offset = 1; offset < count; offset++) {
          const index = (((gallery.index + delta * offset) % count) + count) % count;
          const image = await gallery.items[index]!.entry.current.load().catch(() => null);
          if (generation.current !== token) {
            image?.release?.();
            return;
          }
          if (!image) continue;
          sourceOwner.replace(image.release);
          setGallery({ items: gallery.items, index });
          setState((previous) =>
            previous
              ? {
                  id: token,
                  src: image.src,
                  label: image.label ?? previous.label,
                  ...(image.caption ? { caption: image.caption } : {}),
                  ...(previous.controlLabels ? { controlLabels: previous.controlLabels } : {}),
                  ...(image.link ? { link: image.link } : {}),
                }
              : previous,
          );
          return;
        }
      })();
    },
    [gallery, sourceOwner],
  );

  /** Loads the open image again, with a new link when it has one. */
  const reload = () => {
    if (!state) return;
    const { id, link, src } = state;
    const attempt = (state.renewed?.attempt ?? 0) + 1;
    const settle = (next: Omit<NonNullable<OpenLightboxImage["renewed"]>, "attempt">) =>
      setState((current) =>
        current?.id === id ? { ...current, renewed: { ...next, attempt } } : current,
      );
    if (!link) {
      settle({ src, state: "shown" });
      return;
    }
    settle({ state: "loading" });
    link({ refresh: true }).then(
      (fresh) => settle({ src: fresh, state: "shown" }),
      () => settle({ state: "failed" }),
    );
  };

  const onImageError = () => {
    if (!state) return;
    const { id } = state;
    // A link that ran out is replaced once without a word; after that the person decides.
    if (state.link && !state.renewed) {
      reload();
      return;
    }
    // The image can still fail while the closed viewer fades out; that must not open it again.
    setState((current) =>
      current?.id === id
        ? { ...current, renewed: { attempt: 0, ...current.renewed, state: "failed" } }
        : current,
    );
  };

  const galleryOpen = state !== null && gallery !== null;
  useEffect(() => {
    if (!galleryOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      // Arrow keys typed into a field move its caret; they never page images.
      if (isTextEntryTarget(event.target)) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        step(event.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [galleryOpen, step]);

  const controller = useMemo<LightboxController>(() => ({ open }), [open]);

  return (
    <LightboxContext.Provider value={controller}>
      <LightboxGalleryContext.Provider value={registry}>{children}</LightboxGalleryContext.Provider>
      <Dialog.Root open={state !== null} onOpenChange={(next) => !next && close()}>
        <AnimatePresence>
          {state !== null ? (
            <DialogContainedPortal forceMount>
              <ModalLayer asChild forceMount>
                <motion.div
                  initial={{ backgroundColor: "rgba(0, 0, 0, 0)", "--og-lightbox-blur": "0px" }}
                  animate={{
                    backgroundColor: "rgba(0, 0, 0, 0.9)",
                    "--og-lightbox-blur": "var(--blur-md, 12px)",
                  }}
                  exit={{ backgroundColor: "rgba(0, 0, 0, 0)", "--og-lightbox-blur": "0px" }}
                  transition={{ duration: 0.15 }}
                  className={cn(
                    "og-root fixed inset-0 z-50 before:pointer-events-none before:absolute before:inset-0 before:backdrop-blur-(--og-lightbox-blur)",
                    NO_WINDOW_DRAG,
                  )}
                  style={portalStyle}
                >
                  <Dialog.Content
                    asChild
                    forceMount
                    data-window-layer
                    aria-label={state.label}
                    onOpenAutoFocus={(event) => event.preventDefault()}
                  >
                    <motion.div
                      initial={{ opacity: 0, scale: 0.98 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.98 }}
                      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                      // Content fills the overlay, so Radix's own click-outside
                      // can never see a backdrop click — every click lands on
                      // Content. So Content dismisses itself: a press that begins and
                      // ends on its empty space or caption (the padding, the figure's
                      // gutters, the gaps around the zoom controls) closes it. The image
                      // area closes on its own when a click misses the image.
                      onPointerDown={(event) => {
                        pressedBackdrop.current = isLightboxBackdrop(
                          event.target,
                          event.currentTarget,
                        );
                      }}
                      onClick={(event) => {
                        const pressed = pressedBackdrop.current;
                        pressedBackdrop.current = false;
                        // Selecting caption text is a drag across the backdrop; keep it open.
                        const selection = event.currentTarget.ownerDocument.getSelection();
                        if (
                          pressed &&
                          (!selection || selection.isCollapsed) &&
                          isLightboxBackdrop(event.target, event.currentTarget)
                        ) {
                          close();
                        }
                      }}
                      className={cn(
                        "og-root fixed inset-0 z-50 flex items-center justify-center p-6 sm:p-12",
                        NO_WINDOW_DRAG,
                      )}
                      style={portalStyle}
                    >
                      <Dialog.Title className="sr-only">{state.label}</Dialog.Title>
                      <Dialog.Description className="sr-only">
                        {state.caption ??
                          t("timeline.screenshotLightbox.expandedLowercase", {
                            lowerCase: state.label.toLowerCase(),
                          })}
                      </Dialog.Description>
                      {gallery ? (
                        <LightboxStepButton
                          direction="previous"
                          label={
                            state.controlLabels?.previous ??
                            t("timeline.screenshotLightbox.previousImage")
                          }
                          onClick={() => step(-1)}
                        />
                      ) : null}
                      {/* The image fills the window and zooms and pans in place;
                      its caption, zoom controls and position sit below it. */}
                      <figure
                        className={cn(
                          "m-0 flex size-full min-h-0 flex-col items-center gap-3",
                          gallery && "px-12 sm:px-16",
                        )}
                      >
                        <div className="relative min-h-0 w-full flex-1">
                          {/* A plain <img>: this SDK is framework-agnostic, with no host Image component. */}
                          {renewed?.state === "failed" ? (
                            <div
                              role="alert"
                              className="flex size-full flex-col items-center justify-center gap-4 text-center text-og-base text-white/80"
                            >
                              {t("timeline.screenshotLightbox.couldntLoad")}
                              <button
                                type="button"
                                onClick={reload}
                                className={cn(ROUND_BUTTON, "h-9 px-4 text-og-sm")}
                              >
                                {t("retryButton.tryAgain")}
                              </button>
                            </div>
                          ) : renewed?.state === "loading" ? (
                            <LoaderCircleIcon
                              aria-hidden="true"
                              className="absolute inset-0 m-auto size-6 animate-og-spin text-white/55"
                            />
                          ) : (
                            <ZoomPanSurface
                              key={`${state.id}:${renewed?.attempt ?? 0}`}
                              controller={zoom}
                              src={shownSrc}
                              alt={state.caption ?? state.label}
                              onBackdropClick={close}
                              onError={onImageError}
                              imageClassName="rounded-og-md border border-white/10 shadow-og-lg"
                            />
                          )}
                        </div>
                        <ZoomControls
                          controller={zoom}
                          labels={{
                            zoomIn:
                              state.controlLabels?.zoomIn ??
                              t("timeline.screenshotLightbox.zoomIn"),
                            zoomOut:
                              state.controlLabels?.zoomOut ??
                              t("timeline.screenshotLightbox.zoomOut"),
                            fit: state.controlLabels?.fit ?? t("timeline.screenshotLightbox.fit"),
                          }}
                          className="rounded-full border border-white/15 bg-black/60 px-1 text-white/70 backdrop-blur"
                          buttonClassName="rounded-full text-white/70 hover:bg-white/10 hover:text-white disabled:text-white/30"
                        />
                        {gallery ? (
                          <figcaption className="flex max-w-2xl flex-col items-center gap-1 text-center font-og-mono text-og-xs">
                            {state.caption ? (
                              <span className="text-white/55">{state.caption}</span>
                            ) : null}
                            <span className="tabular-nums text-white/35" aria-live="polite">
                              {gallery.index + 1}{" "}
                              {t("timeline.screenshotLightbox.ofLength", {
                                length: gallery.items.length,
                              })}
                            </span>
                          </figcaption>
                        ) : state.caption ? (
                          <figcaption className="max-w-2xl text-center font-og-mono text-og-xs text-white/55">
                            {state.caption}
                          </figcaption>
                        ) : (
                          <figcaption className="font-og-mono text-og-xs uppercase tracking-[0.1em] text-white/35">
                            {t("timeline.screenshotLightbox.escOrClickOutsideTo")}
                          </figcaption>
                        )}
                      </figure>
                      <ScreenshotLightboxControls
                        key={`controls:${state.id}:${renewed?.attempt ?? 0}`}
                        src={shownSrc}
                        link={state.link}
                        downloadFilename={state.downloadFilename}
                        controlLabels={state.controlLabels}
                      />
                      {gallery ? (
                        <LightboxStepButton
                          direction="next"
                          label={
                            state.controlLabels?.next ?? t("timeline.screenshotLightbox.nextImage")
                          }
                          onClick={() => step(1)}
                        />
                      ) : null}
                    </motion.div>
                  </Dialog.Content>
                </motion.div>
              </ModalLayer>
            </DialogContainedPortal>
          ) : null}
        </AnimatePresence>
      </Dialog.Root>
    </LightboxContext.Provider>
  );
}

/** Pages the open lightbox to the neighboring gallery image, wrapping around. */
function LightboxStepButton({
  direction,
  label,
  onClick,
}: {
  direction: "previous" | "next";
  label: string;
  onClick: () => void;
}) {
  const Icon = direction === "previous" ? ChevronLeftIcon : ChevronRightIcon;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={cn(
        ROUND_BUTTON,
        "absolute top-1/2 z-10 size-11 -translate-y-1/2",
        direction === "previous" ? "left-3 sm:left-6" : "right-3 sm:right-6",
      )}
    >
      <Icon className="size-5" />
    </button>
  );
}

/**
 * Saves a stored image as a file. Storage is another origin, where a browser
 * opens a linked image instead of saving it, so the bytes are read first. They
 * never come from the browser's cache: the thumbnail's copy was read without
 * permission for the page to use its bytes. Storage that doesn't give that
 * permission shows the image in a new tab, so the app stays open.
 */
async function downloadImage(link: LightboxImageLink, filename: string): Promise<void> {
  for (const refresh of [false, true]) {
    const url = await link({ refresh });
    const response = await fetch(url, { cache: "no-store" }).catch(() => null);
    if (!response) {
      if (!navigator.onLine) break;
      window.open(url, "_blank", "noopener");
      return;
    }
    if (response.ok) return saveBlob(await response.blob(), filename);
  }
  throw new Error("The image could not be downloaded.");
}

/** @internal Exact controls rendered by an open screenshot lightbox. */
export function ScreenshotLightboxControls({
  src,
  link,
  downloadFilename,
  controlLabels,
}: {
  src: string;
  link?: LightboxImageLink | undefined;
  downloadFilename?: string | undefined;
  controlLabels?: LightboxControlLabels | undefined;
}) {
  const t = useOpenGeniText();
  const [download, setDownload] = useState<"idle" | "starting" | "failed">("idle");
  // The image can stay open long after its link ran out, so a download reads the link first.
  const startDownload = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!link || !downloadFilename) return;
    event.preventDefault();
    if (download === "starting") return;
    setDownload("starting");
    downloadImage(link, downloadFilename).then(
      () => setDownload("idle"),
      () => setDownload("failed"),
    );
  };
  return (
    <div
      data-lightbox-controls
      className="absolute right-3 top-3 z-10 flex items-center gap-2 sm:right-6 sm:top-6"
    >
      {download === "failed" ? (
        <span role="alert" className="text-og-sm text-white/80">
          {t("timeline.screenshotLightbox.couldntDownload")}
        </span>
      ) : null}
      {downloadFilename ? (
        <a
          href={src}
          download={downloadFilename}
          onClick={startDownload}
          aria-busy={download === "starting" || undefined}
          className={cn(ROUND_BUTTON, "size-9")}
          aria-label={
            controlLabels?.download ??
            t("timeline.screenshotLightbox.downloadDownloadfilename", { downloadFilename })
          }
        >
          <DownloadIcon className="size-4" />
        </a>
      ) : null}
      <Dialog.Close
        className={cn(ROUND_BUTTON, "size-9")}
        aria-label={controlLabels?.close ?? t("timeline.screenshotLightbox.close")}
      >
        <XIcon className="size-4" />
      </Dialog.Close>
    </div>
  );
}
