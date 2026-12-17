import { Popover } from "radix-ui";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { cn } from "../lib/cn";
import { MENU_SURFACE_CLASS } from "./menu-styles";
import { containedPortal } from "./portal-container";
import { joinIds, useSettingRowField } from "./setting-row";

const PopoverContainedPortal = containedPortal(Popover.Portal);

/* ----------------------------------------------------------------------------
   ColorPicker - a saturation and brightness area, a hue strip and an
   editable hex value. ColorField is the chip that opens it: a dot and the
   hex, as a setting row's control.

   Both sliders work with the keyboard (arrows, Shift for bigger steps) and
   announce the color as hex. Changes arrive at most once a frame while
   dragging; the hex field applies once it holds a full #rrggbb.
   -------------------------------------------------------------------------- */

type Hsv = { h: number; s: number; v: number };

const HEX_PATTERN = /^#?([0-9a-f]{6})$/iu;

/** `#rrggbb` (lowercase) from a typed value, or null while it isn't one yet. */
export function normalizeHex(value: string): `#${string}` | null {
  const match = HEX_PATTERN.exec(value.trim());
  return match ? (`#${match[1]!.toLowerCase()}` as `#${string}`) : null;
}

function hexToHsv(hex: string): Hsv {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let h = 0;
  if (delta) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
  }
  return { h: (h * 60 + 360) % 360, s: max ? delta / max : 0, v: max };
}

function hsvToHex({ h, s, v }: Hsv): `#${string}` {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return `#${[f(5), f(3), f(1)]
    .map((channel) =>
      Math.round(channel * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}` as `#${string}`;
}

/** A picker thumb: white ring with a dark hairline, visible on any color. */
const THUMB = { borderColor: "#fff", boxShadow: "0 0 0 1px rgb(0 0 0 / 0.4)" } as const;

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** Calls `onChange` at most once a frame with the latest value. */
function useFrameThrottle<T>(onChange: (value: T) => void) {
  const frame = useRef(0);
  const pending = useRef<{ value: T } | null>(null);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  return (value: T) => {
    pending.current = { value };
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (pending.current) latest.current(pending.current.value);
      pending.current = null;
    });
  };
}

export interface ColorPickerProps {
  value: string;
  onChange: (hex: `#${string}`) => void;
  /** Names the color: "Background", "Accent". */
  label: string;
  className?: string | undefined;
}

