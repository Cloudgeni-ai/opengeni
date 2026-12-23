/**
 * The shortcut sheet (⌘/): every action that has a key, grouped, in the
 * person's own notation. It reads the action registry, so it never drifts from
 * what the keys actually do.
 */
import { Fragment, type RefObject } from "react";
import { useAppActions } from "../../lib/actions/actions-provider";
import { applicableChords, chordLabel, type Chord } from "../../lib/actions/chords";
import {
  appActions,
  findAction,
  type ActionGroup,
  type AppAction,
} from "../../lib/actions/registry";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../ui/dialog";
import { Keycaps } from "./keycaps";

const GROUPS: ReadonlyArray<{ group: ActionGroup; label: string }> = [
  { group: "chat", label: "Chats" },
  { group: "meetings", label: "Meetings" },
  { group: "navigate", label: "Move around" },
  { group: "view", label: "View" },
  { group: "help", label: "Help" },
];

/** Titles that read better on the sheet than in menus, where the chat is implied. */
const SHEET_TITLES: Record<string, string> = {
  "chat.copyLink": "Copy chat link",
  "chat.pin": "Pin or unpin chat",
  "go.inbox": "Go to inbox",
  "go.previousChat": "Previous chat",
  "go.nextChat": "Next chat",
  "go.pinnedChat": "Pinned chats 1 to 9",
  "meetings.start": "Start recording",
  "commandMenu.open": "Search chats, apps and actions",
};

type SheetRow = {
  action: AppAction;
  title: string;
  chords: Chord[];
  summary?: string | undefined;
  /** Only the desktop app has this key. */
  desktopOnly: boolean;
};

export default function ShortcutSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus goes back to on close. */
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const actions = useAppActions();
  if (!actions) return null;
  const { platform, surface } = actions.env;
  const menuAction = findAction("commandMenu.open");
  const menuChord = menuAction ? actions.chordsFor(menuAction)[0] : undefined;
  const rows: SheetRow[] = appActions().flatMap((action) => {
    // Meeting keys only where meetings record, as ⌘K and the menu bar show them.
    if (action.group === "meetings" && !actions.env.meetings) return [];
    const here = applicableChords(action.chords, surface, platform);
    const desktop = surface === "web" ? applicableChords(action.chords, "desktop", platform) : [];
    if (here.length === 0 && desktop.length === 0) return [];
    const title =
      SHEET_TITLES[action.id] ??
      (typeof action.title === "string" ? action.title : action.title(actions.env, null));
    const summary = action.chordSummary?.(platform);
    return [
      {
        action,
        title,
        chords: here.length > 0 ? here : desktop,
        summary,
        desktopOnly: here.length === 0,
      },
    ];
  });

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        data-og-shortcut-sheet=""
        className="gap-0 p-0 sm:max-w-[720px] sm:p-0"
        aria-describedby="shortcut-sheet-description"
        // Focus the sheet itself: a ring on the close button reads as a selection.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus.current;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <div className="px-6 pt-6 pb-2 max-sm:px-5 max-sm:pt-5">
          <DialogTitle className="text-base">Keyboard shortcuts</DialogTitle>
          <DialogDescription
            id="shortcut-sheet-description"
            className="mt-1 text-sm text-og-fg-muted"
          >
            {menuChord ? (
              <>
                Press <Keycaps chord={menuChord} platform={platform} className="align-baseline" />{" "}
                anywhere to find a chat or run any action.
              </>
            ) : (
              "Every action is also in the command menu."
            )}
          </DialogDescription>
        </div>
        <div className="gap-x-10 px-6 pb-6 max-sm:px-5 sm:columns-2">
          {GROUPS.map(({ group, label }) => {
            const groupRows = rows.filter((row) => row.action.group === group);
            if (groupRows.length === 0) return null;
            return (
              <section key={group} aria-label={label} className="min-w-0 break-inside-avoid pt-4">
                <h3 className="pb-1 text-xs leading-4.5 font-medium text-og-fg-muted">{label}</h3>
                <dl>
                  {groupRows.map((row) => (
                    <div
                      key={row.action.id}
                      className="flex min-h-9 items-center gap-3 border-b border-og-border/60 py-1 last:border-b-0"
                    >
                      <dt className="flex min-w-0 flex-1 items-center gap-2 text-sm text-og-fg-label">
                        <span className="truncate">{row.title}</span>
                        {row.desktopOnly ? (
                          <span className="shrink-0 rounded-full bg-og-hover px-1.5 py-px text-[11px] leading-4 whitespace-nowrap text-og-fg-muted">
                            Desktop app
                          </span>
                        ) : null}
                      </dt>
                      <dd className="flex shrink-0 items-center gap-1.5 text-xs text-og-fg-muted">
                        {row.summary ? (
                          <Keycaps
                            chord={row.chords[0]!}
                            platform={platform}
                            keyLabel="1–9"
                            ariaLabel={row.summary}
                          />
                        ) : (
                          row.chords.map((chord, index) => (
                            <Fragment key={chordLabel(chord, platform)}>
                              {index > 0 ? <span>or</span> : null}
                              <Keycaps chord={chord} platform={platform} />
                            </Fragment>
                          ))
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
