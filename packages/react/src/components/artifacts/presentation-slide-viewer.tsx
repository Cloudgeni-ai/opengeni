import {
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent as ReactUIEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { PresentationSlideCanvas } from "./presentation-editor/slide-canvas";
import { presentationViewFromProjection } from "./presentation-editor/projection-view";
import {
  type PresentationProjectionElement,
  type PresentationEditorProjection,
  type PresentationSlideProjection,
} from "./presentation-editor/types";

/** Space around a slide, in CSS pixels; two of them part slides during a swipe. */
export const SLIDE_VIEWER_MARGIN = 12;
/** Space under a slide for the counter. */
export const SLIDE_VIEWER_COUNTER_SPACE = 36;
/** Slides painted on each side of the one shown, so a swipe never meets a blank page. */
const PAINTED_NEIGHBOURS = 1;

type Size = Readonly<{ width: number; height: number }>;

/** The largest box of the slide's shape that fits the room, never below zero. */
export function fitSlide(room: Size, slideSize: Size): Size {
  const width = Math.max(0, room.width);
  const height = Math.max(0, room.height);
  if (width === 0 || height === 0 || slideSize.width <= 0 || slideSize.height <= 0)
    return { width: 0, height: 0 };
  const scale = Math.min(width / slideSize.width, height / slideSize.height);
  return {
    width: Math.floor(slideSize.width * scale),
    height: Math.floor(slideSize.height * scale),
  };
}

/** The room a page leaves its slide: the page less its margins and the counter's space. */
export function slideRoom(page: Size): Size {
  return {
    width: page.width - 2 * SLIDE_VIEWER_MARGIN,
    height: page.height - SLIDE_VIEWER_MARGIN - SLIDE_VIEWER_COUNTER_SPACE,
  };
}

/** The slide a pager scrolled to `scrollLeft` shows (the nearest page), in range. */
export function slideIndexAt(scrollLeft: number, pageWidth: number, count: number): number {
  if (count <= 0 || pageWidth <= 0) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(scrollLeft / pageWidth)));
}

