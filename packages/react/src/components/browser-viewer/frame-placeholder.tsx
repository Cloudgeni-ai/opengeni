import { useEffect, useState } from "react";
import type { BrowserViewportFrame } from "./types";

/** A tab's last picture, not interactive, while its live picture connects. */
export function BrowserFramePlaceholder(props: { frame: BrowserViewportFrame }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(
      new Blob([props.frame.data], { type: props.frame.mediaType }),
    );
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [props.frame]);
  if (!url) return null;
  return (
    <img
      src={url}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="pointer-events-none absolute inset-0 m-auto max-h-full max-w-full select-none object-contain opacity-60"
    />
  );
}
