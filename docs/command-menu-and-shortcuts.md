# Command menu and keyboard shortcuts

Opengeni has one place that knows what a person can do in the app: the
**action registry**. The ⌘K command menu, the chat row's right-click and ⋯
menus, the chat header menu, the desktop menu bar, tooltips and the shortcut
cheat sheet all read from it. A shortcut, label or availability rule is written
once, so web and desktop cannot drift apart.

## Goals

- Every frequent action is one chord away, and every chord can be discovered
  without reading documentation: it is shown next to the action in ⌘K, in menus
  and in tooltips, and the cheat sheet (⌘/) lists them all.
- Finding a chat by title is instant and forgiving.
- A small set of keys. A chord exists only for something people do many times a
  day. Everything else is reachable through ⌘K.
- Web and the desktop app behave the same, except where the browser reserves a
  key.

- Everyone can change a key they don't like, and someone who changes nothing
  never notices that they could.

Not in scope: single-letter or sequence shortcuts (G then I), a global
quick-ask hotkey, and mobile.

## The action registry

An action is plain data plus two functions:

```ts
type AppAction = {
  id: string; // "chat.copyLink"
  title: string; // "Copy link"
  group: "navigate" | "chat" | "meetings" | "view" | "help";
  keywords?: string[]; // extra words ⌘K matches, e.g. ["share", "url"]
  icon?: LucideIcon;
  chord?: Chord | { web?: Chord; desktop?: Chord }; // per-surface when the browser reserves a key
  /** Hidden from ⌘K and menus when this returns false. */
  available(context: ActionContext): boolean;
  run(context: ActionContext): void | Promise<void>;
};
```

`ActionContext` carries the workspace, the chat the action targets (the open
chat for global use, the row's chat for row menus), navigation, the SDK client
and the surface (`web` or `desktop`). Chat actions such as pin, copy link,
rename, mark unread and archive are the same objects whether they run from ⌘K,
a chord, the row menu or the chat header, so a fix in one place fixes all of
them.

One key listener on the window dispatches chords. It ignores repeats and IME
composition, never fires while a modal other than ⌘K owns focus, and lets
text-editing keys through when focus is in the composer or another text field
unless the chord has ⌘ or Ctrl in it. Chords are matched on `KeyboardEvent.code`
so they work on every keyboard layout.

On desktop the menu bar owns the chords it shows. The page sends the registry's
menu-visible actions (id, title, accelerator, menu) to the shell over the
existing `commands` bridge; the shell builds the menu from them and sends the
action id back when an item or its key is used. The page's own listener skips
chords the shell already owns, so nothing runs twice. Older desktop builds keep
their static menu.

## The key set

These are the standard keys; people can change them (see "Your own keys").

Mac keys are written in Apple's order (⌃⌥⇧⌘). Punctuation keys also match the
character typed, so ⌘/ works on layouts where "/" needs Shift.

| Action | Mac | Windows and Linux | Notes |
| --- | --- | --- | --- |
| Command menu | ⌘K | Ctrl+K | Chats, Sites and actions in one list |
| New chat | ⌘N on desktop, ⇧⌘O everywhere | Ctrl+N on desktop, Ctrl+Shift+O everywhere | Browsers reserve ⌘N |
| Start recording (a meeting) | ⌃⌘N | Ctrl+Alt+N | Beside New chat's ⌘N, the same shape as Archive; see below |
| Copy chat link | ⇧⌘, | Ctrl+Shift+, | Linear's key for copying an issue URL |
| Pin or unpin chat | ⌥⌘P | Ctrl+Alt+P | Clear of the common browser shortcuts |
| Archive or restore chat | ⌃⌘A | Ctrl+Alt+A | Apple Mail's Archive key; browsers on Windows and Linux use Ctrl+Shift+A for tab search |
| Inbox | ⇧⌘I | Ctrl+Shift+I on desktop only | Browsers on Windows and Linux use Ctrl+Shift+I for developer tools |
| Previous or next chat | ⌥↑ / ⌥↓ | Alt+↑ / Alt+↓ | Sidebar order, like Slack |
| Previous or next workspace | ⌥⌘↑ / ⌥⌘↓ | Ctrl+Alt+↑ / Ctrl+Alt+↓, and Ctrl+Shift+PgUp / PgDn on desktop | The workspace picker's order, wrapping around. Arrows sit in the same place on every layout (⌘⇧[ and ⌘⇧] need ⌥ on Nordic keyboards and are taken by browsers); some Linux desktops keep Ctrl+Alt+arrows, hence the second key |
| Pinned chat 1 to 9 | ⌘1 to ⌘9 on desktop | Ctrl+1 to 9 on desktop | Browsers use these for tabs |
| Recent chat switcher | ⌃Tab on desktop | Ctrl+Tab on desktop | Browsers use these for tabs; see below |
| Find in chat | ⌘F | Ctrl+F | Exists today |
| Choose model | ⌃⇧M | Ctrl+Shift+M on desktop only | Opens the chat composer's model picker with focus in it; the key again (or Esc) closes it and typing carries on in the composer. Browsers on Windows and Linux use Ctrl+Shift+M (Chrome's profile menu, Firefox's responsive design mode), and AltGr+M types µ on Nordic layouts, so there it is in the command menu only. ⌃⇧M is free in macOS, Safari, Chrome and Firefox (Chrome's profile menu is ⇧⌘M) |
| Toggle sidebar | ⌘B (⌃⌘S also works) | Ctrl+B (Ctrl+Shift+S also works) | The common editor and chat-app key. Rich-text editors keep ⌘B for bold, so the desktop menu bar shows the platform's standard key |
| Toggle workspace panel | ⌥⌘B | Ctrl+Alt+B | The right-hand panel; VS Code's key for its second sidebar |
| Shortcut cheat sheet | ⌘/ or ? | Ctrl+/ or ? | ⌘/ is Slack's key; ? is the one people try. ? counts only where nothing takes typing; see below |

