import type { SVGProps } from "react";
import { GEMINI_MARK_PATH } from "../model-mark-paths";

export function GeminiMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d={GEMINI_MARK_PATH} />
    </svg>
  );
}
