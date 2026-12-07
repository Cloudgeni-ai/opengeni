import { useCallback, useState } from "react";

import { cachedLogoInk, measureLogo, type LogoInk } from "./logo-fit";

/**
 * The ink of a one-colour logo `src` once its image has loaded (see
 * ./logo-fit), for `data-og-logo-ink` on the `<img>`: the shared stylesheet
 * turns a black mark white in dark themes and a white mark dark in light
 * ones. Pass `measure` as the image's ref and call it from `onLoad`.
 */
export function useLogoInk(src: string | null | undefined): {
  ink: LogoInk | undefined;
  measure: (image: HTMLImageElement | null) => void;
} {
  const [measured, setMeasured] = useState<{ src: string; ink: LogoInk | null } | null>(null);
  const ink = src ? (measured?.src === src ? measured.ink : cachedLogoInk(src)) : null;
  // An image already decoded before hydration never fires onLoad again.
  const measure = useCallback(
    (image: HTMLImageElement | null) => {
      if (!src || !image || !image.complete || image.naturalWidth === 0) return;
      setMeasured((current) =>
        current?.src === src ? current : { src, ink: measureLogo(src, image).ink },
      );
    },
    [src],
  );
  return { ink: ink ?? undefined, measure };
}
