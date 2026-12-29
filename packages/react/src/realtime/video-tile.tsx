"use client";

import { SwitchCameraIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";

import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import { usePortalContainer } from "../ui/portal-container";
import {
  nearestVideoTileCorner,
  VIDEO_TILE_DRAG_SLOP,
  videoTileOrigin,
  videoTileSize,
  type VideoTileArea,
  type VideoTileCorner,
} from "./video-tile-layout";

/** Space between the tile and the window's edges. */
const INSET = 16;
/** Room left above the tile for the page's own header. */
const TOP_ROOM = 56;

/** The visible window, without its scrollbars, which would otherwise cover the tile. */
function viewportSize(): { width: number; height: number } {
  const root = document.documentElement;
  return {
    width: root.clientWidth || window.innerWidth,
    height: root.clientHeight || window.innerHeight,
  };
}

function viewportArea(): VideoTileArea {
  const viewport = viewportSize();
  return {
    x: 0,
    y: TOP_ROOM,
    width: viewport.width,
    height: Math.max(0, viewport.height - TOP_ROOM),
  };
}

function trackAspect(track: MediaStreamTrack): number | null {
  const settings = track.getSettings?.() ?? {};
  return settings.width && settings.height ? settings.width / settings.height : null;
}

/**
 * What the caller shares on a call, live, in a rounded tile that floats in a
 * corner of the window, like a phone's self-view. Drag it to another corner;
 * a tap does nothing. Its X stops sharing (the same as the call bar's button)
 * and, for a camera that can face both ways, a button switches cameras.
 */
export function RealtimeVideoTile(props: {
  track: MediaStreamTrack;
  kind: "camera" | "screen";
  onStop(): void;
  /** Switch between the front and back camera; absent where there is one camera. */
  onFlip?: (() => void) | undefined;
}) {
  const t = useOpenGeniText();
  const portal = usePortalContainer();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [corner, setCorner] = useState<VideoTileCorner>("top-right");
  const [area, setArea] = useState<VideoTileArea | null>(() =>
    typeof window === "undefined" ? null : viewportArea(),
  );
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [aspect, setAspect] = useState(() => trackAspect(props.track));
  const gesture = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof MediaStream !== "function") return;
    video.srcObject = new MediaStream([props.track]);
    const measure = () => setAspect(trackAspect(props.track) ?? aspectOf(video));
    video.addEventListener("loadedmetadata", measure);
    video.addEventListener("resize", measure);
    void video.play?.()?.catch(() => undefined);
    return () => {
      video.removeEventListener("loadedmetadata", measure);
      video.removeEventListener("resize", measure);
      video.srcObject = null;
    };
  }, [props.track]);

  useEffect(() => {
    const update = () => setArea(viewportArea());
    window.addEventListener("resize", update);
    // A page scrollbar appearing or going away changes the visible width
    // without resizing the window.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    observer?.observe(document.documentElement);
    update();
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, []);

  if (!area || typeof document === "undefined") return null;
  const narrow = area.width < 640;
  const size = videoTileSize(aspect, props.kind === "screen" ? 240 : narrow ? 168 : 200);
  const rest = videoTileOrigin(corner, size, area, INSET);
  const at = drag ?? rest;
  const facing = props.track.getSettings?.().facingMode;
  const mirrored = props.kind === "camera" && facing === "user";

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gesture.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: at.x,
      originY: at.y,
      moved: false,
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (!current.moved && Math.hypot(dx, dy) < VIDEO_TILE_DRAG_SLOP) return;
    current.moved = true;
    const viewport = viewportSize();
    setDrag({
      x: Math.min(Math.max(0, current.originX + dx), viewport.width - size.width),
      y: Math.min(Math.max(0, current.originY + dy), viewport.height - size.height),
    });
  };
  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    // A tap leaves the tile where it is.
    if (!current.moved || !drag) return;
    setCorner(
      nearestVideoTileCorner({ x: drag.x + size.width / 2, y: drag.y + size.height / 2 }, area),
    );
    setDrag(null);
  };

  const label =
    props.kind === "camera"
      ? t("realtime.realtimeControl.yourCamera")
      : t("realtime.realtimeControl.yourScreen");
  const tile = (
    <div
      role="group"
      aria-label={label}
      data-testid="realtime-video-tile"
      data-realtime-video-tile={props.kind}
      data-corner={corner}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      style={{ left: at.x, top: at.y, width: size.width, height: size.height }}
      className={cn(
        "og-realtime-video-tile fixed z-50 touch-none select-none overflow-hidden rounded-og-xl",
        "bg-og-surface-2 shadow-og-lg ring-1 ring-og-border/70",
        drag
          ? "cursor-grabbing"
          : "cursor-grab transition-[left,top,width,height] duration-300 ease-og-out motion-reduce:transition-none",
      )}
    >
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        aria-hidden
        className={cn(
          "pointer-events-none size-full bg-black",
          props.kind === "screen" ? "object-contain" : "object-cover",
          mirrored && "-scale-x-100",
        )}
      />
      <button
        type="button"
        aria-label={
          props.kind === "camera"
            ? t("realtime.realtimeControl.stopSharingCamera")
            : t("realtime.realtimeControl.stopSharingScreen")
        }
        title={
          props.kind === "camera"
            ? t("realtime.realtimeControl.stopSharingCamera")
            : t("realtime.realtimeControl.stopSharingScreen")
        }
        data-testid="realtime-video-tile-stop"
        onClick={props.onStop}
        className={TILE_BUTTON_CLASS + " right-1.5 top-1.5"}
      >
        <XIcon className="size-4" aria-hidden />
      </button>
      {props.kind === "camera" && props.onFlip ? (
        <button
          type="button"
          aria-label={t("realtime.realtimeControl.switchCamera")}
          title={t("realtime.realtimeControl.switchCamera")}
          data-testid="realtime-video-tile-flip"
          onClick={props.onFlip}
          className={TILE_BUTTON_CLASS + " bottom-1.5 right-1.5"}
        >
          <SwitchCameraIcon className="size-4" aria-hidden />
        </button>
      ) : null}
    </div>
  );
  return createPortal(tile, portal ?? document.body);
}

const TILE_BUTTON_CLASS =
  "absolute inline-flex size-8 items-center justify-center rounded-full bg-black/55 text-white outline-hidden backdrop-blur-sm transition-colors duration-150 hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-white/80 pointer-coarse:size-10";

function aspectOf(video: HTMLVideoElement): number | null {
  return video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : null;
}
