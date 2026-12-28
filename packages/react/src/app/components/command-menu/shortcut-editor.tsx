/**
 * One action's row while someone customises shortcuts: its key is a button, and
 * the panel under it records the next keys pressed, says whose a taken key is,
 * and removes or resets.
 */
import { RotateCcwIcon } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { KeyboardShortcutKey } from "@opengeni/contracts/keyboard-shortcut-settings";
import {
  chordLabel,
  type ActionSurface,
  type Chord,
  type ChordPlatform,
} from "../../lib/actions/chords";
import {
  customChord,
  removeShortcut,
  resetShortcut,
  resetTakesFrom,
  resolveShortcuts,
  setShortcut,
  shortcutHolder,
  shortcutsFor,
} from "../../lib/actions/custom-shortcuts";
import type { CustomShortcuts } from "../../lib/custom-shortcuts-context";
import { refusalText, shortcutRefusal } from "../../lib/actions/key-owners";
import type { AppAction } from "../../lib/actions/registry";
import { readKeyboardLayout, readPress } from "../../lib/actions/shortcut-recorder";
import { cn } from "../../lib/utils";
import { Button } from "../../../ui/button";
import { IconButton } from "../../../ui/icon-button";
import { Keycap, Keycaps } from "./keycaps";

type Panel =
  | { kind: "listening"; held: string[] }
  | { kind: "refused"; message: string }
  | { kind: "taken"; key: KeyboardShortcutKey; holder: AppAction }
  /** Resetting would take a standard key back from `holder`. */
  | { kind: "reset"; chord: Chord; holder: AppAction };

/** Keys that move between and press the panel's own buttons; none can be a shortcut. */
function movesInPanel(event: KeyboardEvent): boolean {
  return (
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    (event.key === "Tab" || event.key === "Enter" || event.key === " ")
  );
}