With panes side by side, **Move pane left, right, up or down** (⌘K only, no
key) moves the focused pane past the pane beside it on that side, as dragging
its header to that edge does, so panes can be rearranged from the keyboard.

Desktop keeps ⌥⌘1 to 9 for switching accounts and ⌘[ / ⌘] for back and forward.
The page never takes a key the desktop menu bar uses: it handles its keys
first, so a shared key would silently disable the menu item. A test
(`apps/web/src/desktop-menu-keys.test.ts`) fails on any such overlap.
The workspace panel's tools therefore have no number keys; the panel's list
opens them.

**The question mark** is the one key without a modifier. It is matched on the
character typed, so it works wherever a layout puts it (⇧/ on US keyboards, ⇧+
on Nordic ones). Wherever typing goes somewhere it stays a question mark, also
in an empty field: text fields and the composer, rich-text editors, spreadsheet
cells, terminals, remote screens and embedded pages. The desktop menu bar shows
⌘/ and never owns ?, or no text field could type it.

**Start recording** is the Meetings page's Start recording button, from
anywhere: it shows Meetings and starts recording with that page's defaults
and any title already typed there (otherwise the meeting is named after when
it starts), asking for the microphone the same way. A recording started with
the button meanwhile uses up the waiting start. While a recording is going it
reads "Go to recording" and shows Meetings in the workspace on screen, where
the recording bar is, instead of starting a second one, as a desktop call
notification's Record does. "Stop recording" (⌘K and the desktop File menu,
no key, so a stray press never ends a meeting) stops it and opens the meeting
in the workspace it was recorded in. Where nothing records meetings (an
embedded chat without the recorder) or the browser can't record (the page
shows "This browser can't record" instead of the button), ⌘K and the cheat
sheet leave both out and the desktop File menu greys them out; the menu also
greys out Stop recording while nothing records.

