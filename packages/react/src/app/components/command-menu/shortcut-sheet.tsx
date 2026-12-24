/**
 * The shortcut sheet (⌘/ or ?): every action that has a key, grouped, in the
 * person's own notation. It reads the action registry and the person's own
 * keys, so it never drifts from what the keys actually do. "Customize" lists
 * every action and lets the person change its key; an embedded app has no
 * place to keep them, so there it only shows them.
 */
import { Fragment, useEffect, useState, type RefObject } from "react";
import { useAppActions } from "../../lib/actions/actions-provider";
import { chordLabel, type Chord } from "../../lib/actions/chords";
import {
  canChangeShortcut,
  resolveShortcuts,
  shortcutsFor,
} from "../../lib/actions/custom-shortcuts";
import { useCustomShortcuts } from "../../lib/custom-shortcuts-context";
import { desktopCapability } from "../../lib/desktop";
import { useNavigate } from "../../lib/navigation";
import {
  appActions,
  findAction,
  type ActionGroup,
  type AppAction,
} from "../../lib/actions/registry";
import { Button } from "../../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../ui/dialog";
import { Keycaps } from "./keycaps";
import { ShortcutRowEditor } from "./shortcut-editor";

/** Two columns, set by hand so a row that opens never moves a group across. */
const COLUMNS: ReadonlyArray<ReadonlyArray<{ group: ActionGroup; label: string }>> = [
  [
    { group: "chat", label: "Chats" },
    { group: "meetings", label: "Meetings" },
  ],
  [
    { group: "navigate", label: "Move around" },
    { group: "view", label: "View" },
    { group: "help", label: "Help" },
  ],
];

/** Titles that read better on the sheet than in menus, where the chat is implied. */
const SHEET_TITLES: Record<string, string> = {
  "chat.copyLink": "Copy chat link",
  "chat.pin": "Pin or unpin chat",
  "chat.rename": "Rename chat",
  "chat.unread": "Mark as read or unread",
  "go.inbox": "Go to inbox",
  "go.meetings": "Go to meetings",
  "go.previousChat": "Previous chat",
  "go.nextChat": "Next chat",
  "go.pinnedChat": "Pinned chats 1 to 9",
  "meetings.start": "Start recording",
  "commandMenu.open": "Search chats, apps and actions",
};

