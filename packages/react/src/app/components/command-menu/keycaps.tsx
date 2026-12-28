import { chordKeys, chordLabel, type Chord, type ChordPlatform } from "../../lib/actions/chords";
import { cn } from "../../lib/utils";

/** One key, drawn as its cap. Its text is for the eye; whoever shows caps names the chord. */
export function Keycap(props: { children: string }) {
  return (
    <kbd
      aria-hidden="true"
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] border border-og-border bg-og-surface-2 px-1 font-og-sans text-[11px] leading-none font-medium text-og-fg-muted",
        // Mac symbols read better a touch larger than letters.
        props.children.length === 1 && /[⌘⇧⌥⌃↩⇥⌫↑↓←→]/.test(props.children) ? "text-[12px]" : null,
      )}
    >
      {props.children}
    </kbd>
  );
}

/**
 * A chord as small keycaps: ⌘ ⇧ O on Mac, Ctrl Shift O elsewhere. Screen
 * readers hear the whole chord once ("⌘⇧O") instead of each cap.
 */
export function Keycaps(props: {
  chord: Chord;
  platform: ChordPlatform;
  /** Shows this on the last cap instead of the chord's key, e.g. "1–9" for a range. */
  keyLabel?: string | undefined;
  /** What screen readers hear instead of the chord's own label. */
  ariaLabel?: string | undefined;
  className?: string | undefined;
}) {
  const keys = chordKeys(props.chord, props.platform);
  if (props.keyLabel) keys[keys.length - 1] = props.keyLabel;
  return (
    // role="img" makes the label count: browsers and screen readers ignore
    // aria-label on a plain span, and the caps themselves are hidden.
    <span
      role="img"
      className={cn("inline-flex shrink-0 items-center gap-0.5", props.className)}
      aria-label={props.ariaLabel ?? chordLabel(props.chord, props.platform)}
    >
      {keys.map((key) => (
        <Keycap key={key}>{key}</Keycap>
      ))}
    </span>
  );
}

/** A tooltip's text with its key after it, quieter: "Search sessions  ⌘K". */
export function TooltipWithKeys(props: {
  label: string;
  shortcut: { label: string } | null | undefined;
}) {
  if (!props.shortcut) return <>{props.label}</>;
  return (
    <span className="inline-flex items-center gap-2">
      {props.label}
      <span className="opacity-60">{props.shortcut.label}</span>
    </span>
  );
}
