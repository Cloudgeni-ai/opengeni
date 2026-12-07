import { useCallback, useState } from "react";

import { cachedLogo, measureLogo, type LogoInk } from "./logo-fit";

/**
 * The ink of a one-colour logo `src` once its image has loaded (see
 * ./logo-fit), for `data-og-logo-ink` on the `<img>`: the shared stylesheet
 * turns a black mark white in dark themes and a white mark dark in light
 * ones. Until the image is measured the ink is "pending", which keeps it
 * hidden so a black mark never shows black on dark for a frame. Pass
 * `measure` as the image's ref and call it from `onLoad`.
 */
export function useLogoInk(src: string | null | undefined): {
  ink: LogoInk | "pending" | undefined;
  measure: (image: HTMLImageElement | null) => void;
} {
  const [measured, setMeasured] = useState<{ src: string; ink: LogoInk | null } | null>(null);
  const known = src ? (measured?.src === src ? measured : cachedLogo(src)) : null;
  // An image already decoded before hydration never fires onLoad again.
  const measure = useCallback(
    (image: HTMLImageElement | null) => {
      if (!src || !image || !image.complete) return;
      // Loaded without a size (some SVGs): nothing to read, so no ink.
      setMeasured((current) =>
        current?.src === src
          ? current
          : { src, ink: image.naturalWidth === 0 ? null : measureLogo(src, image).ink },
      );
    },
    [src],
  );
  return { ink: known === undefined ? "pending" : (known?.ink ?? undefined), measure };
}