export function ColorPicker({ value, onChange, label, className }: ColorPickerProps) {
  // Kept apart from the value so hue survives grey and black.
  const [hsv, setHsv] = useState(() => hexToHsv(normalizeHex(value) ?? "#000000"));
  const [hexText, setHexText] = useState(value);
  const own = useRef(value);
  const emit = useFrameThrottle(onChange);
  const hexId = useId();

  useEffect(() => {
    // A change from outside (another device, Reset): follow it.
    if (value !== own.current) {
      own.current = value;
      const hex = normalizeHex(value);
      if (hex) setHsv(hexToHsv(hex));
      setHexText(value);
    }
  }, [value]);

  const commit = (next: Hsv) => {
    setHsv(next);
    const hex = hsvToHex(next);
    own.current = hex;
    setHexText(hex);
    emit(hex);
  };

  const hex = hsvToHex(hsv);
  const hueColor = hsvToHex({ h: hsv.h, s: 1, v: 1 });

  const drag = (update: (x: number, y: number) => Hsv) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const element = event.currentTarget;
    element.setPointerCapture?.(event.pointerId);
    element.focus();
    const move = (clientX: number, clientY: number) => {
      const rect = element.getBoundingClientRect();
      commit(
        update(
          clamp((clientX - rect.left) / (rect.width || 1)),
          clamp((clientY - rect.top) / (rect.height || 1)),
        ),
      );
    };
    move(event.clientX, event.clientY);
    const onMove = (moveEvent: globalThis.PointerEvent) =>
      move(moveEvent.clientX, moveEvent.clientY);
    const onUp = () => {
      element.removeEventListener("pointermove", onMove);
      element.removeEventListener("pointerup", onUp);
      element.removeEventListener("pointercancel", onUp);
    };
    element.addEventListener("pointermove", onMove);
    element.addEventListener("pointerup", onUp);
    element.addEventListener("pointercancel", onUp);
  };

  const keys =
    (step: (dx: number, dy: number) => Hsv | null) => (event: KeyboardEvent<HTMLDivElement>) => {
      const size = event.shiftKey ? 0.1 : 0.01;
      const moves: Record<string, [number, number]> = {
        ArrowLeft: [-size, 0],
        ArrowRight: [size, 0],
        ArrowUp: [0, -size],
        ArrowDown: [0, size],
      };
      const move = moves[event.key];
      if (!move) return;
      event.preventDefault();
      const next = step(move[0], move[1]);
      if (next) commit(next);
    };

  return (
    <div className={cn("flex w-56 flex-col gap-3", className)}>
      <div
        role="slider"
        tabIndex={0}
        aria-label={`${label}: saturation and brightness`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsv.s * 100)}
        aria-valuetext={hex}
        className="relative h-36 touch-none rounded-og-md outline-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent/55"
        style={{
          cursor: "crosshair",
          backgroundColor: hueColor,
          backgroundImage:
            "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)",
        }}
        onPointerDown={drag((x, y) => ({ h: hsv.h, s: x, v: 1 - y }))}
        onKeyDown={keys((dx, dy) => ({ h: hsv.h, s: clamp(hsv.s + dx), v: clamp(hsv.v - dy) }))}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
          style={{
            ...THUMB,
            left: `${hsv.s * 100}%`,
            top: `${(1 - hsv.v) * 100}%`,
            backgroundColor: hex,
          }}
        />
      </div>
      <div
        role="slider"
        tabIndex={0}
        aria-label={`${label}: hue`}
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        aria-valuetext={`${Math.round(hsv.h)}°, ${hex}`}
        className="relative h-3 cursor-pointer touch-none rounded-full outline-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent/55"
        style={{
          backgroundImage: "linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)",
        }}
        onPointerDown={drag((x) => ({ ...hsv, h: Math.min(359.9, x * 360) }))}
        // Right and Up raise the hue, as on any slider.
        onKeyDown={keys((dx, dy) => {
          const delta = dx || -dy;
          return delta ? { ...hsv, h: Math.min(359.9, Math.max(0, hsv.h + delta * 360)) } : null;
        })}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
          style={{ ...THUMB, left: `${(hsv.h / 360) * 100}%`, backgroundColor: hueColor }}
        />
      </div>
      <label htmlFor={hexId} className="flex items-center gap-2 text-xs text-og-fg-muted">
        <span>Hex</span>
        <input
          id={hexId}
          value={hexText}
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          aria-label={`${label} hex`}
          className="h-7 min-w-0 flex-1 rounded-og-md border border-og-border bg-og-canvas px-2 font-og-mono text-xs text-og-fg outline-hidden focus-visible:border-og-accent"
          onChange={(event) => {
            const text = event.currentTarget.value;
            setHexText(text);
            const next = normalizeHex(text);
            if (next) {
              own.current = next;
              setHsv(hexToHsv(next));
              onChange(next);
            }
          }}
          onBlur={() => setHexText(hex)}
        />
      </label>
    </div>
  );
}

/** The dot before a color's name or value. */
export function ColorDot({ color, className }: { color: string; className?: string | undefined }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-3.5 shrink-0 rounded-full border border-og-border",
        className,
      )}
      style={{ backgroundColor: color }}
    />
  );
}

/** The panel a picker opens in: anchored to a chip or to another control. */
export function ColorPickerContent({
  className,
  children,
  ...props
}: { className?: string | undefined; children: ReactNode } & Omit<
  Popover.PopoverContentProps,
  "className" | "children"
>) {
  return (
    <PopoverContainedPortal>
      <Popover.Content
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={12}
        className={cn(MENU_SURFACE_CLASS, "z-50 p-3", className)}
        {...props}
      >
        {children}
      </Popover.Content>
    </PopoverContainedPortal>
  );
}

export interface ColorFieldProps {
  /** The color shown on the chip and where the picker starts. */
  value: string;
  onChange: (hex: `#${string}`) => void;
  /** "Background". Names the picker; the chip also reads the setting row's label. */
  label: string;
  className?: string | undefined;
}

/** A chip with the color and its hex that opens the picker. */
export function ColorField({ value, onChange, label, className }: ColorFieldProps) {
  const field = useSettingRowField();
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={`${label}, ${value}`}
        aria-describedby={joinIds(field?.describedBy)}
        className={cn(
          "inline-flex h-8 items-center gap-2 rounded-full border border-og-border bg-og-surface-1 px-3 font-og-mono text-xs text-og-fg uppercase outline-hidden hover:bg-og-surface-2 data-[state=open]:bg-og-surface-2",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent/55",
          className,
        )}
      >
        <ColorDot color={value} />
        {value}
      </Popover.Trigger>
      <ColorPickerContent aria-label={label}>
        <ColorPicker value={value} onChange={onChange} label={label} />
      </ColorPickerContent>
    </Popover.Root>
  );
}
