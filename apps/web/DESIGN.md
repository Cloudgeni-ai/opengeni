# Opengeni web UI spec

The binding UI spec for `apps/web`. Every new or rebuilt screen follows it. Where it and older
code disagree, this file wins; bring the code in line when you touch it.

- Live reference: the DEV-only component studio at `/dev/ui-kit` (`bun run dev:web`, then
  `http://homeserver:3140/dev/ui-kit` or your dev URL). Every primitive below is shown there with
  its states, and the Pages group shows whole pages built from these decisions.
- Primitives live in `packages/react/src/ui/` and are imported as `@opengeni/react/ui/<name>`, so
  the web app and every embedded Opengeni surface draw the same controls. Reuse them. If a pattern
  will appear on a second route,
  extract it into the shared primitives before shipping the second copy.
- Decided 27 Sep 2026 by Bendik. The kit keeps the retired alternatives visible for the history,
  marked with the "Decided" tag on the chosen one.
- Sharp look, decided 26 Nov 2026 by Bendik: polished black, higher contrast, a solid primary
  button and no decorative gradients anywhere. Section 2 holds the values;
  `packages/react/test/design-token-contrast.test.ts` checks them and
  `packages/react/test/no-decorative-gradients.test.ts` keeps gradients out.

## 1. Principles

1. **Flat lists, one detail page.** A resource is a row. Clicking the row opens its own page where
   everything about it lives. At most one level of disclosure, never a card inside a card.
2. **Pages by default, panes when the person arranges them.** Nothing slides in on its own.
   Opening, creating and editing happen on full pages in the content area with a "← Back to list"
   link, like Claude's and Codex's settings. Panes appear only when the person asks for them: a
   chat opened to the side (⌥-click or dragged onto the right half), a chat beside an app, or one
   tool in the session panel picked from its quiet list. Panes stay calm: a plain title, ⋯ and ×,
   no status and no highlighted tab strip, and the arrangement is remembered. Phones and embeds
   keep one pane. Small centered modals are only for short confirmations and one-field prompts
   (section 8).
3. **One row anatomy everywhere.** Leading tile, title (with an optional small chip), one line of
   quiet meta ("by Maja Berg · Read-only IAM credentials…", truncated), a right-aligned date and a
   ⋯ menu or chevron.
4. **One primary action per region.** The loudest thing on a page is the thing most people come to
   do. Secondary actions go in the ⋯ menu.
5. **The control follows the meaning.** See section 5.
6. **Product words, not system words.** Name the product and the outcome ("Connect Gmail",
   "Replace value"). Scopes, IDs, enums, endpoints and registry names go behind one collapsed
   "Technical details" or disappear.
7. **Show the truth, or nothing.** Hide what the deployment can't do. When something is
   unavailable, say why and who can fix it. Never show a count, status or label the data can't back.
8. **One status language.** Dot plus label, sentence case, one tone table. Plans, scopes and types
   are metadata chips, not statuses.
9. **One frame.** One page header, two content widths, a small type scale, radii 10 / 14 / 16, a
   4px grid. Every destination appears once, with one name and one icon.
10. **Destructive means explicit.** Confirm with the real name, the real consequences and what
    depends on it. When something can't be deleted, say what blocks it before the click, in
    place of the action: no ghosted Delete button next to the reason.
    Reversible actions (remove access, archive, restore from history) use an Undo toast instead
    of a dialog.

## 2. Tokens

Use the Tailwind semantic names only. No raw hex, no `var(--og-x, #fallback)`, no shadcn aliases
(`bg-background`, `text-muted-foreground`, `bg-accent`), no `dark:` overrides inside
the shared primitives, no `text-[10px]` / `text-[11px]` literals.

| Token | Use |
| --- | --- |
| `bg` | Rail and page chrome. Inside the content pane `bg` resolves to `canvas` |
| `canvas` | The main content pane beside the rail or settings rail (`data-canvas`) |
| `surface` | Inputs, dialogs, menus, outline buttons |
| `surface-2` | Chips, segmented track, the detail page aside card |
| `surface-3` | Pressed, open |
| `hover` | The one hover: rail and settings-rail items, session and folder rows, list rows, suggestion cards, menu rows (highlight and keyboard focus), ghost buttons. A translucent `fg` wash, never a solid grey |
| `selection` | Selected and active: the open session row, the active nav item, a selected list row; also the secondary button fill. Always a clear step stronger than `hover` |
| `border` | Every hairline |
| `border-strong` | Outline hover |
| `fg` | Titles, labels, the active nav item |
| `fg-label` | Things you act on in navigation and lists: rail and settings-rail items, session titles, their icons. A hair under `fg`, never muted |
| `fg-muted` | Descriptions, meta lines, secondary button text, section labels in a rail |
| `fg-subtle` | Quiet meta, placeholders, separators |
| `brand` | Neutral grey: icon, focus, active tab bar, selected ring. Never blue. Text links use `og-link`, not `text-brand` |
| `primary` | The filled primary button only (solid: `primary` fill, `primary-foreground` ink, `primary-border` edge, `primary-hover`) |
| `switch-track` / `switch-thumb` | A switch that is off |
| `status-idle` | Green: Connected, Active, Succeeded, Installed |
| `status-waiting` | Peach: Needs you, Needs reconnect, Pending review |
| `status-running` | Amber: Running, Syncing |
| `danger` | Red: Failed, Expired, destructive actions |
| `session-update` | Teal: unread-chat dots and Following up markers only. Not a lifecycle color or navigation accent |

**Titles are never grey.** Every title, heading, row title, notice title, empty-state title,
card title, form label and legend is `fg`. `fg-muted` and `fg-subtle` are only for descriptions,
meta, placeholders and counts.