export function ShortcutRowEditor(props: {
  action: AppAction;
  title: string;
  chords: readonly Chord[];
  /** Beside the title, such as "Desktop app". */
  tag?: ReactNode;
  open: boolean;
  onOpenChange(open: boolean): void;
  custom: CustomShortcuts;
  surface: ActionSurface;
  platform: ChordPlatform;
  titleOf(action: AppAction): string;
  /** Says what happened to someone who doesn't see the keys change. */
  onSaved(message: string): void;
}) {
  const { action, title, chords, open, onOpenChange, custom, surface, platform, titleOf } = props;
  const [panel, setPanel] = useState<Panel>({ kind: "listening", held: [] });
  const keyButton = useRef<HTMLButtonElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const changed = custom.changes[action.id] !== undefined;
  // A chosen key the browser keeps: it works in the desktop app, and the row
  // shows the key that works here.
  const desktopKey =
    surface === "web" && !props.tag
      ? custom.changes[action.id]
          ?.map(customChord)
          .find((chord) => shortcutRefusal(chord, surface, platform))
      : undefined;
  const names = chords.map((chord) => chordLabel(chord, platform)).join(" or ");

  const start = (next: Panel) => {
    setPanel(next);
    onOpenChange(true);
    // Safari doesn't focus a button that is clicked, and focus leaving the row ends it.
    keyButton.current?.focus();
  };
  const close = () => {
    onOpenChange(false);
    keyButton.current?.focus();
  };
  const save = (changes: CustomShortcuts["changes"], message: string) => {
    custom.save(changes);
    props.onSaved(message);
    close();
  };
  const use = (key: KeyboardShortcutKey) =>
    save(
      setShortcut(custom.changes, action, key, platform),
      `${title} is now ${chordLabel(customChord(key), platform)}.`,
    );
  const reset = () => {
    const changes = resetShortcut(custom.changes, action, platform);
    const standard = shortcutsFor(resolveShortcuts(changes, surface, platform), action.id);
    save(
      changes,
      standard.length > 0
        ? `${title} is back to ${standard.map((chord) => chordLabel(chord, platform)).join(" or ")}.`
        : `${title} has no shortcut again.`,
    );
  };

  const take = (event: KeyboardEvent) => {
    if (event.isComposing || movesInPanel(event)) return;
    // Nothing else may act on these keys: not the page's shortcuts, the dialog's
    // Esc, the browser's own ⌘F, nor the desktop menu bar, which comes after the page.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (event.key === "Escape") {
      close();
      return;
    }
    const press = readPress(event, platform, layout.current);
    if (press.kind === "held") {
      setPanel((current) =>
        // What was just said stays until another key says something new.
        current.kind === "listening" ? { kind: "listening", held: press.keys } : current,
      );
      return;
    }
    if (press.kind === "refused") {
      setPanel({ kind: "refused", message: press.message });
      return;
    }
    const chord = customChord(press.key);
    const refusal = shortcutRefusal(chord, surface, platform);
    if (refusal) {
      setPanel({ kind: "refused", message: refusalText(refusal, chord, platform) });
      return;
    }
    const holder = shortcutHolder(chord, action.id, custom.changes, surface, platform);
    if (holder) setPanel({ kind: "taken", key: press.key, holder });
    else use(press.key);
  };
  const release = (event: KeyboardEvent) => {
    if (movesInPanel(event)) return;
    event.stopImmediatePropagation();
    setPanel((current) => {
      if (current.kind !== "listening" || current.held.length === 0) return current;
      const press = readPress(event, platform, layout.current);
      return { kind: "listening", held: press.kind === "held" ? press.keys : [] };
    });
  };

  const layout = useRef<ReadonlyMap<string, string> | null>(null);
  const handlers = useRef({ take, release });
  handlers.current = { take, release };
  useEffect(() => {
    if (!open) return;
    let gone = false;
    void readKeyboardLayout().then((map) => {
      if (!gone) layout.current = map;
    });
    const down = (event: KeyboardEvent) => handlers.current.take(event);
    const up = (event: KeyboardEvent) => handlers.current.release(event);
    // On the window, ahead of every other listener on the page.
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    return () => {
      gone = true;
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
    };
  }, [open]);

  // The panel opens under the last row of a list too.
  useEffect(() => {
    if (open) row.current?.scrollIntoView?.({ block: "nearest" });
  }, [open, panel.kind]);

  const chordOf = (chord: Chord) => (
    <Keycaps chord={chord} platform={platform} className="align-baseline" />
  );

  return (
    <div
      ref={row}
      data-shortcut-row={action.id}
      className="border-b border-og-border/60 last:border-b-0"
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) onOpenChange(false);
      }}
    >
      <div className="flex min-h-9 items-center gap-1.5 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm text-og-fg-label">
          <span className="min-w-0 break-words leading-5">{title}</span>
          {props.tag}
        </div>
        {changed ? (
          <IconButton
            label={`Reset ${title}`}
            className="size-7 pointer-coarse:size-9"
            onClick={() => {
              const taken = resetTakesFrom(custom.changes, action, platform);
              if (taken) start({ kind: "reset", ...taken });
              else reset();
            }}
          >
            <RotateCcwIcon className="size-3.5" />
          </IconButton>
        ) : null}
        <button
          ref={keyButton}
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={
            chords.length > 0
              ? `Change shortcut for ${title}, now ${names}`
              : `Add shortcut for ${title}`
          }
          onClick={() => (open ? close() : start({ kind: "listening", held: [] }))}
          className={cn(
            "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-og-md border border-transparent text-xs text-og-fg-muted outline-hidden transition-colors hover:border-og-border hover:bg-og-hover hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 pointer-coarse:h-9",
            open ? "border-og-border bg-og-hover text-og-fg" : null,
            // Its key, not its box, ends the row, as in the overview.
            chords.length === 0 ? "-mr-[9px] px-2" : "-mr-[5px] px-1",
          )}
        >
          {chords.length === 0
            ? "Add"
            : chords.map((chord, index) => (
                <Fragment key={chordLabel(chord, platform)}>
                  {index > 0 ? <span>or</span> : null}
                  <Keycaps chord={chord} platform={platform} />
                </Fragment>
              ))}
        </button>
      </div>
      {desktopKey ? (
        <p className="-mt-0.5 pb-1.5 text-xs text-og-fg-muted">
          {chordOf(desktopKey)} in the desktop app
        </p>
      ) : null}
      {open ? (
        <div
          id={panelId}
          data-shortcut-panel={panel.kind}
          className="mb-2 rounded-og-md bg-og-surface-2 px-3 py-2.5 text-sm text-og-fg"
          // Clicking in the panel keeps focus in the row, so it stays open.
          onMouseDown={(event) => event.preventDefault()}
        >
          <p role="status" className="min-h-5 leading-5">
            {panel.kind === "listening" ? (
              panel.held.length > 0 ? (
                <span className="inline-flex items-center gap-0.5">
                  {panel.held.map((key) => (
                    <Keycap key={key}>{key}</Keycap>
                  ))}
                  <span className="ml-1 text-og-fg-muted">and another key…</span>
                </span>
              ) : (
                "Press the new keys…"
              )
            ) : panel.kind === "refused" ? (
              `${panel.message} Try another.`
            ) : panel.kind === "taken" ? (
              <>
                {chordOf(customChord(panel.key))} is used by {titleOf(panel.holder)}.
              </>
            ) : (
              <>
                {chordOf(panel.chord)} is now used by {titleOf(panel.holder)}.
              </>
            )}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {panel.kind === "taken" ? (
              <Button size="xs" variant="outline" onClick={() => use(panel.key)}>
                Use it here instead
              </Button>
            ) : null}
            {panel.kind === "reset" ? (
              <Button size="xs" variant="outline" onClick={reset}>
                Take it back
              </Button>
            ) : null}
            {chords.length > 0 && (panel.kind === "listening" || panel.kind === "refused") ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  save(removeShortcut(custom.changes, action), `${title} has no shortcut now.`)
                }
              >
                Remove shortcut
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" onClick={close}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