type SheetRow = {
  action: AppAction;
  title: string;
  chords: readonly Chord[];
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
  const custom = useCustomShortcuts();
  const navigate = useNavigate();
  const [customizing, setCustomizing] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [said, setSaid] = useState("");
  // Opened again, it starts as the overview.
  useEffect(() => {
    if (!props.open) return;
    setCustomizing(false);
    setEditing(null);
    setConfirmReset(false);
    setSaid("");
  }, [props.open]);
  if (!actions) return null;
  const { platform, surface } = actions.env;
  const edit = custom && customizing ? custom : null;
  const menuAction = findAction("commandMenu.open");
  const menuChord = menuAction ? actions.chordsFor(menuAction)[0] : undefined;
  const hereKeys = resolveShortcuts(custom?.changes, surface, platform);
  const desktopKeys = resolveShortcuts(custom?.changes, "desktop", platform);
  const titleOf = (action: AppAction) =>
    SHEET_TITLES[action.id] ??
    (typeof action.title === "string" ? action.title : action.title(actions.env, null));
  const rows: SheetRow[] = appActions().flatMap((action) => {
    // Meeting keys only where meetings record, as ⌘K and the menu bar show them.
    if (action.group === "meetings" && !actions.env.meetings) return [];
    if (action.id === "go.meetings" && !actions.env.meetingPages) return [];
    const here = shortcutsFor(hereKeys, action.id);
    const desktop = surface === "web" ? shortcutsFor(desktopKeys, action.id) : [];
    if (here.length === 0 && desktop.length === 0 && !edit) return [];
    return [
      {
        action,
        title: titleOf(action),
        chords: here.length > 0 ? here : desktop,
        summary: action.chordSummary?.(platform),
        desktopOnly: here.length === 0 && desktop.length > 0,
      },
    ];
  });
  const hasChanges = Boolean(custom && Object.keys(custom.changes).length > 0);
  const anyAppKeys = Boolean(desktopCapability("dictation"));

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
          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <DialogDescription
              id="shortcut-sheet-description"
              className="min-w-0 text-sm text-og-fg-muted"
            >
              {edit && confirmReset ? (
                "Give every action its standard key again?"
              ) : edit ? (
                edit.keptIn === "account" ? (
                  "Choose a key to change it, in every browser and the desktop app."
                ) : (
                  "Choose a key to change it, in this browser."
                )
              ) : menuChord ? (
                <>
                  Press <Keycaps chord={menuChord} platform={platform} className="align-baseline" />{" "}
                  anywhere to find a chat or run any action.
                </>
              ) : (
                "Every action is also in the command menu."
              )}
            </DialogDescription>
            {custom ? (
              <div className="flex min-h-6 items-center gap-1.5">
                {edit && hasChanges ? (
                  confirmReset ? (
                    <>
                      <Button
                        size="xs"
                        variant="outline"
                        autoFocus
                        onClick={() => {
                          edit.save({});
                          setConfirmReset(false);
                          setSaid("All shortcuts are back to standard.");
                        }}
                      >
                        Reset all
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => setConfirmReset(false)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button size="xs" variant="ghost" onClick={() => setConfirmReset(true)}>
                      Reset all
                    </Button>
                  )
                ) : null}
                {confirmReset && edit ? null : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setCustomizing(!customizing);
                      setEditing(null);
                      setSaid("");
                    }}
                  >
                    {edit ? "Done" : "Customize"}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
          {custom?.saveFailed ? (
            <p role="status" className="mt-2 text-sm text-og-fg-muted">
              Your latest changes work here but aren’t saved to your account yet. Opengeni keeps
              trying.
            </p>
          ) : null}
          <p role="status" className="sr-only">
            {said}
          </p>
        </div>
        <div className="grid gap-x-10 px-6 pb-6 max-sm:px-5 sm:grid-cols-2">
          {COLUMNS.map((groups) => (
            <div key={groups[0]!.group} className="min-w-0">
              {groups.map(({ group, label }) => {
                const groupRows = rows.filter((row) => row.action.group === group);
                if (groupRows.length === 0) return null;
                return (
                  <section key={group} aria-label={label} className="min-w-0 pt-4">
                    <h3 className="pb-1 text-xs leading-4.5 font-medium text-og-fg-muted">
                      {label}
                    </h3>
                    {edit ? (
                      groupRows.map((row) =>
                        canChangeShortcut(row.action) ? (
                          <ShortcutRowEditor
                            key={row.action.id}
                            action={row.action}
                            title={row.title}
                            chords={row.chords}
                            tag={row.desktopOnly ? <DesktopTag /> : null}
                            open={editing === row.action.id}
                            onOpenChange={(open) =>
                              setEditing((current) =>
                                open ? row.action.id : current === row.action.id ? null : current,
                              )
                            }
                            custom={edit}
                            surface={surface}
                            platform={platform}
                            titleOf={titleOf}
                            onSaved={setSaid}
                          />
                        ) : (
                          <FixedRow key={row.action.id} row={row} platform={platform} as="div" />
                        ),
                      )
                    ) : (
                      <dl>
                        {groupRows.map((row) => (
                          <FixedRow key={row.action.id} row={row} platform={platform} as="dl" />
                        ))}
                      </dl>
                    )}
                  </section>
                );
              })}
            </div>
          ))}
          {edit && anyAppKeys ? (
            <p className="pt-5 text-sm text-og-fg-muted sm:col-span-2">
              Shortcuts that work in any app, such as dictation, are set{" "}
              <button
                type="button"
                className="og-link cursor-pointer"
                onClick={() => {
                  props.onOpenChange(false);
                  void navigate({
                    to: "/workspaces/$workspaceId/this-computer",
                    params: { workspaceId: actions.env.workspaceId },
                  });
                }}
              >
                for this computer
              </button>
              .
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DesktopTag() {
  return (
    <span className="shrink-0 rounded-full bg-og-hover px-1.5 py-px text-[11px] leading-4 whitespace-nowrap text-og-fg-muted">
      Desktop app
    </span>
  );
}

/** A row that only shows its keys: a definition in the overview, plain text among editable rows. */
function FixedRow({
  row,
  platform,
  as,
}: {
  row: SheetRow;
  platform: "mac" | "other";
  as: "dl" | "div";
}) {
  const Term = as === "dl" ? "dt" : "div";
  const Keys = as === "dl" ? "dd" : "div";
  return (
    <div className="flex min-h-9 items-center gap-3 border-b border-og-border/60 py-1 last:border-b-0">
      <Term className="flex min-w-0 flex-1 items-center gap-2 text-sm text-og-fg-label">
        <span className="min-w-0 break-words leading-5">{row.title}</span>
        {row.desktopOnly ? <DesktopTag /> : null}
      </Term>
      <Keys className="flex shrink-0 items-center gap-1.5 text-xs text-og-fg-muted">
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
      </Keys>
    </div>
  );
}