**Links are underlined.** The palette is grey, so colour alone cannot mark a link. Every text
link (an anchor, or a button that reads as a link: "Learn more", "Use default", "Reset to
Member", a link in chat) uses the `og-link` utility from `@opengeni/react`: `accent-strong` ink
with a resting underline at 45% of the link's own colour, which turns full ink on hover and on
keyboard focus (plus the focus outline). Never a hover-only underline. A meta link may set
`text-fg-muted` next to `og-link` and the underline follows it. Row titles that open a page,
nav items, menu rows, tabs and ghost buttons are not text links and stay un-underlined.

The palette is neutral grey everywhere (no blue or slate tint): sharp, high-contrast, polished
black in dark. Color appears only in hued icon tiles, the status hues, text links and the
unread-chat / Following up markers (`session-update`: light `#0f766e`, dark `#5ad4c5`).

**No decorative gradients.** No gradient, glow or wash on the rail, cards, headers, empty states,
banners or buttons; every surface is a solid token. The only gradients left are functional and
listed in `packages/react/test/no-decorative-gradients.test.ts` (fade masks that hide overflowing
text, chart area fills, loading shimmers, the hover-layer utility and brand marks). Adding a new
one fails that test until it is on the list with its reason.

| | Light | Dark ("polished black") |
| --- | --- | --- |
| `bg` (rail, chrome) | `#f7f7f7` | `#141414` |
| `canvas` (content pane) | `#ffffff` | `#0d0d0d` (darker than the rail) |
| `surface` / `surface-2` / `surface-3` | `#ffffff` / `#f2f2f2` / `#e9e9e9` | `#1a1a1a` / `#232323` / `#2c2c2c` |
| `hover` | `fg` at 6% (`rgb(23 23 23 / 0.06)`) | `fg` at 8% |
| `selection` | `#e6e6e6` | `#303030` |
| `text-selection` (selected text, not rows) | `#3884ff52` | `#488ceb70` |
| `border` / `border-strong` | `#e4e4e4` / `#c9c9c9` | `#363636` / `#4a4a4a` |
| `fg` / `fg-label` / `fg-muted` / `fg-subtle` | `#171717` / `#2e2e2e` / `#525252` / `#6b6b6b` | `#f5f5f5` / `#e3e3e3` / `#a6a6a6` / `#8c8c8c` |
| `brand` (accent) / accent-deep / accent-fg | `#545454` / `#383838` / `#ffffff` | `#c4c4c4` / `#d5d5d5` / `#171717` |
| `primary` fill / ink / edge | `#171717` / `#ffffff` / `#171717` | `#f2f2f2` / `#171717` / `#f2f2f2` |
| `status-waiting` / `running` / `idle` | `#8c5524` / `#716122` / `#237058` | `#e9ab77` / `#d5bd72` / `#83cbb0` |
| Hued tile glyph (oklch L / C) | `0.52` / `0.15` | `0.8` / `0.13` |

Dark surfaces step up clearly: canvas (page) `#0d0d0d`, rail `#141414`, cards and inputs
`#1a1a1a`, raised fills `#232323` and `#2c2c2c`, all solid. Every text token keeps 4.5:1 as 11-12px
text on the canvas, the rail, `surface` and `surface-2`, and `fg`, `fg-label`, `fg-muted` and the
status hues keep it on the selected row too. On a raised fill (`surface-3`, `selection`, the hover
wash) `fg-subtle` becomes `fg-muted` by itself: the fill utilities say so in `styles.css` and
`app.css`. A raised fill they don't paint (`bg-surface-3/90`, a `var()`) adds `og-raised`. Titles stand
well apart from body text: `fg` is at least 2.5:1 against `fg-muted` in luminance terms in both
themes. `design-token-contrast.test.ts` checks all of this from `tokens.css`.

**Hover and selected.** There is one hover, the `hover` token: `fg` mixed into transparent (6% in
light, 8% in dark). Because it is translucent it darkens (light) or lightens (dark) whatever sits
under it by the same step - the rail, the canvas, a card, a menu panel. Use `hover:bg-hover` on transparent rows and items; on
something with its own fill (a suggestion card) keep the fill and add the wash as a layer with
`hover:hover-layer`. Selected and active is a separate, stronger, opaque state: `selection` fill,
`fg` text, plus the brand bar (nav) or the `brand/20` edge (session row). A selected item keeps its
fill on hover. A roving keyboard tab stop shows the hover wash only while it holds focus.

**Buttons.** Primary: a solid button (light: `#171717` fill, white text; dark: `#f2f2f2` fill, ink
text), no shadow, hover mixes 15% ink into the fill. Secondary:
`selection` fill, `fg-muted` text. Outline: `surface` fill, `border`, `fg` text. Disabled: 50%
opacity for every variant, and only with a visible reason nearby (section 6).

**One primary per region.** The single most important action in a region is the solid
primary; everything else there is the white outline, and tertiary actions are ghost or links. A
region is a page header, a section, an empty state, a dialog footer, a banner or notice, a form
page footer, or a menu.

- Primary: the page header's create or connect action ("New schedule", "Create API key", "Invite
  people"); a section's add action when the header has none for it ("Connect account" on
  Organization > Models); the action in an empty state ("Connect account", "Create schedule", "Start
  your first session"); the confirm of a non-destructive dialog or form page ("Create schedule",
  "Save"); the unblocking action in a notice, banner or menu ("Connect a model", "Open Models",
  "Reconnect", "Reload now").
- Outline: row actions (Rename, Make primary, Replace value), a second action
  next to a primary, Cancel and Back. Destructive confirms use the destructive variant; a delete
  entry point is outline with danger text.
- Never two primary buttons in one region, and no other inverted (`fg`-filled) buttons: the solid
  fill means "the one primary here". Selected chips and filters use `selection` with `fg` text,
  not an inverted fill.

**Rail and signed-out pages.** The main rail and the settings rail use `.og-rail-glow`, a solid
`bg`; the signed-out pages use `.og-page-glow`, a solid `canvas`. The class names are historical:
neither paints a glow.

**Icon tiles.** A thing with a real logo shows it (`LogoTile` `src`; event sources fall back to
bundled GitHub and Gmail marks). Things without one get a hued tile (`LogoTile` `hue`): the glyph
in the hue, the fill at 16% of it and the edge at 30%. Agents keep their avatars; apps get their
own hue from their id or template key (`logoTileHue`), like agents; each Get started setup has
its own. Plain grey tiles stay for generic objects (keys, variables, page headers of settings).

Grey (`fg-subtle`) is Paused, Disabled, Not connected, Revoked, Off. Always a dot plus a
sentence-case label; never color alone.

**Only states that need attention are shown.** A healthy object carries no status: no green
"Connected" or "Active" badge on a row or a page header. Show Needs reconnect, Paused, Out of
usage, Failed and the like; when nothing is wrong, the badge is simply absent. Green stays for
results the person just caused or is waiting on (Succeeded, Installed).

## 3. Type scale

Inter Variable with `cv11 ss01 ss03`; JetBrains Mono for IDs, code and key prefixes only.

| Role | Size / line | Weight | Notes |
| --- | --- | --- | --- |
| Page title, detail page title | 20 / 28 | 600 | -0.012em tracking (every heading) |
| Dialog title | 18 / 26 | 600 | -0.25px |
| Section heading | 16 / 24 | 600 | -0.2px; one step above row titles so a section never reads as a setting |
| Row title | 14 / 20 | 600 | `fg`; list rows and catalog rows |
| Tab, button, label | 14 / 20 | 500 | `fg` |
| Rail and settings-rail items, session titles | 14 / 20 | 400 | `fg-label`; the active item is marked by its fill and bar, not by weight |
| Body, page subtitle, meta line under a detail title | 14 / 20 | 400 | `fg-muted` |
| Description, help | 12 / 18 | 400 | `fg-muted`, 2-line clamp in rows |
| Meta, chip, count | 11 / 16 | 500 | `fg-subtle` or a tone |
| Mono | 12 / 18 | 400 | IDs, code, key prefixes only |

Retired: 13 and 10px text, 16px anywhere but section headings, uppercase tracked group labels,
opacity-muted text.

## 4. Spacing, radius, elevation, frame

- Spacing: 4px base, steps 4, 8, 12, 16, 24, 32, 44.
- Radius: 10px controls (buttons, inputs, nav items, logo tiles, segmented track); 14px rows,
  search field, cards, the detail aside card; 16px dialogs and popovers; full for chips and pills.
- Two widths: **standard** 960px (settings, detail pages, resource lists) and **wide** 1136px
  (catalogs, dashboards). Form pages use one 640px column, left-aligned in the 960px frame so the
  back link and title sit where the detail page puts them.
- Header rhythm: title top 24, subtitle +4, then 16px of space and no hairline under the header
  (the title and the first section breathe instead; `divider` draws one only where a page needs
  it). On settings pages the first section heading sits 32px below that. Tabs are 44px tall
  with their own rule; first section 44 below the tab rule.
