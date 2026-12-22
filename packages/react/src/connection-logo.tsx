import { useImageLoadRecovery } from "./lib/image-load-recovery";
import { useCallback, useState, type ReactNode } from "react";

import { cachedLogo, measureLogo, type MeasuredLogo } from "./logo-fit";
import { displayImageSrc } from "./lib/content-hosting";

/**
 * Brand identifier; failed/missing assets use the supplied fallback or stable
 * initials. Each image is measured once (see ./logo-fit) and exposed as
 * `data-fit`, so square app icons fill the mark while transparent marks keep
 * the host-themable padded plate. A one-colour mark (`data-ink`) sits on the
 * tile itself in the theme's ink, never on a plate of its own colour.
 */
export function ConnectionLogo({
  src,
  name,
  size = 40,
  fallback,
  loading = false,
}: {
  src: string | null;
  name: string;
  size?: number;
  fallback?: ReactNode;
  loading?: boolean;
}) {
  const logo = useImageLoadRecovery(src ? displayImageSrc(src) : null, {
    referrerPolicy: "no-referrer",
  });
  const [measured, setMeasured] = useState<(MeasuredLogo & { src: string }) | null>(null);
  const showImage = Boolean(src && !logo.failed);
  const known = src ? (measured?.src === src ? measured : cachedLogo(src)) : undefined;
  const fit = known?.fit;
  const ink = known?.ink;
  // An image already decoded before hydration never fires onLoad again.
  const measureIfLoaded = useCallback(
    (image: HTMLImageElement | null) => {
      if (!src || !image || !image.complete || image.naturalWidth === 0) return;
      setMeasured((current) =>
        current?.src === src ? current : { src, ...measureLogo(src, image) },
      );
    },
    [src],
  );
  const shownInk = showImage && ink ? ink : undefined;
  return (
    <span
      className="og-connection-logo"
      aria-hidden="true"
      data-fit={showImage ? (fit ?? "pending") : undefined}
      data-ink={shownInk}
      style={{ width: size, height: size }}
    >
      {src && showImage ? (
        <img
          key={src}
          ref={measureIfLoaded}
          src={displayImageSrc(src)}
          referrerPolicy="no-referrer"
          alt=""
          loading="lazy"
          decoding="async"
          data-og-logo-ink={shownInk}
          onLoad={(event) => measureIfLoaded(event.currentTarget)}
          onError={logo.onError}
        />
      ) : loading ? (
        <span className="og-connection-skeleton-mark" />
      ) : (
        (fallback ?? (
          <span>
            {name
              .split(/\s+/)
              .map((part) => part[0])
              .join("")
              .slice(0, 2)
              .toUpperCase()}
          </span>
        ))
      )}
    </span>
  );
}
