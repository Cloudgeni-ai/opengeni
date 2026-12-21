import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/* ----------------------------------------------------------------------------
   tailwind-merge, taught our design tokens.

   Every theme name the components use is og-prefixed (styles/index.css), so a
   host's theme can't restyle them. Stock tailwind-merge knows none of these
   scales:

   - Our type scale and color ramp share the `og-` prefix: `text-og-base` is a
     FONT SIZE, `text-og-fg-muted` is a COLOR. Stock tailwind-merge lumps every
     `text-og-*` into one group and, when two land in the same class list,
     drops the earlier one. That silently ate the size off rows like
     `text-og-base text-og-fg-muted`, leaving titles at the browser-default
     16px.
   - `rounded-og-md`, `shadow-og-tw-sm` and `animate-og-tw-spin` would never
     conflict with `rounded-full`, `shadow-none` or `animate-none`, so an
     override passed in `className` would not replace the default.

   Register each og scale in its own group, as the stock names are.
   test/bridge-host-theme.test.ts checks these lists against styles/index.css.
   -------------------------------------------------------------------------- */
export const ogFontSizes = [
  "og-2xs",
  "og-xs",
  "og-sm",
  "og-base",
  "og-md",
  "og-control",
  "og-menu",
  "og-composer",
  "og-composer-wide",
];
export const ogFonts = ["og-sans", "og-mono", "og-display"];
export const ogRadii = [
  "og-xs",
  "og-sm",
  "og-md",
  "og-lg",
  "og-xl",
  "og-composer",
  "og-tw-xs",
  "og-tw-2xl",
];
export const ogShadows = [
  "og-sm",
  "og-md",
  "og-lg",
  "og-glow",
  "og-tw-xs",
  "og-tw-sm",
  "og-tw-md",
  "og-tw-lg",
  "og-tw-xl",
  "og-tw-2xl",
];
export const ogAnimations = [
  "og-enter",
  "og-pulse",
  "og-blink",
  "og-shimmer",
  "og-spin",
  "og-tw-spin",
  "og-tw-pulse",
  "og-tw-ping",
  "og-skeleton",
  "og-waveform",
  "og-expand",
  "og-collapse",
  "og-settle-chip",
  "og-settle-collapse",
  "og-row-enter",
  "og-markdown-settle",
];

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      animate: ogAnimations,
      font: ogFonts,
      radius: ogRadii,
      shadow: ogShadows,
    },
    classGroups: {
      "font-size": [{ text: ogFontSizes }],
    },
  },
});

/** Merge class names with Tailwind-aware conflict resolution. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
