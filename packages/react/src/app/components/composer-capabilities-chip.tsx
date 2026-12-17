import { SlidersHorizontalIcon } from "lucide-react";

/**
 * Shown next to the composer's "+" while this chat has its own capabilities,
 * so the choice is visible before sending. Opens + > Capabilities. Hidden on
 * phones, where the bar has no room left beside the model picker; + >
 * Capabilities shows the same summary there.
 */
export function ComposerCapabilitiesChip(props: {
  summary: string;
  disabled?: boolean | undefined;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onOpen}
      aria-label={`Capabilities for this chat: ${props.summary}. Change`}
      title={`Capabilities for this chat: ${props.summary}`}
      className="relative inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-full border border-og-accent/30 bg-og-accent/5 px-2.5 text-xs font-medium text-og-fg transition-colors duration-[120ms] hover:bg-og-accent/10 focus-visible:ring-2 focus-visible:ring-og-accent disabled:opacity-50 max-sm:hidden pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 pointer-coarse:after:content-['']"
    >
      <SlidersHorizontalIcon aria-hidden="true" className="size-3.5 shrink-0 text-og-accent" />
      <span>{props.summary}</span>
    </button>
  );
}