/** The slide an arrow key or Home/End moves to, or null for other keys. */
export function slideIndexFromKey(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight" || key === "PageDown") return Math.min(count - 1, index + 1);
  if (key === "ArrowLeft" || key === "PageUp") return Math.max(0, index - 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

function elementText(element: PresentationProjectionElement): string[] {
  switch (element.kind) {
    case "shape":
      return [element.text];
    case "table":
      return element.rows.flatMap((row) => row.map((cell) => cell?.text ?? ""));
    case "group":
      return element.children.flatMap(elementText);
    case "chart":
      return [element.title ?? ""];
    case "image":
      return [element.alt ?? ""];
    default:
      return [];
  }
}

/** A slide's words, for a screen reader: its canvas shows them only as pixels. */
export function slideText(slide: PresentationSlideProjection | undefined): string {
  if (!slide) return "";
  return slide.elements
    .flatMap(elementText)
    .map((text) => text.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join(". ");
}

/**
 * A presentation to look through on a phone: one slide at a time, fitted to the
 * screen in either orientation, swiped sideways (the browser's own paged
 * scrolling, so it follows the finger and settles on a slide), with a quiet
 * "3 / 12" under it. Read-only; the editor stays the web's view.
 */
export function PresentationSlideViewer({
  projection,
  title,
  className,
}: {
  projection: PresentationEditorProjection;
  title?: string | undefined;
  className?: string | undefined;
}) {
  const t = useOpenGeniText();
  const view = useMemo(() => presentationViewFromProjection(projection), [projection]);
  // A slide's words for a screen reader, worked out once per deck.
  const texts = useMemo(
    () => new Map(projection.slides.map((slide) => [slide.id, slideText(slide)])),
    [projection],
  );
  const slides = view.presentation.slides.items;
  const slideSize = view.presentation.slideSize;
  const count = slides.length;
  const pagerRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<Size>({ width: 0, height: 0 });
  const [active, setActive] = useState(0);
  const shown = Math.min(active, Math.max(0, count - 1));
  const shownRef = useRef(shown);
  shownRef.current = shown;

  useLayoutEffect(() => {
    const pager = pagerRef.current;
    if (!pager) return;
    const measure = () =>
      setPage((current) =>
        current.width === pager.clientWidth && current.height === pager.clientHeight
          ? current
          : { width: pager.clientWidth, height: pager.clientHeight },
      );
    measure();
    // A turn of the phone resizes the window; the observer catches the rest.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(pager);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // Turning the phone resizes every page; the same slide stays in view.
  useLayoutEffect(() => {
    const pager = pagerRef.current;
    if (pager && page.width > 0) pager.scrollLeft = shownRef.current * page.width;
  }, [page.width]);

  const onScroll = (event: ReactUIEvent<HTMLDivElement>) => {
    const pager = event.currentTarget;
    const next = slideIndexAt(pager.scrollLeft, pager.clientWidth, count);
    setActive((current) => (current === next ? current : next));
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = slideIndexFromKey(event.key, shown, count);
    if (next === null) return;
    event.preventDefault();
    const pager = event.currentTarget;
    pager.scrollTo({ left: next * pager.clientWidth, behavior: "smooth" });
  };

  const box = fitSlide(slideRoom(page), slideSize);
  const slideLabel = (index: number) =>
    t("artifacts.presentationSlideViewer.slideOfCount", { index: index + 1, count });
  return (
    <div
      className={cn("relative h-full min-h-0 w-full bg-og-surface-3/60", className)}
      data-og-presentation-slides
    >
      {count === 0 ? (
        <div className="flex h-full items-center justify-center p-6 text-center text-og-sm text-og-fg-muted">
          {t("artifacts.presentationEditor.thisPresentationHasNoSlides")}
        </div>
      ) : null}
      <div
        ref={pagerRef}
        role="region"
        aria-roledescription={t("artifacts.presentationSlideViewer.carousel")}
        aria-label={title}
        tabIndex={0}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        className={cn(
          "flex h-full w-full snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain outline-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          count === 0 && "hidden",
        )}
        data-og-slide-pager
      >
        {slides.map((slide, index) => (
          <div
            key={slide.id}
            role="group"
            aria-roledescription={t("artifacts.presentationSlideViewer.slide")}
            aria-label={slideLabel(index)}
            aria-hidden={index !== shown || undefined}
            className="flex h-full w-full shrink-0 snap-center snap-always items-center justify-center"
            style={{
              padding: `${SLIDE_VIEWER_MARGIN}px ${SLIDE_VIEWER_MARGIN}px ${SLIDE_VIEWER_COUNTER_SPACE}px`,
            }}
            data-og-slide-index={index}
          >
            <div
              className="shrink-0 overflow-hidden shadow-og-lg"
              style={{ width: box.width, height: box.height, backgroundColor: "#fff" }}
            >
              <span className="sr-only">{texts.get(slide.id) ?? ""}</span>
              {box.width > 0 && Math.abs(index - shown) <= PAINTED_NEIGHBOURS ? (
                <PresentationSlideCanvas slide={slide} slideSize={slideSize} width={box.width} />
              ) : null}
            </div>
          </div>
        ))}
      </div>
      {/* Says which slide is shown after a swipe; the counter below is for the eye. */}
      <span className="sr-only" aria-live="polite" data-og-slide-announcer>
        {count > 1 ? slideLabel(shown) : ""}
      </span>
      {count > 1 ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center text-og-sm tabular-nums text-og-fg-muted"
          style={{ height: SLIDE_VIEWER_COUNTER_SPACE }}
          data-og-slide-counter
        >
          {shown + 1} / {count}
        </div>
      ) : null}
    </div>
  );
}