Why ⌃⌘N and Ctrl+Alt+N: N sits beside New chat's ⌘N, and the per-platform
shape is Archive's (⌃⌘A, Ctrl+Alt+A). Neither macOS nor Safari, Chrome, Edge
or Firefox uses ⌃⌘N, and Ctrl+Alt+N is free in those browsers and in the
Windows, GNOME and KDE defaults. On Nordic and other Windows layouts AltGr
reports as Ctrl+Alt, and AltGr+N types nothing on Norwegian, Swedish, Danish
and Finnish layouts. Where a layout does type a character with AltGr+N (ń on
Polish), the page ignores the key, as for every Ctrl+Alt chord; in the
desktop app the menu bar owns the key, as for Archive. Turned down: ⌥⌘N
(Safari's New Window when tabs are preferred), ⌥⌘R and Ctrl+Alt+R (Firefox
Reader View, Safari's Reload from origin), ⇧⌘M and Ctrl+Shift+M (Chrome's
profile menu, Firefox's responsive design mode), ⌥⌘M (macOS Minimize All) and
Ctrl+Alt+M (AltGr+M types µ on Nordic Windows layouts).

**Control+Tab** switches between recently viewed chats in the desktop app.
Browsers keep Control+Tab for switching tabs, so on the web it never reaches
the page. A quick press opens the chat you viewed before this one, and pressing
it again comes back, so two chats can be flipped between. Holding Control shows
the recent chats (at most ten, most recently viewed first) in the middle of the
window; each Tab moves down the list, Shift+Tab moves up, and letting go of
Control opens the highlighted chat. Esc, a click outside the list or leaving
the window cancels. The list only appears after a short delay, so a quick
press never flashes it. Archived and subagent chats are left out. On Windows
and Linux, Ctrl+Tab does the same.

The recent chats span all of the person's workspaces, so Control+Tab also
jumps back to a chat in another workspace; such chats carry a small tag with
their workspace's name, and opening one switches to that workspace. Chats in a
workspace no longer open to the person are left out. The list is kept per
person in local storage (`opengeni.recentChats.<subject>`); older per-workspace
lists merge into it on first read.

## Your own keys

"Customize" in the shortcut overview lists every action, also those without a
key. A person can give an action another key, remove its key, put one action
back or put everything back. The new key replaces all of that action's keys,
and it shows wherever the old one did, since every surface asks
`resolveShortcuts` (`lib/actions/custom-shortcuts.ts`) and none reads the
registry's keys itself: ⌘K, menus, tooltips, the overview, the desktop menu bar
and the key listener.

- **Only changes are stored**, by action id, so everyone else gets a better
  standard key when a release brings one.
- **Mac and Windows/Linux are kept apart** and saved one at a time. Their
  modifiers differ, and so do the keys their systems and browsers use.
- **It belongs to the person.** The account holds it
  (`/v1/me/keyboard-shortcuts`), and each browser keeps a copy so keys work from
  the first press. A change that can't be saved works at once, says that it
  isn't saved yet and is tried again. Without accounts, or on an older server,
  changes stay in that browser. An embedded app has no "Customize": the page
  around it decides, and it always has the standard keys.
- **A key belongs to one action.** Choosing one in use says by what, and moves
  it only when asked. A standard key gives way and comes back when it is free;
  someone who had chosen it for another action gets that action's standard key
  back.
- **Keys with another owner are refused, with the reason**
  (`lib/actions/key-owners.ts`): typing and text editing, the browser, the
  system, and the app's own fixed keys (Settings, zoom, back and forward,
  accounts). A shortcut needs ⌘, ⌃ or Ctrl, or ⌥/Alt with a key that types
  nothing. The browser's keys can be chosen in the desktop app; a browser then
  goes on with the standard key. A test checks that nobody can choose a key the
  desktop menu bar has, and that no standard key is refused.
- **Recording** (`lib/actions/shortcut-recorder.ts`) stores the physical key,
  as the registry does. Punctuation is stored by its character, so ⌘/ pressed as
  ⇧7 on a Nordic keyboard is the same shortcut everywhere. A key whose letter
  `code` doesn't say (Ø) keeps its own name. While recording, the page takes every
  key first, so nothing else runs; Esc cancels, and Tab and Enter still reach the
  panel's buttons.
- **Fixed:** pinned chats 1 to 9 (a row of numbers) and the recent chat switcher
  (it works by holding Control). "?" follows the overview's own key and goes when
  that is removed.
- **In the menu bar**, keys Electron has no name for in older apps (Ø, Page Up)
  work on the page but aren't shown.

Shortcuts that work in every app on the computer, such as dictation, are set
under This computer in Settings; the overview links there in the desktop app.

## Workspaces

The workspace picker at the top of the sidebar lists every workspace open to
the person, grouped by organization: the default organization first, then by
name, and each organization's workspaces by name. ⌥⌘↑ and ⌥⌘↓ walk that same
list, wrapping around, and the picker shows the keys at its foot. ⌘K finds
workspaces by name too, and "Switch workspace…" (also in the desktop Go menu)
turns ⌘K into a workspace list: type to filter, Enter switches, Esc goes back.
The sidebar, its pins and its order stay per workspace.

## The ⌘K menu

Opening it is instant: no request is made before it appears.

- **Empty query:** recent chats you opened (most recent first, topped up from
  the top of the sidebar), then actions for the chat you are in (copy link,
  pin, rename, fork, mark unread, archive, never archive automatically) with
  their keys, then general actions (new chat, start recording, find, inbox,
  search messages, switch workspace, sidebar, shortcuts). Recent chats include other workspaces,
  tagged with their workspace. Between recent chats and the chat's actions,
  "Recent Sites" lists at most three of this workspace's Sites, most recent
  activity first (conversations, a new version, or the person opening it),
  from the Site rows the sidebar has loaded; the Site on screen is left out.
  Where the app has Meetings, "Recent meetings" follows with this workspace's
  three newest meetings (the one on screen left out). The menu asks for them
  each time it opens and shows the last answer at once, so it still opens
  without waiting. On a meeting's page, "This meeting" offers "Ask about this
  meeting" (the cursor goes to the meeting's Ask field) and "Copy meeting
  link", and "Meetings" itself is among the general actions.
- **Typing:** results update on every keystroke from chats already loaded in
  the sidebar and recent list, ranked by how well the title matches. The server
  title search runs alongside and merges in chats the sidebar has not loaded,
  in this workspace and in up to nine of the person's other workspaces (the
  ones used most recently first), each joining as it answers. Chats from other
  workspaces rank just below equal matches here and are tagged with their
  workspace; opening one switches workspace. Actions that match appear in
  their own group with their keys, and workspaces whose name matches in theirs.