- Sections: heading to description 4, to content 12. **In settings (workspace and
  organization), every section is a grouped card**: the heading and description sit outside,
  above; the rows sit in one card (1px `border`, radius 14, `surface`, 20px side gutter, 4px top
  and bottom) split by inset hairlines, and sections are 32px apart with no rule between them. A
  resource list (people, workspaces, API keys) is not a setting: it sits on the page without a
  card, exactly as on Automations (see Lists below). A Notice among
  the rows loses its own box (never a card in a card); a section whose rows render nothing shows
  no empty card. The settings shell sets this (`SectionVariantProvider variant="group"`); pages
  don't choose it. Outside settings, sections stay open: one hairline with 24 above and below,
  no boxes.
- **Dependent settings are a sub-selection under their parent.** A setting that only applies
  while another is on (Voice input > Transcription provider, Try another provider) appears only
  while the parent is on, indented 20px under it (48px under a control-left row, in line with its
  label), with no hairline between the parent and its children or between the children, and no
  guide line; the hairline comes after the whole group. Children keep the ordinary row type
  (title, description, control on the right) with tighter spacing (44px rows, 8px padding). A
  large group of dependent rows becomes its own card with its own heading instead.
  `SettingRow` children render this way.
- A block that is not a SettingRow list (e.g. "Linked product access") takes the same heading
  plus card treatment; its empty or loading line is a row inside the card.
