import type { SVGProps } from "react";
import { CURSOR_MARK_PATH } from "../model-mark-paths";

/** Cursor mark, currentColor like the other marks. */
export function CursorMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d={CURSOR_MARK_PATH} />
    </svg>
  );
}