- **Sites:** this workspace's Sites whose title matches appear in a "Sites"
  group (at most five), ranked like chat titles, right after the chats (chats
  always come first; with no matching chats, Sites take their place). The Site
  rows the sidebar has loaded (the same rows it shows) answer instantly; from
  two characters, the artifact catalog's Site title search
  (`GET /v1/workspaces/:workspaceId/artifact-catalog?kind=site&q=…`, active
  Sites only) merges the rest as it answers, with the catalog's access checks.
  So the menu lists only Sites the person can already see in the sidebar or the
  catalog, never another person's Only me Site. While the next answer loads,
  the last answer's Sites stay listed if their title still matches. Hostnames
  are not matched: reading a Site's publication needs Site manager access. A
  failed Site search leaves the rest of the menu as it is; a workspace that
  refuses access is not asked again until the menu opens next. Enter opens the
  Site in the app's Site view, as its sidebar row does (the desktop app too);
  ⌘/Ctrl+Enter on the web opens it in a new tab.
- **Meetings:** where the app has Meetings (the console and the desktop app,
  also in a browser that can't record), a "Meetings" group (at most five)
  follows the chats and Sites, or takes their place by match when there are
  none. A meeting is found by its title (the newest meetings answer
  instantly), and from two characters the meetings list
  (`GET /v1/workspaces/:workspaceId/recordings`) is asked three ways at once:
  `query` (every word in its title or current transcript), `person` (someone
  who spoke, by part of their name) and, when the whole query is a date,
  `startedFrom`/`startedTo`. Dates read English and Norwegian words: "today",
  "yesterday", "i går", a weekday ("friday" is the latest Friday, today
  included; "last friday" and "forrige fredag" the one before today), "this
  week", "last week" (weeks start on Monday), a month written out ("october",
  the latest one), and a day of a month ("30 oct", "oct 30", "30. oktober",
  "30.10", "30.10.2026", "2026-10-30"; without a year, the latest one). Bare
  abbreviations ("man", "jan") are not dates on their own, since they are
  often words or names. A speaker match ranks above a date match ("August"
  is a name and a month), a date above title words, and words found only in
  the transcript last. The list's own access rules apply, so the menu shows
  only meetings the person can already open. Enter opens the meeting's page;
  ⌘/Ctrl+Enter on the web opens it in a new tab. On a meeting that takes
  questions, the row above "Search messages for …" is "Ask about this
  meeting: “…”", which asks the typed question as the meeting's Ask field
  does (a new chat with the meeting attached).
- **Fork chat:** forks the chat on screen from its latest message, the same as
  the fork button under a message, and opens the same confirmation.
- **Ranking:** whole-title prefix, then a word in the title starting with the
  query, then substring, then all query words found in any order, then letters
  in order, read as an abbreviation that starts words (so "kbsh" finds
  "Keyboard shortcuts"). Those letter guesses only show when nothing matches
  properly, so "pin" lists the pin action and not every title with p, i and n
  in it. Ties go to the chat updated most recently. Archived chats are
  included last and marked.
- **Message text:** the last row is always "Search messages for “…”", which
  opens the existing full-history search with the query filled in. Full-history
  message search stays where it is; it is no longer on the path for finding a
  chat by name.
- **Keys inside the menu:** ↑ ↓ move, Enter opens, ⌘Enter opens the chat in a
  new tab on web or window on desktop, Tab on a chat shows its actions (pin,
  copy link, rename, archive; for a chat in another workspace, open and copy
  link), Esc closes.

The server title search changes from one literal substring to matching each
word: a chat matches when every word in the query appears in its title or first
message. This keeps today's behaviour for single words and fixes multi-word
queries in a different order.

## Discoverability

- Every menu item and button tooltip for a registry action shows its key, read
  from the registry.
- ⌘/ or ? opens the cheat sheet, and closes it again: the registry's actions with chords, grouped, in the
  person's platform notation. ⌘K shows "Keyboard shortcuts ⌘/" as an action, and so do the account menu's
  Help & feedback (not on phones) and the desktop Help menu.
- Copy link and pin are added to the chat header's menu as well as the row
  menus, from the same actions.

## Where the code lives

- `packages/react/src/app/lib/actions/`: the registry, chords, matching, the
  window listener and ranking.
- `packages/react/src/app/components/command-menu/`: the ⌘K menu and the cheat
  sheet.
- `packages/desktop/src/main/menu.ts`: builds the menu bar from the actions the
  page reports, with the current static items as the fallback.
- `apps/web/src/lib/keyboard-shortcuts-account.tsx`: keeps a person's own keys on
  their account.
- `packages/db`: the word-based title search and the person's own keys.