- **Never a card inside a card.** Nothing inside a settings card draws its own box: a list is
  rows split by the card's hairlines, a Notice, an inline form, a one-time secret or Technical
  details is a row with no border of its own, and choice cards become flat
  radio rows (radio, title, consequence line) on the card's text column; the filled radio marks
  the choice, with no fill or inset of its own.
  `ChoiceCards` and `ListRow` do this themselves when they sit in a card. A section whose content
  is a single boxed control (a large textarea, a code editor) stays open (`variant="open"`): the
  control is the card. A form dialog or sheet opened from a card starts fresh (`FormDialog` and
  `Sheet` wrap their content in `SectionFrameReset`; a plain `Dialog` that shows lists or choices
  does the same itself, so the startup bundle doesn't carry the section context).
- **Lists sit on the page, never in a box.** Every list (automations, agents, apps, workspaces,
  people, secrets, connections, machines, keys) is the same: rows directly on the page, split by
  quiet hairlines, with no card, outline or fill around the list, in the app and in settings
  alike. `RowList` does this itself; don't wrap a list in a bordered `div`. Only an embedding
  product that wants a boxed list opts in with `card`. A list inside a card never draws a second
  one.
- Rows: catalog 76px (40px tile, 2-column grid at 720px+, for discovery); resource 64px (32px
  tile, one column, hairline dividers, for things you own). **Every row in a list has the same
  height.** A resource row is its title plus ONE secondary line: the description and the meta
  facts share it and truncate; a row without them centers its title in the same 64px. A status
  ("Suspended", "Invited · expires in 14 days", "Revoked") goes in `ListRow`'s `status` slot, at
  the right of the name area on wide lists and on the secondary line on narrow ones, never on an
  extra line. On a phone-width list the line keeps the description and one folded fact, or
  the status instead of the facts; a chip on the line never makes the row taller. Only a
  disabled reason may wrap. A short list of accounts on a settings
  page may use the 40px tile. Inside an open section a resource list is `flush`: tiles and titles
  line up with the section title, the hover bleeds 12px out with a 10px radius, and the hairlines
  stay inside the content edge.
- One control height: every control at the right end of a row (button, select or picker trigger,
  segmented control) is 32px tall (44px on coarse pointers). Buttons and triggers share the
  secondary button's 10px radius and border; a model picker in settings uses the "field" trigger
  (model name, then the payer in muted text, never the reasoning effort, never a pill). Switches
  keep their own 20px size.
- Elevation: pages and rows are flat, hover is the `hover` wash. Dialogs: 1px border +
  `shadow-lg`. Menus: `shadow-md` (see "Menus and popovers" below).
- Focus: 2px ring in brand (neutral grey) at 55%, 2px offset. Motion: 120ms, color and opacity
  only.
- Rail: 240px in every mode, on solid `bg`. Nav item 32px, radius 10, 16px icon, 14/400
  `fg-label` (icon and text alike); hover = the `hover` wash; active = `selection` + `fg` + a 2x16px
  brand bar. Session
  titles and the "Sessions" heading are `fg-label` too; only true meta (timestamps, counts, "Show
  2 more", the empty note) is `fg-muted` or `fg-subtle`. The open session row is a selected row:
  `selection` fill, `fg` text and a 1px `brand/20` edge, radius 10; row hover is the `hover` wash. The
  settings rail follows the same rule, with its group labels in `fg-muted`.
- Rail top and footer: the top row is the mark and wordmark with the collapse toggle (a ghost
  icon button, chevrons) at its right end; collapsed, the toggle sits under the mark. The footer is
  one row: the account button (16px avatar-sm plus the name in 14/400 `fg-label`, one target, a
  10px `status-waiting` dot on the avatar while organization invitations are pending) and a
  Settings gear (cog icon, tooltip "Settings", one click to the current workspace's settings).
  Collapsed, the avatar and the gear stack. The rail footer holds nothing else: no feedback, help
  or collapse buttons.
- Account menu (opens up from the footer, 16rem): name and email header; Invitations with a count
  only while some are pending; New organization only for people who can create one; then
  Appearance (a submenu: Light, Dark, System, the chosen one checked) and Help & feedback (a
  submenu: Documentation when the deployment publishes a link, Keyboard shortcuts except on phones,
  Send feedback when the person may send it) and Desktop app (a submenu: the download for this computer, Copy install command on
  Mac and Linux, and All downloads; hidden inside the desktop app and on phones); then Sign out. It has no Settings row (the footer gear is that) and no Personal
  settings or Privacy preferences: both live in Settings > Your account (Privacy preferences only
  where analytics consent is configured). Deployments with browser accounts keep the same footer
  and put their account list and "Add another account" first in the same menu.
- Every page works at 390px wide with no horizontal scroll and 44px touch targets on coarse
  pointers.

### Menus and popovers

One surface and one row for every menu, in both themes: the workspace picker, the project folder
picker, the composer "+" menu and its drill-ins, the model and voice pickers, row and header ⋯
menus, right-click menus, selects, comboboxes and hover cards. The classes live in
`packages/react/src/ui/menu-styles.tsx` (the older SDK components mirror them in `packages/react/src/lib/menu-styles.ts`);
the Radix primitives (`dropdown-menu.tsx`, `context-menu.tsx`, `select-menu.tsx`) already apply
them, so a call site sets a width and nothing else.

- **Panel:** `surface` fill (`--color-popover` is `surface`, never `surface-3`), 1px `border`,
  16px radius, `shadow-og-md`, 6px inset. No second border, tint or shadow on a call site.
- **Row:** 32px (44px on coarse pointers), 10px side padding, radius 10. A 16px icon in
  `fg-muted`, 10px gap, then the label in 14/400 `fg`. Hover and keyboard focus are the same
  `hover` wash (the app-wide hover token); menu items draw no focus ring (triggers and plain buttons keep theirs).
  Disabled is 50% opacity; destructive is `danger` text and icon.
- **Right side**, in this order: meta (a count or the current value, 12px `fg-muted`), then a
  16px chevron in `fg-muted` for a row that opens a submenu, or the check. **The chosen option
  gets a 16px `fg` check on the right**, never a tint, bold label or left-hand dot; every option
  of a choice list reserves the check's slot so meta lines up.
- **Group heading:** 12/500 `fg-muted`, sentence case (never uppercase). **Separator:** one
  `border` hairline inside the 6px inset, 6px above and below.
- **Create action** ("New project", "Add repository URL"): an ordinary
  row with a plus icon and `fg` label, last in the list it adds to, with no separator before it.
- **Drill-in (submenu inside the same panel):** a header with a 32px back button (chevron-left)
  and the title in 14/500 `fg`, over a hairline. Radix side submenus use the same panel.
- **Empty, unavailable:** one plain sentence (or a 14px line plus one 12px reason) in
  the panel, never a card, dashed box or icon tile. Say it once, and hide an action that can't
  work. A failed load or background update adds one inline "Try again" link to that sentence.
- **Lists refresh themselves; a menu has no Refresh row.** Opening a menu shows the kept rows at
  once and updates them in the background (throttled, at most once per 30 seconds). When the
  person leaves for another flow that changes the list (GitHub installs, choosing repositories,
  the GitHub settings page), the list refreshes as soon as they are back, without the throttle.
- **Loading never shows inside an action menu.** A menu opens at its final size: its data and
  code are fetched before it opens (the composer warms every "+" drill-in when "+" is hovered,
  focused or idle, via `lazyComposerPanel`) and kept, so a reopen shows the last rows and a
  refresh updates them in place. Only a true first load shows skeleton rows at the final row
  height (`ComposerMenuRowsSkeleton`), never a "Loading…" sentence, and nothing behind the menu
  on the page says it is loading.
- **A new chat's setup sits above the message; the rest of its settings live under "+".** The
  composer bar holds only "+", voice, the model and Send. The strip above a new chat's message
  holds the choices people make once, before they type: the project it is filed in, where it
  runs (managed sandbox and its Sandbox Environment, or a connected machine and its folder) and
  who can see it. Each is a chip (icon, current value, chevron; the setting's name is its
  tooltip and accessible name) opening the same menu body "+" uses, shown only when there is
  something to choose. Repositories, connectors, secrets, usage limit and chat settings are "+"
  rows with the current value as right-side meta, each opening a drill-in. In a running chat,
  "+" > Runs on moves the chat to another computer, and the header names its compute only when
  it runs on someone's own machine. Workspace defaults for these are on workspace General > New
  session defaults.
- Tiles and logos in rows (workspace initials, organization, apps) fit the 16px icon slot so
  labels align; richer rows (connectors with a logo, name and account) keep the same padding,
  radius and hover and have no dividers between them.

## 5. Which control when

| Control | Use when | Never |
| --- | --- | --- |
| Switch | One on/off setting that saves immediately, including pausing a row in a list (a schedule's switch, not a Resume button). One exception: the single "all or pick" switch at the top of a form page that reveals the list below it ("Allow every model"); the page's Save commits it | Inside a form with a Save button otherwise |
| Segmented control | Up to about 5 mutually exclusive short options, always visible: one click, no menu. Filters, sorts and views | More than about 5 options, or long labels |
| Period | The time window of a page: a segmented control named "Period" ("7 days", "30 days", "90 days"). In the Console it sits top right in the page header, apart from the toolbar's filters, so two segmented rows never read as two tab bars. With more periods, the common ones stay segmented and the rest (hours, calendar, custom) sit in one "More" menu beside it | A menu for three or four periods |
| Choice cards | 2-3 options where each needs a consequence sentence | Simple filters |
| Select (menu style) | More than about 5 options or a dynamic list; model and role pickers with descriptions and payment source | Actions |
| Combobox | Long or remote lists that need search (people, repositories, time zones) | Fewer than about 8 options |
| Checkbox | Picking several from a set, inside a form with Save | Immediate on/off |
| Dropdown menu | Actions on one object (row ⋯: Replace value, Delete) | Choosing a value |
| Disclosure | Secondary options of the same object, one level ("Advanced", "Technical details") | Nested, or hiding the primary action. A right chevron means "opens", never "expands" |
| Navigational row | A setting that lives on its own page (Allowed models, Models it can serve): the whole row opens it, the current value sits muted by a chevron (`SettingNavRow`) | An Edit, Change or View button whose only job is to open a page |
| Detail page | Anything you open: see section 8 | A side sheet |
| Form page | Every create and edit flow | A side sheet, or an inline form that pushes the list down |
| Centered dialog | A short confirmation, a one-field prompt, or a short choice right before one action ("Pause agent work": a few options, Cancel and the action) | Anything with two or more fields, a long list, or tabs |

**No menu buttons for a choice before an action.** A button with a chevron that opens options
("Pause" > 30 min, 1 hour, Custom) hides the choice and mixes a menu with an action. Use a plain
button that opens a small centered dialog: a short choice list, one sentence on what happens, then
Cancel and the action as the primary.

## 6. Copy rules

- Name the product and the outcome: "Search, read, draft, and send email from your Gmail."
- CTA = verb + object: "Connect Gmail", "Replace value", "Add people", "Create schedule".
- No scopes, IDs, UUIDs, enums, tags, endpoints or registry names outside "Technical details" or a
  CopyField.
- Unavailable: say why and who can fix it, and disable or hide the action.
- Errors: what happened + what to do. Never a raw `Opengeni API 404 ... Reference: <uuid>` string;
  the reference goes in Technical details. Use `lib/api-error.ts`: `userErrorText` for toasts and
  form errors, `ErrorMessage {...apiErrorDetails(error)}` for a failed section (what happened, the
  advice, Try again, the reference behind Technical details).
- Permission refusals are not errors. A 403 or a missing permission replaces the rows with one
  calm muted line naming who can grant it ("Only workspace admins can manage webhooks. Ask a
  workspace admin for access."), with no red and no Retry (`isPermissionDenied` picks it). In a
  Personal workspace, where nobody administers the workspace, say where it can be done instead.
- One name per object across rail, title, back link, buttons and toasts. One noun per concept
  (schedule, not "scheduled task").
- Descriptions say what the setting does, and what Off keeps if that matters: "Summarizes long
  chats in a form another provider's model can continue. Off keeps new chats on Codex, with better
  memory of long conversations." Never spell out both states as "On: ... Off: ...". Details only
  some people need go in a tooltip.
- **No description that restates the label.** A page subtitle, section description or row
  description earns its place by adding something the label and value don't say. "General" does
  not need "The organization's name and ID"; a "Name" row shows the name, not "The name people
  see". Drop it rather than paraphrase.
- **Every settings card has a short heading, and it never repeats the page title.** Settings >
  General opens with a "Details" card (Name, Type, ID), not a headless card and not a
  "General", "Workspace" or "Organization" heading.
- The product is "Opengeni" (lowercase g) in every user-visible string: titles, labels, toasts,
  meta. Code identifiers, package names (`@opengeni/...`), env vars and URLs keep their own
  spelling.
- Sentence case everywhere. Plain dashes (-), never em-dashes. Dates as "Mon 28 Sep, 08:00" or
  "3 days ago" with the exact time on hover; never seconds, never ISO.
- No ellipsis in button labels: "Delete", "Pause", "Rename", not "Delete...". A button that opens
  a dialog is still named for what it does. Progress labels ("Saving…") and loading text keep it.
- Back links name the list they return to: "Secrets", "Models", "Your skills". The arrow is
  the icon, not a character in the label.

## 7. Lists and settings on one page

Learned on Settings > Models, 27 Sep 2026.

- **One flat list per kind of thing.** Connected accounts of every provider are one divided list.
  No group headers inside a list, no pool-wide controls between rows, no ⋯ menu floating above
  them.
- **Settings of a group get their own section, as setting rows.** "Spreading work
  across accounts", "Codex Apps": each row has exactly one control. A destructive action
  for the group ("Turn off Codex") is the last row, as quiet danger text (`SettingDangerRow`) that
  confirms in a dialog. Show them directly; don't fold two or three rows under an "Advanced".
- **No control for what the system decides.** When the product picks something automatically
  (which Codex accounts new work uses), say the outcome in one line above the list ("New work uses
  this workspace's Codex accounts together with the organization's accounts.") and mute what a
  saved explicit choice sets aside ("Not in use") instead of offering a switch people read as a
  filter. The line must match what placement actually does: picked automatically, both pools
  serve. A saved explicit choice shows truthfully in that line with one quiet way back ("Use
  automatically").
- **Unconnected options are not rows.** A provider you haven't connected is a choice on the
  Connect (or New) page, never a list row with its own Connect button. With nothing connected, the
  list becomes the empty state with the one Connect action.
- **The create/connect page is a list of rows** (logo, name, one line on how it works or who
  pays), each opening its own step. Not choice cards with a Continue button.
- **Navigate with the row, not with a button.** A setting that opens a page is a navigational row
  (section 5). Buttons on rows do something (Rename, Make primary, Turn on).
- **Edit pages for existing settings** show Cancel and Save only once something changed; until
  then the back link is the way out.
- **Empty lists carry their own action.** While a list is empty, its toolbar and the header's
  create action hide; the empty state holds the one action.
- **Tiles for kinds of object, words for types.** Every row has a leading tile, and the tile marks
  the kind of object (a collection, a file, an entry; a site, an image, a document). Types of the
  same object (Decision, Fact, Incident) share that object's tile and are a quiet word first in
  the meta line ("Decision · Staging runs on walrus-2…"), never an icon each.
- **Nothing to pick, nothing shown.** Hide a chip, filter or picker that has only one possible
  value or none.
- **One row per provider.** A provider with several connection modes is one row; its page lists
  the modes as outcomes ("Pay with your ChatGPT plan", "Pay per use with an API key").
- **Every model setting in one place: Organization > Models, with a scope picker.** Decided 1
  Oct 2026, reordered 13 Oct 2026, scope picker decided 13 Oct 2026 (Bendik). The page opens with
  **Models for: [Defaults ▾]**. Its top choice is "Defaults" (never "All workspaces": a workspace
  that changed a rule doesn't use it), with the hint "Every workspace uses these unless it changes
  a setting for itself. New workspaces start with them."; the other choices are the workspaces
  (each with its tile, the Personal workspace last, one the viewer can't manage disabled with the
  reason). Picking a workspace keeps the same page and section order but puts the picker on a
  tinted header with a soft "Workspace" chip and "Changes here apply only to Design. Anything not
  changed comes from the defaults." People who can't edit the defaults start on "Overview" (the
  providers their workspaces use). Never a back-link drill-in that looks like the same page.
  Sections, in order: **Model providers** (one list of everything that runs models: credits, the
  organization's subscriptions and keys tagged by where they're available, "Everyone in Acme",
  "Selected workspaces" or "Design preview only", each workspace's own tagged "Belongs to Design
  preview", and a person's own "Only you"; the description says how many need reconnecting; the
  action is "Connect provider"; rows keep their type: "ChatGPT Pro", "API key"), **New chats**
  (Default model, Allowed models, Context & compaction), **Using subscriptions** (one switch per
  provider with two or more subscriptions, "Spread work across Codex accounts", on spreads
  new chats, off starts them on the primary; Personal subscriptions with its fallback nested under
  it; Switch models when subscriptions run out with the fallback order nested under it; and a
  "What workspaces can change" row opening its own page of checkboxes, never a lock link on each
  rule). On the Defaults each rule says who uses it: "Used by every workspace" or "Used by 2 of 3
  workspaces · Research has its own (Off)", counted only when every workspace is read; a kept
  rule says "Used by every workspace. Workspaces can't change it." On a workspace each rule says
  where its value comes from, with the value: "Uses the default (On)", or "Changed for Design ·
  Use the default (On)" (one step back). Owners and admins then see **Workspaces with their own
  settings** (only workspaces that change something, each saying what in words: "3 models
  allowed", "Spread Claude work: Off", more than two rule changes counted), or "Every workspace uses
  the defaults."; others see every workspace they can open. Never show a table of every
  workspace's rules or raw setting keys. A workspace's settings are edited directly on its scope;
  its Codex and SuperGrok settings and the Codex Apps row follow the subscription rules. Pages opened
  from a workspace go back to it, named ("← Design preview").
- **Connect is for the organization.** Connect provider makes an organization account and asks
  which workspaces use it: all (new ones too) or selected ones, which is its "Available in". An
  account owned by one workspace is offered only to owners and admins, and only where it is
  genuinely needed, with the reason in place: Codex Apps, usage limit resets, an API key in a
  Personal workspace. Nobody else adds accounts; someone who can change a workspace's own account
  may still sign it in again or replace its key.
- **One "Available in" for every shared thing.** Model accounts, Connect provider, vaults and the
  Slack bot all use `WorkspaceReachFields`, which opens with its owner line ("Belongs to Acme.
  Organization owners and admins manage it.") and offers "All workspaces in Acme" or "Selected
  workspaces". A workspace's own thing always includes its home workspace, shown locked with the
  reason. Your own thing always works in your Personal workspace, which is never a row; you choose
  "All my workspaces" or "Selected workspaces". Organization things add a "Personal workspaces"
  checkbox where the provider supports them. Pickers that choose an owner (rigs, machines) or where
  a key or connected agent may act keep their own choices and reuse only `WorkspaceChecklist`.
- **Who sees Models.** Organization owners and admins: everything. Workspace admins: the
  workspaces they administer plus their own Personal workspace and, read-only, the accounts those
  use, with "Only organization owners and admins can add accounts." Members: only their own
  Personal workspace (its default model and Allowed models) and, read-only, the accounts it can
  use, with the same line. A key or service without a membership gets no Models page; a direct
  link says "Only admins manage models. Ask an admin to add one."
- **Toolbar pieces stay in the toolbar.** `ToolbarSearch` always sits inside a `Toolbar`. A `Select`
  in a narrow `SettingRow` gets a fixed width so the column doesn't jump between values.
- **One search field.** Every search box is `ToolbarSearch` in a `Toolbar`, search first and
  filters after it (a segmented filter in a `ToolbarGroup align="end"`), also inside forms and
  disclosures. `packages/react/test/one-control-per-job.test.ts` lists the few own fields and why.

### Resource pages

Learned on Knowledge, Schedules, Artifacts and Capabilities, 29 Sep 2026. The four read as one
system; a new main-rail page of things follows them.

- **One frame.** `PageHeader` with the rail icon, the title and a subtitle that adds something;
  on the right the page's one primary create action ("Add knowledge", "New schedule", "New
  artifact", "Add connection") and, when there is more, a ⋯ with the rest (Upload files, New
  collection, Learning). Never a second button with a chevron. Places on the page are underline
  tabs in the header; search, filters and the view toggle are a `Toolbar` 24px under them.
  Resource lists use the standard width, catalogs the wide one.
- **One row.** Tile, title (a scope chip only when it isn't the default), one quiet line (type
  word first, then where it came from or the text, truncating from the end), a status only when
  it needs attention (`status` slot), then the date as a right-aligned column and the ⋯ or
  chevron. Lists under a page header are `flush`, so tiles line up with the title and the
  search. What you have is resource rows; what you can add (Capabilities' Popular, Browse) is
  the catalog.
- **A healthy object carries no badge**, on its row or its page ("Active" is never shown).
- **Review is a list and a page per change.** Each waiting change is a row (what it is, where it
  came from, when); the row opens the change's own page (`?view=review&proposal=`), where the
  proposal reads as it will be kept: new text plainly, a change as prose with added text marked
  and removed text struck through. The page header holds the one action row: Reject and Edit as
  outline, Approve (or "Approve and next") as the primary, and a ⋯ for Open entry and Approve all
  from the same chat. A decision moves straight to the next change, and the last one returns to
  the list. Edit replaces the text with the form on the same page. The learning mode is not a
  line over the list: the page's ⋯ shows it ("Agent learning · Automatic") and opens Settings >
  Agent learning, and an empty Review says in one sentence why nothing waits, with Agent learning
  as its action. Settings > Agent learning links back to Review with what is waiting.
- **One home per scope for agent settings.** Decided 4 Oct 2026. Agent learning is always
  "Agent learning" with modes Off / Review first / Automatic. Workspace and private-chat
  defaults, and (owners only) the organization identity, are rows on Settings > Agent learning
  (in the Workspace section of the settings rail, Personal workspaces included; Knowledge's ⋯
  opens it); one chat's identity, capabilities and Agent learning are the session dock's Agent
  tab (Identity, Capabilities, Agent learning sections, each saying where its default comes
  from). Anything else that shows one of these settings is a one-line summary linking there.

### State and truth on a page

- **Workspace-wide state is a banner with its action.** A paused workspace shows one banner at the
  top of the affected pages with Resume in it, not a disabled control on every row.
- **On a paused object's page the primary action is Resume.** Everything else moves to the ⋯
  menu until it runs again.
- **Unrelated gaps never block editing.** A missing capability disables only the control that needs
  it, with the reason; the rest of the form stays editable.
- **Never claim a count you don't have.** Detail meta and "Used by" say "Checking use..." while
  unknown and fail closed (no count, no "Not used") when the check fails.
- **Loading never blinks.** Never show an empty state ("No … here") before that view's data is
  known. Switching a filter, period or tab keeps the previous content in place (dimmed only if the
  wait passes 250 ms) until the new data arrives. Another workspace, organization, signed-in person
  or entity (an agent) never shows the previous one's data, not even dimmed: it loads like a first
  visit or paints its own cached data. A skeleton appears only on a first
  load that takes longer than 250 ms. Use `LoadState` (`@opengeni/react/ui/content-swap`) and the
  shared cached reads (`useSharedQuery`) so revisits paint from cache and recheck quietly.
- **Say each fact once.** A detail page's aside must not repeat what the header already says
  (plan, owner, "Belongs to"). If the aside would only repeat the header, drop it. The header meta
  is one line ("ChatGPT Pro · Shared by Acme" or "ChatGPT Pro · This workspace"); an object you
  can't change says who can in one muted sentence ("Managed by your organization.") or, for those
  who can, one button to the place that manages it.
- **Name the organization or say "your organization".** Use its real name; never put a short id
  ("Org f011ba91") into a sentence.
- **Available, not hidden, when a server turns something off.** A provider this deployment has
  turned off stays on the Connect page, disabled, with "Not enabled on this server".

## 8. Pages, not sheets

This is the one rule people most often get wrong, so it has its own section.

**Anything you open is its own page.** A variable set, a Codex or model account, a person, an API
key, a schedule, a knowledge entry, a workspace, an environment. The list row navigates to a
URL (`/variable-sets/aws-production`, `/models/accounts/ops`), the page renders inside the content
area (the rail, or the settings rail, stays), and a back link returns to the list with its scroll
and filters intact.

The detail page anatomy (`@opengeni/react/ui/detail-page`, following Claude's skill page):

```
← Variable sets                                     DetailPage back
[tile] AWS production  [Organization]      [+ Add variable] [⋯]
       4 variables · Used by 1 schedule · updated 3 days ago
Variables 4 | Used by 1                              underline tabs
─────────────────────────────────────────────────
Main column: DetailSection ...        | Quiet aside card:
                                      |   Available to / Last change / ID
```

- `DetailPage` - the 960px column and the back link.
- `DetailPageHeader` - 40px `LogoTile` or avatar, 20/600 title, `chips` (StatusBadge, MetaChip),
  a `meta` line (pass an array; parts join with " · "), `actions` (at most one primary, then a ⋯
  menu that holds Rename, Delete, Disconnect), and optional `tabs` (`LineTabsNav` underline, with
  counts). Header actions are 32px with the 10px radius (`size="sm"` buttons, `RowButton`, and
  `MoreMenu` for the ⋯); the default 36px button is for a list page's `PageHeader` primary only.
- `DetailPageBody` - the main column of `DetailSection`s split by hairlines, and an optional
  `aside` (`DetailAside` + `DetailAsideItem`: "Created by", "Available to", IDs). The aside
  drops under the main column below 620px of content width. **It must not repeat header facts**;
  when it would, there is no aside.
- A single technical fact (one ID) is not worth a "Technical details" disclosure: put it in the ⋯
  menu ("Copy account ID") or on one quiet row. A disclosure holds two or more things.
- **Back returns where you came from.** A link into another scope (a workspace's settings ->
  organization settings, or back) passes its origin (`from` + `fromLabel`, `lib/return-to.ts`),
  and the destination's back link says and returns there ("← Design preview · Models"). Without
  it, Back goes to the page's own parent.
- Focus moves to the page title when the page opens in place; the title is focusable from script
  (`useFocusOnNavigation`). Back on the list, focus returns to the row that was opened.

**Settings is a mode of the rail.** Entering settings (the rail footer's Settings, any workspace,
organization or personal settings URL, and the Insights and runtime pages listed in the
settings rail) swaps the main rail for the settings rail, drawn by `SettingsShell`
(`components/settings/settings-sidebar.tsx`, sections from `settings-rail.tsx`): a back link that
leaves settings ("Back to sessions"), then the one workspace picker (the same component and menu as
the main rail's: workspace name, organization under it), then a "Search settings" field, then every settings page the person can
use in one rail, in three sections: **Workspace** (its settings and dashboards, then its runtime
pages), **Organization** (only the organization pages this person can use) and **Your
account**. Each section starts with a plain text header in 14/500 naming only the scope
("Workspace", "Organization", "Your account"): the picker already names the workspace and
organization, so headers don't repeat them (only where there is no picker, as for a workspace an
admin manages without access, does the header add the name as quiet 12px meta). These are the only
headings. Inside a section, pages fall into at most two groups set apart by space, never by a
second level of labels: Workspace = its settings and dashboards, then its runtime (Secrets,
Sandbox environments, Machines); Organization = the organization and its people (General, People,
Workspaces, Organization identity), then what it provides, pays for and protects (Models,
Integrations, Connected apps, Billing & usage, Developer, Security & data). Typing in the search
field replaces the sections with matching pages and the settings inside them (each with where it
lives, "Workspace · General"), indexed from the rail itself so it never offers a page the person
can't use (`components/settings/settings-search.ts`); Enter opens the first, arrows move through
them, Escape clears. Connected apps is every signed-in member's page: how to add the Opengeni
MCP server to each client, then their agents. Models is an Organization page only:
every model setting, each workspace's included, lives there (section 7), and a workspace's old
Models URL opens that workspace's page in it. Sections are split by one hairline.
There are no per-section switchers. Workspace, organization and personal settings all draw this
same rail, so the scope of every page is visible and nothing jumps to a second rail. Switching
workspace or organization in the picker keeps the same kind of page;
switching organization returns to the workspace last used there. Leaving
restores the main rail. Below 1024px the settings rail folds into a header with the back link, the current page and
its scope ("Organization · Acme Robotics", since the picker is out of sight until the drawer
opens), and a Menu button that opens it in a drawer. Settings pages render full width beside
the rail in the standard 960px column, with the section's page header; a sub-page (an account, a
key, a person, a form) hides that header and declares its own back link and title. Pages that own
their layout (Insights, Variable sets) render their own `ContentPage`. Every sub-page has its own URL param (`?account=`, `?key=`, `?view=`), so
reload and browser Back work, and its back link returns to the tab or list it was opened from.
Inside settings, pages are flush: `FLUSH_DETAIL_PAGE_CLASS` for `DetailPage`,
`FlushFormPage` (or `FLUSH_FORM_PAGE_CLASS`) for `FormPage`, and the flush `AccessList`, so the
back link, title and rows start where the section header does. Page actions use `RowButton` and
`MoreMenu` from `@opengeni/react/ui/page-actions`.

**Creating and editing is a page too.** New automation (`/automations/new`), Edit automation, New
variable set, Add variables, Create API key, Invite people, Connect account, New workspace, New
knowledge entry. Use `FormPage` from `@opengeni/react/ui/form-dialog`: a back link, a 20/600
title, one 640px column of fields, server errors inside the form, and a sticky footer with Cancel
(ghost) and one primary (below 640px wide the footer follows the last field instead, so it never
covers the form). A step that waits (a sign-in code) hides the footer: the step holds its own
actions. A second step after submit (an API key shown once) happens on the same
page. After a create, go to the new object's page.

**A small centered modal is still right** for:

- Destructive confirmations with consequences: Delete, Revoke, Disconnect, Remove
  (`DestructiveConfirm`, including type-to-confirm and the blocked variant).
- One-field prompts where a page would be absurd: Rename, Replace value (`FormDialog`, size `sm`).
- A short OAuth or device-code step (show a code, wait for the provider), opened only from a
  page's primary button.

Never: a right-side sheet or panel for anything, a sheet opened from a sheet, an inline create form
that pushes the list down, or a dialog with tabs or a list in it. `DetailSheet` and `FormSheet`
remain in the shared primitives only for existing call sites that have not moved yet; do not add new
uses.

## 9. Decided component picks

All picks are the kit's decided versions. Build these; the alternatives in the kit are history.

| Component | Decision |
| --- | --- |
| Page header | Icon on main-rail pages only; settings pages drop the icon because the settings rail gives context. |
| Navigation | Settings swaps the rail for the settings rail (240px, grouped, icons) with a back link that restores the main rail. No settings sub-nav inside the content. |
| Workspace picker | The trigger names the workspace and, under it, its organization; a Personal workspace shows a lock tile and "Private · <organization>" instead of a chip, so names keep the width (menu rows use the same lock tile, no chip). Privacy is said once per place and only where it is true: the new-chat page of a Personal workspace has one quiet line ("Private: only you can see chats here."), and its session header a read-only lock + "Private" whose tooltip says admins can't open it and billing shows only usage amounts. Shared workspaces show no privacy marks except an actual Only me chat, whose access control already reads "Private". The same picker heads the settings rail. The menu is only places to go: the current organization as a header with its workspaces (the current one checked), then, only for a person who belongs to more than one organization, the others under "Switch organization". Its only action is a quiet "New workspace" row at the end of the workspace list, shown only to people who can create workspaces there. New workspace is one flow, the organization's New workspace page (Organization settings > Workspaces), and that row opens it with a back link to where you were; Organization settings is the settings rail (the rail footer's Settings); New organization is in the account menu (bottom-left), for people who can create one. The one exception is a deployment key that may create workspaces without administering the organization: it has no settings page to create on, so its menu keeps a "New workspace in <organization>" row that names one in place. Switching organization returns to the workspace last used there (else its first shared workspace, else the Personal one). |
| Section | 16px title (one step above the 14px row titles), 12px description. In settings the rows below sit in one grouped card; elsewhere they sit open with one hairline between sections. |
| Tabs and toolbar | Underline tabs; search, filter and the primary action in a toolbar that keeps its shape. Status filters are not a second tab row. |
| List row | Divided resource row (56-64px, 32px tile, one meta line) for things you own; the catalog row (76px, 40px tile, 2 columns) for discovery. Same tile, type and hover. |
| Detail | **Detail page** (section 8). No side sheets. Expand in place only for one level of secondary options. |
| Empty state | Centered: 40px icon tile, title, one sentence, one action; the header action hides while empty. Add 2-3 template cards where starting is hard (Schedules). |
| Setting row | Label and description left, the one control in a fixed right column. A setting with its own page is a `SettingNavRow`; a destructive group action is a `SettingDangerRow` at the end. |
| Switch | The primary fill and edge when on, with a primary-ink thumb; the `switch-track` with a `switch-thumb` when off, visible in both themes. |
| Segmented control | Filled track with the active option raised on the surface. |
| Choice cards | Brand ring: brand border, faint brand fill, a check in the corner. The same highlight for every selected state. Inside a settings card they become flat radio rows split by the card's hairlines. |
| Select | Menu select like the composer: title, description, payment source, a check on the selected option. The settings trigger is the 32px "field" style, as wide as its content (at least 180px). |
| Disclosure | Advanced row: full-width row, rotating chevron, title and a summary of current values. |
| Status badge | Plain dot + label in rows; the bordered 22px pill with a 6px dot in page headers. |
| Usage meter | A 4px bar with "22% left" and the reset time on the account page. In an account row, `UsageReadout`: "78% left this week" and a 64px bar, right-aligned against the chevron, with when the limits reset under it in short times ("Resets Mon 09:00 · 5-hour 17:10"; the shown window first). Words only where the row folds on a phone. |
| Form | **Form page** (section 8) for every create and edit flow; a centered dialog only for one-field prompts. |
| Destructive confirm | Consequence list by default; type-to-confirm for permanent, wide-impact actions; Undo toast instead of a dialog when reversible; a blocked variant with no destructive button. |
| Secret values | Use = reveal: whoever may use an item may reveal it, one field at a time, on request (Reveal, Copy; hidden again on leave); never shown by default or in lists. Agents get references, not values. |
| Cadence picker | Sentence builder: [Every weekday] at [08:00] [Oslo time], with a live next-run line. |
| Access list | Inline role select that saves immediately and a ⋯ menu with Remove, the same rows in every place access is edited. |
| Foundations | One `LogoTile` (40/32/24px): brand logos on a light tile in both themes, fallback icons on `surface-2`. `RelativeTime` ("3 days ago", exact time on hover), `CopyField` for IDs, `DiffView` with revision history. |

## 10. How to restyle

Colors, fonts and most sizes are tokens, so a restyle happens in two files, not in components:

- `packages/react/styles/tokens.css` (`@opengeni/react` tokens) defines the palette and fonts as
  `--og-*` variables for light and dark (`--og-color-bg`, `--og-color-canvas`,
  `--og-color-surface-1`, `--og-color-selection`, `--og-color-hover`, `--og-color-accent`,
  `--og-color-primary*`, `--og-tile-*`, `--og-color-status-*`, `--og-font-sans`, ...). Change a
  color or font there and every surface follows, in both themes. Run `bun run build:css` in `packages/react` after
  editing it; `compiled.css` is checked in.
- `apps/web/src/styles.css` maps those onto Tailwind names in `@theme` (`--color-bg`,
  `--color-canvas`, `--color-brand`, `--color-primary`, `--font-sans`, `--radius-md` 10px,
  `--radius-lg` 14px, `--text-2xs`), rebinds `bg` to `canvas` inside `[data-canvas]`, and holds
  the rail and signed-out page surface classes. Rename or retune the scale there.

Components use only the semantic utilities (`bg-surface`, `text-fg-muted`, `border-border`,
`text-brand`, `rounded-md`), so they pick up the change without edits. Some primitives still
write the 10px and 14px radii as literals (`rounded-[10px]`, `rounded-[14px]`); a radius restyle
means moving those to `rounded-md` / `rounded-lg` first. Check the result in `/dev/ui-kit` with
the Side by side theme before shipping.

## 11. Simplified interface

The web app has one flag, the simplified interface. On, it shows the same product under the Geni
name with fewer destinations, one model and credits only, for people who arrive from gogeni.ai.
Off (the default), it is the full Opengeni console. The flag is presentation only, like light or
dark. It lives in this browser (`localStorage` `opengeni.simplifiedInterface`, `on` or `off`), is
never sent to the server, and changes no permission: every page still opens by its address either
way.

- **How a browser gets it.** A landing URL with `?simplified_interface=1` (`=0` turns it off).
  The inline bootstrap in `index.html` applies it before the first paint and
  `src/lib/simplified-interface-landing.ts` removes the parameter. Someone arriving with the flag
  and no appearance of their own starts in the light look. The account menu always shows a
  "Simplified interface" switch, so anyone can turn it on or off in this browser.
  Onboarding's first question sets it too: **For everything else** turns it on,
  **For engineering** turns it off only if it was on, then ends on Get started's
  guided setups (`docs/agents.md`). Like the landing URL it sets this browser only; another
  device starts in the full console until the switch is used there. **Opengeni inside your
  product** is a small link under the two cards, not a third card, left out for people who
  arrived in the simplified interface.
- **Reading it.** `useSimplifiedInterface()` from `@opengeni/react/app/lib/simplified-interface`
  gives `simplified` and `productName`. `<html data-og-simplified-interface>` is the hook for
  styles. Components rendered without the provider (embeds) never use it.
- **The name.** `Wordmark`, the page title and the built-in `{product}` text say "Geni" while the
  flag is on. Write `productName` in new visible copy that names the product, and in its labels
  ("Geni home"); a rail destination's tooltip writes `{product}` (`itemDescription`). Keep
  "Opengeni" where it names something that stays Opengeni for everyone: the Slack bot, the
  desktop and phone apps, the Excel add-in, the community registry's "Not reviewed by Opengeni",
  emails, payment receipts, the SDK and its docs.
- **The mark.** Beside the wordmark, `WordmarkMark` draws the Geni mark from gogeni.ai: the same
  iconmark knocked out of a rounded tile in the primary ink, which inverts with the appearance.
  The page icon becomes the same tile (`public/geni-icon.svg`); the home-screen icon stays.
  Everywhere else (chips, provider tiles) `BrandMark` is unchanged.
- **What it leaves out.** One place: the `SIMPLIFIED_UNLISTED_*` sets in
  `src/components/rail/workspace-nav-data.ts` (rail destinations, workspace settings sections,
  organization settings pages). Its settings list only the workspace (General, Access), the
  organization (General, People, Billing) and sign-in security, and its workspace General page
  shows only the name, agent activity and deletion. Add a destination to those sets rather than
  branching in a component. Hide from lists only; never make a route unreachable or a decision
  depend on the flag.
- **The rail.** Capabilities, Agents and Artifacts stay at the top level. Knowledge and
  Automations sit under a closed "Advanced" group (`groupedWorkspaceItems` in the same file),
  which, while closed, still shows the page you are on and anything waiting for you. The icon rail
  has no room for a group and keeps both icons.
  The full console's rail has the same shape: Agents and Apps (sites in Artifacts) at the top
  under Inbox, and Get started, Capabilities, Automations, Knowledge, Artifacts and Meetings under
  a closed "More" group. Each interface remembers its own group's open state in this browser.
  A person's saved sidebar layout still applies; `apps` and `get_started` can be hidden like any
  other entry.
- **The composer.** One action is left beside the message: add photos and files, shown as a
  button instead of the "+" menu (`ComposerMobilePlus`). Voice stays. Capabilities, repositories,
  secrets, visibility, usage limit, voice model and chat settings are not offered, and a new chat
  always takes the workspace's capabilities: a choice left in a draft by the full console is
  dropped.
- **Capabilities.** One list: the apps to connect, without the Skills and Plugins tabs.
  `src/components/capabilities/simplified-interface-services.ts` names the apps it puts first
  (mail, calendar, files, chat, social, payments) by the name people see; only apps the
  deployment offers appear. The rest of the catalog is behind "Show more apps" and search. The
  Skills address still opens the full page.
- **Suggestions.** `SIMPLIFIED_INTERFACE_STARTERS`: Slack, the inbox and the calendar first, then
  the general asks. Nothing about code hosting or issue trackers.
- **Automation templates.** `SIMPLIFIED_INTERFACE_AUTOMATION_TEMPLATES`
  (`src/components/schedules/schedule-model.ts`) replace the shared built-in ones: a morning brief
  of the day's meetings and inbox, a weekly drafted update for each client, a Friday report. They
  run on a schedule, never send anything themselves, and the empty state and the message
  placeholder give business examples too. A `?template=` link to either set opens in both.
- **One model, on credits.** The simplified interface has no model choice.
  `simplifiedInterfaceModelPolicy` (`@opengeni/react/app/lib/simplified-interface-model`) names
  GPT-6.2 Sol at medium reasoning among the credit-billed models, or the deployment default where
  that model is not offered. App state pins the new-chat policy to it, so a default, a restored
  draft or a fallback cannot change it, and the request names the model explicitly. The composer,
  session and schedule pickers are not rendered, new schedules name the same policy instead of
  following a default, and nothing offers a plan or provider account: onboarding and the credit
  notices offer credits only (where billing is off, onboarding keeps the usual list, since
  connecting is then the only way to start). A chat started without the flag keeps its own model.
- **The look.** It takes the Geni site's palette (`src/styles.css`): warm paper chrome, soft
  hairlines, the site's green ink as the accent, a solid ink primary button, pill buttons and
  page titles in the display face. Change tokens there. Do not fork components.
