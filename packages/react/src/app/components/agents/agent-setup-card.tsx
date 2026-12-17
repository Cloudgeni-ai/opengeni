/**
 * Set up an agent in a few short questions, each one sentence with a pencil
 * that opens its editor. When should it run? The job's own start (a pull
 * request opening, every Monday at 09:00 in the person's time zone). A job
 * that starts on an alert keeps Alerts, Schedule (its daily log check) and
 * When asked in view, each keeping its own details when another is picked;
 * its webhook is made in the trigger step after Turn on. What should it have
 * access to? Only what matters for its job: its own connections (its
 * repositories right under GitHub), the tools connected here that fit its
 * sources (suggested, off until chosen), and the clouds it reads through the
 * workspace's default identities. Everything else is one + away, grouped by
 * the kind of data the job reads, then other tools. A chosen tool that isn't
 * connected connects right here, and the page keeps the choices while the
 * person signs in. What should it post? Only for a reviewer. It always
 * reports in Opengeni, so the only reporting choice is one switch, Also post
 * to Slack, whose channel shows while it's on. Each editor closes again with
 * Done, keeping what changed. Where events don't run, it says so instead of
 * quietly running when asked. The same card opens again from the chat's
 * review with the choices kept.
 */
import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { PencilIcon } from "lucide-react";
import { AGENT_SETUP_TOOLS_MAX, type AgentRepository, type SetupSource } from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import type { CadenceValue } from "../../../ui/cadence-model";
import { CadencePicker } from "../../../ui/cadence-picker";
import { ChoiceCard, ChoiceCards } from "../../../ui/choice-cards";
import { IconButton } from "../../../ui/icon-button";
import { Input } from "../../../ui/input";
import { ListRow, RowList } from "../../../ui/list-row";
import { LogoTile } from "../../../ui/logo-tile";
import { SegmentedControl } from "../../../ui/segmented-control";
import { SelectMenu, filterSelectOptions, type SelectOption } from "../../../ui/select-menu";
import { StatusBadge } from "../../../ui/status-badge";
import { Switch } from "../../../ui/switch";
import { timeZoneLabel } from "../../../ui/time-format";
import {
  AgentSetupCloudRows,
  agentSetupCloudLines,
  useAgentSetupClouds,
} from "./agent-setup-clouds";
import {
  AGENT_SETUP_POSTS,
  AGENT_SETUP_GITHUB,
  AGENT_SETUP_OTHER_EVENT,
  AGENT_SETUP_SLACK,
  agentSetupChannel,
  agentSetupEventTools,
  agentSetupPostsSentence,
  agentSetupSourceMatches,
  agentSetupWhenSentence,
  rankToolMatches,
  type AgentSetupChoice,
  type AgentSetupEvent,
  type AgentSetupPosts,
  type AgentSetupTool,
  type AgentSetupUpdates,
  type AgentSetupWhen,
} from "./agent-setup-model";
import { AgentRepositoryPicker } from "./agent-repositories";

type Kind = AgentSetupWhen["kind"];

/** Why Event can't be picked where this server doesn't run event triggers. */
export const AGENT_SETUP_EVENTS_OFF =
  "Events aren't on for this server. Whoever runs it can turn them on.";

const NO_SUGGESTIONS: readonly string[] = [];
const NO_SOURCES: readonly SetupSource[] = [];
const MANUAL_NOTE = "It runs when you ask in its chat, or mention it in another.";
const OTHER_EVENT_NOTE = "Pick its source, event and filters just before you turn it on.";

/** The card's choices as they stand, and the rows it shows: kept while the person connects a tool. */
export interface AgentSetupDraft {
  choice: AgentSetupChoice;
  shown: string[];
}

function ToolLogo({ tool }: { tool: AgentSetupTool }) {
  return <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />;
}

/** One kind of data the job reads, with the tools here that have it. */
interface SourceGroup {
  source: SetupSource;
  /** Connected tools that fit it by name, then its catalog providers offered here. */
  keys: string[];
  /** The connected tools that fit it by name only: suggested, never chosen for the person. */
  matched: string[];
}

/** Closes an open editor, keeping what changed in it. */
function DoneButton({ label, onDone }: { label: string; onDone: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      // On a heading's line: touch gets a 44px target without the line growing.
      className="relative -my-1 shrink-0 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-1/2 pointer-coarse:after:h-11 pointer-coarse:after:-translate-y-1/2"
      aria-label={label}
      data-setup-done=""
      onClick={onDone}
    >
      Done
    </Button>
  );
}

/** A question's heading, with Done right-aligned on the same line while its editor is open. */
function HeadingLine({
  id,
  title,
  done,
}: {
  id: string;
  title: string;
  done: { label: string; onDone: () => void } | null;
}) {
  return (
    <div className="flex min-h-6 min-w-0 items-center gap-2" data-setup-heading="">
      <h3 id={id} className="m-0 min-w-0 flex-1 text-xs font-medium text-og-fg-muted">
        {title}
      </h3>
      {done ? <DoneButton label={done.label} onDone={done.onDone} /> : null}
    </div>
  );
}

/** One question: its heading, the choice in one sentence, a pencil that opens its editor and Done that closes it. */
function Question({
  id,
  title,
  summary,
  changeLabel,
  editing,
  onEdit,
  onDone,
  children,
  ...props
}: {
  id: string;
  title: string;
  summary: string;
  changeLabel: string;
  editing: boolean;
  onEdit: () => void;
  onDone: () => void;
  children?: ReactNode;
} & Record<`data-${string}`, string>) {
  return (
    <div className="flex flex-col gap-3 border-t border-og-border px-4 pt-3.5 pb-4" {...props}>
      {editing ? (
        <HeadingLine id={id} title={title} done={{ label: `Done: ${title}`, onDone }} />
      ) : (
        <div className="flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1">
            <h3 id={id} className="m-0 text-xs font-medium text-og-fg-muted">
              {title}
            </h3>
            <p className="m-0 pt-1 text-sm leading-5 font-medium text-og-fg" data-setup-summary="">
              {summary}
            </p>
          </div>
          <IconButton label={changeLabel} data-setup-change="" onClick={onEdit}>
            <PencilIcon />
          </IconButton>
        </div>
      )}
      {children}
    </div>
  );
}

export function AgentSetupCard({
  workspaceId,
  agentName,
  initial,
  initialShown,
  events,
  eventsEnabled = true,
  tools,
  defaultCadence,
  startsOnAlerts = false,
  postsDefault = null,
  suggested = NO_SUGGESTIONS,
  sources = NO_SOURCES,
  busy = false,
  disabled = false,
  footer,
  onConnect,
  onContinue,
}: {
  workspaceId: string;
  agentName: string;
  initial: AgentSetupChoice;
  /** The rows it showed before (a draft kept while the person connected a tool). */
  initialShown?: readonly string[] | undefined;
  events: readonly AgentSetupEvent[];
  /** False where this server doesn't run event triggers: Event shows why, and can't be picked. */
  eventsEnabled?: boolean | undefined;
  tools: readonly AgentSetupTool[];
  /** Where Schedule starts when the choice has none. */
  defaultCadence: CadenceValue;
  /**
   * A job that starts on an alert and can check its logs on a schedule
   * instead: Alerts, Schedule and When asked stay in view, not behind a pencil.
   */
  startsOnAlerts?: boolean | undefined;
  /** What a reviewer posts by default; null when its job offers no such choice. */
  postsDefault?: AgentSetupPosts | null | undefined;
  /** Its job's own connections (a template's), shown first, switched off unless chosen. */
  suggested?: readonly string[] | undefined;
  /** The kinds of data its job reads (a template's `setup.sources`). */
  sources?: readonly SetupSource[] | undefined;
  busy?: boolean | undefined;
  /** Continue can't run yet (the footer says why). */
  disabled?: boolean | undefined;
  /** Beside Continue: why it can't start yet, or a way back (Cancel). */
  footer?: ReactNode | undefined;
  /**
   * Connect a chosen tool here, before the chat starts: the page keeps the
   * draft and comes back to it. Without it, the chat connects what's missing.
   */
  onConnect?: ((tool: AgentSetupTool, draft: AgentSetupDraft) => void) | undefined;
  onContinue: (choice: AgentSetupChoice) => void;
}) {
  const headingId = useId();
  const postsId = useId();
  const [kind, setKind] = useState<Kind>(
    initial.when.kind === "event" && !eventsEnabled ? "manual" : initial.when.kind,
  );
  const [cadence, setCadence] = useState<CadenceValue>(
    initial.when.kind === "schedule" ? initial.when.cadence : defaultCadence,
  );
  const [eventKey, setEventKey] = useState<string | null>(
    initial.when.kind === "event" ? initial.when.key : (events[0]?.key ?? null),
  );
  // One sentence until Change opens the editor.
  const [editingWhen, setEditingWhen] = useState(false);
  const [editingPosts, setEditingPosts] = useState(false);
  const [posts, setPosts] = useState<AgentSetupPosts | null>(initial.posts ?? postsDefault);
  const [chosen, setChosen] = useState<string[]>(initial.tools);

  const byKey = useMemo(() => new Map(tools.map((tool) => [tool.key, tool])), [tools]);
  const toolOf = (key: string): AgentSetupTool =>
    byKey.get(key) ?? {
      key,
      name: key,
      logo: null,
      why: null,
      connected: false,
    };

  // Each source's tools here; a tool shows in the first source naming it.
  const groups = useMemo<SourceGroup[]>(() => {
    const seen = new Set<string>(suggested);
    return sources.map((source) => {
      const providers = source.providers.map((provider) => provider.trim().toLowerCase());
      const matched = agentSetupSourceMatches(source, tools).filter(
        (key) => !seen.has(key) && !providers.includes(key),
      );
      const keys = [
        ...new Set([...matched, ...providers.filter((provider) => byKey.has(provider))]),
      ].filter((key) => !seen.has(key));
      for (const key of keys) seen.add(key);
      return { source, keys, matched: matched.filter((key) => keys.includes(key)) };
    });
  }, [byKey, sources, suggested, tools]);
  const groupOf = (key: string) => groups.find((group) => group.keys.includes(key));
  const sourceClouds = useMemo(
    () => [...new Set(sources.flatMap((source) => source.clouds ?? []))],
    [sources],
  );
  const clouds = useAgentSetupClouds(workspaceId, sourceClouds.length > 0);

  // Its own connections, then what's chosen, then connected tools that fit
  // its sources by name (off), then what was added, in that order.
  const [shown, setShown] = useState<string[]>(() => [
    ...new Set([
      ...suggested,
      ...initial.tools,
      ...(initialShown ?? []),
      ...groups.flatMap((group) => group.matched),
    ]),
  ]);
  const [updatesOn, setUpdatesOn] = useState(initial.updates !== null);
  const [channel, setChannel] = useState(initial.updates?.channel ?? "");
  const [repositories, setRepositories] = useState<AgentRepository[]>(initial.repositories);

  const full = chosen.length >= AGENT_SETUP_TOOLS_MAX;
  const toggle = (key: string, on: boolean) =>
    setChosen((current) =>
      on
        ? current.includes(key) || current.length >= AGENT_SETUP_TOOLS_MAX
          ? current
          : [...current, key]
        : current.filter((entry) => entry !== key),
    );
  const add = (key: string) => {
    setShown((current) => (current.includes(key) ? current : [...current, key]));
    toggle(key, true);
  };
  const pickEvent = (key: string) => {
    setEventKey(key);
    // Listening to an app means using it.
    for (const tool of agentSetupEventTools(events.find((event) => event.key === key))) add(tool);
  };

  const kinds = [
    {
      value: "event" as const,
      label: startsOnAlerts ? "Alerts" : "Event",
      ...(eventsEnabled ? {} : { disabled: true, disabledReason: AGENT_SETUP_EVENTS_OFF }),
    },
    { value: "schedule" as const, label: "Schedule" },
    { value: "manual" as const, label: "When asked" },
  ];
  const event = events.find((entry) => entry.key === eventKey) ?? events[0];
  const when: AgentSetupWhen =
    kind === "manual"
      ? { kind }
      : kind === "schedule"
        ? { kind, cadence }
        : event
          ? { kind, key: event.key }
          : { kind: "manual" };
  const whenSentence =
    when.kind === "schedule"
      ? `${agentSetupWhenSentence(when, events)}, ${timeZoneLabel(when.cadence.timeZone)}`
      : agentSetupWhenSentence(when, events);
  const whenNote =
    when.kind === "manual" && !startsOnAlerts
      ? MANUAL_NOTE
      : when.kind === "event" && event?.key === AGENT_SETUP_OTHER_EVENT && !editingWhen
        ? OTHER_EVENT_NOTE
        : null;
  const pickKind = (next: Kind) => {
    setKind(next);
    if (next === "event" && event) pickEvent(event.key);
  };
  const whenEditor =
    kind === "event" ? (
      <div data-setup-events="">
        <ChoiceCards
          variant="list"
          aria-label="Event"
          value={event?.key ?? ""}
          onValueChange={pickEvent}
        >
          {events.map((entry) => (
            <ChoiceCard
              key={entry.key}
              value={entry.key}
              title={entry.name}
              description={entry.key === AGENT_SETUP_OTHER_EVENT ? OTHER_EVENT_NOTE : undefined}
            />
          ))}
        </ChoiceCards>
      </div>
    ) : kind === "schedule" ? (
      <CadencePicker
        aria-labelledby={headingId}
        value={cadence}
        onChange={setCadence}
        frequencies={["daily", "weekdays", "weekly"]}
        previewCount={1}
      />
    ) : null;
  // The job's own event (a pull request opening), said when events can't run here.
  const jobEvent = events.find((entry) => entry.key.startsWith("template:")) ?? null;

  const ordered = [...new Set([...shown, ...chosen])]
    .filter((key) => chosen.includes(key))
    .slice(0, AGENT_SETUP_TOOLS_MAX);
  const [toolQuery, setToolQuery] = useState("");
  const optionOf = (tool: AgentSetupTool, group?: string): SelectOption<string> => ({
    value: tool.key,
    label: tool.name,
    meta: tool.connected ? "Connected" : undefined,
    keywords: [tool.key],
    leading: <ToolLogo tool={tool} />,
    group,
  });
  // More to add, on demand: each source's tools under its name, then the rest.
  const sourceOptions = groups.flatMap((group) =>
    group.keys
      .filter((key) => !shown.includes(key))
      .map((key) => optionOf(toolOf(key), group.source.label)),
  );
  const otherOptions = tools
    .filter((tool) => !shown.includes(tool.key) && !groupOf(tool.key))
    .map((tool) => optionOf(tool, sourceOptions.length > 0 ? "Other tools" : undefined));
  const addOptions = toolQuery.trim()
    ? // Searching: one list, names that start with the search first.
      rankToolMatches(
        filterSelectOptions(
          [...sourceOptions, ...otherOptions].map((option) => ({ ...option, group: undefined })),
          toolQuery,
        ),
        toolQuery,
      )
    : [...sourceOptions, ...otherOptions];
  const canAdd = !full && sourceOptions.length + otherOptions.length > 0;

  const runsOnItsOwn = when.kind !== "manual";
  const updatesChannel = runsOnItsOwn && updatesOn ? agentSetupChannel(channel) : "";
  // The same channel keeps its stored Slack bot details; another one starts fresh.
  const updates: AgentSetupUpdates | null = !updatesChannel
    ? null
    : initial.updates?.channel === updatesChannel
      ? initial.updates
      : { channel: updatesChannel };
  const blocked =
    runsOnItsOwn && updatesOn && !updatesChannel ? "Name the Slack channel for updates." : null;
  const slack = toolOf(AGENT_SETUP_SLACK);
  const choice: AgentSetupChoice = {
    when,
    tools: ordered,
    updates,
    repositories: ordered.includes(AGENT_SETUP_GITHUB) ? repositories : [],
    scope: initial.scope,
    approvals: initial.approvals,
    posts,
  };

  // A chosen tool that isn't connected: Connect here when it can be, else
  // the chat asks for it.
  const connectStatus = (tool: AgentSetupTool) =>
    onConnect && tool.canConnect ? (
      <Button
        type="button"
        variant="outline"
        size="xs"
        className="pointer-coarse:h-11"
        aria-label={`Connect ${tool.name}`}
        data-setup-connect={tool.key}
        onClick={() => onConnect(tool, { choice, shown })}
      >
        Connect
      </Button>
    ) : (
      <StatusBadge variant="dot" tone="neutral">
        Not connected
      </StatusBadge>
    );

  const toolRow = (key: string) => {
    const tool = toolOf(key);
    const on = chosen.includes(key);
    return (
      <ListRow
        leading={<ToolLogo tool={tool} />}
        title={tool.name}
        description={tool.why ?? groupOf(key)?.source.label ?? undefined}
        status={
          tool.connected ? (
            <StatusBadge variant="dot" tone="success">
              Connected
            </StatusBadge>
          ) : on ? (
            connectStatus(tool)
          ) : undefined
        }
        control={
          <Switch
            size="sm"
            aria-label={`Use ${tool.name}`}
            data-setup-tool={key}
            checked={on}
            disabled={!on && full}
            onCheckedChange={(next) => toggle(key, next)}
          />
        }
      />
    );
  };
  const repositoriesRow = chosen.includes(AGENT_SETUP_GITHUB) ? (
    // Repositories belong to GitHub: right under its row, on its text column,
    // with no hairline between them.
    <li className="col-span-full min-w-0 pr-3 pb-2.5 pl-9 before:hidden" data-setup-repositories="">
      {toolOf(AGENT_SETUP_GITHUB).connected ? (
        <AgentRepositoryPicker value={repositories} onChange={setRepositories} />
      ) : (
        <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
          Once GitHub is connected, pick its repositories here or in the review.
        </p>
      )}
    </li>
  ) : null;
  const cloudLines = agentSetupCloudLines(sourceClouds, clouds);
  // It always reports in Opengeni: the one choice is whether Slack hears too.
  // A job that posts where it works (PR reviewer, on the pull request) isn't
  // offered Slack updates; one saved before still shows, so it can be turned off.
  const offersUpdates = postsDefault === null || initial.updates !== null;
  const slackRows =
    runsOnItsOwn && offersUpdates ? (
      <>
        <ListRow
          leading={<ToolLogo tool={{ ...slack, name: "Slack" }} />}
          title="Also post to Slack"
          status={
            !updatesOn ? undefined : slack.connected ? (
              <StatusBadge variant="dot" tone="success">
                Connected
              </StatusBadge>
            ) : (
              connectStatus({ ...slack, name: "Slack" })
            )
          }
          control={
            <Switch
              size="sm"
              aria-label="Also post to Slack"
              checked={updatesOn}
              onCheckedChange={setUpdatesOn}
              data-setup-updates-switch=""
            />
          }
        />
        {updatesOn ? (
          // Its channel belongs to the Slack row, as repositories do to GitHub's.
          <li className="col-span-full min-w-0 pr-3 pb-2.5 pl-9 before:hidden">
            <Input
              aria-label="Slack channel"
              value={channel}
              placeholder="#channel"
              suppressAutofill
              onChange={(change) => setChannel(change.target.value)}
              className="h-8 w-full sm:w-64 pointer-coarse:h-11"
              data-setup-updates-channel=""
            />
          </li>
        ) : null}
      </>
    ) : null;

  return (
    <section
      aria-label={`Set up ${agentName}`}
      data-agent-setup-card=""
      className="overflow-hidden rounded-[14px] border border-og-border bg-og-surface-1"
    >
      <div className="flex flex-col gap-3 px-4 pt-3.5 pb-4" data-setup-when-section="">
        {startsOnAlerts ? (
          // Its three ways to run stay in view; each keeps its own time or
          // event while another is picked, and only its details open on demand.
          <>
            <HeadingLine
              id={headingId}
              title="When should it run?"
              done={
                editingWhen && kind !== "manual"
                  ? {
                      label: kind === "event" ? "Done: its event" : "Done: its time",
                      onDone: () => setEditingWhen(false),
                    }
                  : null
              }
            />
            <SegmentedControl<Kind>
              aria-labelledby={headingId}
              variant="outlined"
              size="sm"
              fullWidth
              options={kinds}
              value={kind}
              onValueChange={(next) => {
                setEditingWhen(false);
                pickKind(next);
              }}
              data-setup-when=""
            />
            {editingWhen && kind !== "manual" ? (
              whenEditor
            ) : (
              <div className="flex min-h-8 min-w-0 items-center gap-2">
                <p
                  className={`m-0 min-w-0 flex-1 text-sm leading-5 ${kind === "manual" ? "text-og-fg-muted" : "font-medium text-og-fg"}`}
                  data-setup-when-summary=""
                >
                  {kind === "manual" ? MANUAL_NOTE : whenSentence}
                </p>
                {kind === "manual" ? null : (
                  <IconButton
                    label={kind === "event" ? "Change its event" : "Change its time"}
                    data-setup-when-change=""
                    onClick={() => setEditingWhen(true)}
                  >
                    <PencilIcon />
                  </IconButton>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {editingWhen ? (
              <HeadingLine
                id={headingId}
                title="When should it run?"
                done={{ label: "Done: When should it run?", onDone: () => setEditingWhen(false) }}
              />
            ) : (
              <div className="flex min-w-0 items-start gap-2">
                <div className="min-w-0 flex-1">
                  <h3 id={headingId} className="m-0 text-xs font-medium text-og-fg-muted">
                    When should it run?
                  </h3>
                  <p
                    className="m-0 pt-1 text-sm leading-5 font-medium text-og-fg"
                    data-setup-when-summary=""
                  >
                    {whenSentence}
                  </p>
                </div>
                <IconButton
                  label="Change when it runs"
                  data-setup-when-change=""
                  onClick={() => setEditingWhen(true)}
                >
                  <PencilIcon />
                </IconButton>
              </div>
            )}
            {editingWhen ? (
              <>
                <SegmentedControl<Kind>
                  aria-labelledby={headingId}
                  variant="outlined"
                  size="sm"
                  fullWidth
                  options={kinds}
                  value={kind}
                  onValueChange={pickKind}
                  data-setup-when=""
                />
                {whenEditor}
              </>
            ) : null}
          </>
        )}
        {whenNote ? (
          <p className="m-0 text-xs leading-[18px] text-og-fg-muted" data-setup-when-note="">
            {whenNote}
          </p>
        ) : null}
        {!eventsEnabled && jobEvent ? (
          <p className="m-0 text-xs leading-[18px] text-og-fg-muted" data-setup-events-off="">
            {`Events aren't on for this server, so it can't start ${lowerFirst(jobEvent.name)}. Whoever runs it can turn them on.`}
          </p>
        ) : null}
      </div>
      <div
        className="flex flex-col gap-1 border-t border-og-border px-4 pt-3.5 pb-3"
        data-setup-access=""
      >
        <div className="flex min-h-8 min-w-0 items-center gap-2">
          <h3 className="m-0 min-w-0 flex-1 text-xs font-medium text-og-fg-muted">
            What should it have access to?
          </h3>
          {canAdd ? (
            <SelectMenu<string>
              variant="combobox"
              trigger="icon"
              align="end"
              aria-label="Add a tool"
              searchPlaceholder="Search tools"
              size="sm"
              value={null}
              // Filtered here so names that start with the search come first.
              filterLocally={false}
              onSearchChange={setToolQuery}
              options={addOptions}
              onValueChange={add}
            />
          ) : null}
        </div>
        {shown.length > 0 || cloudLines || slackRows ? (
          // Tools, clouds and Slack are peers: one list, one hairline between
          // each; a row's own repositories or channel sit under it without one.
          <RowList label="What it has access to" flush>
            {shown.map((key) => (
              <Fragment key={key}>
                {toolRow(key)}
                {key === AGENT_SETUP_GITHUB ? repositoriesRow : null}
              </Fragment>
            ))}
            {cloudLines ? <AgentSetupCloudRows lines={cloudLines} state={clouds} /> : null}
            {slackRows}
          </RowList>
        ) : null}
        {ordered.length === 0 ? (
          <p className="m-0 py-1 text-xs leading-[18px] text-og-fg-muted" data-setup-no-tools="">
            No tools: it works from what you share in its chat.
          </p>
        ) : null}
        {full ? (
          <p className="m-0 py-1 text-xs leading-[18px] text-og-fg-muted" data-setup-tools-full="">
            {`Up to ${AGENT_SETUP_TOOLS_MAX} tools. Turn one off to add another.`}
          </p>
        ) : null}
      </div>
      {postsDefault ? (
        <Question
          id={postsId}
          title="What should it post?"
          summary={agentSetupPostsSentence(posts ?? postsDefault)}
          changeLabel="Change what it posts"
          editing={editingPosts}
          onEdit={() => setEditingPosts(true)}
          onDone={() => setEditingPosts(false)}
          data-setup-posts=""
        >
          {editingPosts ? (
            <>
              <ChoiceCards
                variant="list"
                aria-label="What it posts"
                value={posts ?? postsDefault}
                onValueChange={(next) => setPosts(next as AgentSetupPosts)}
              >
                {AGENT_SETUP_POSTS.map((entry) => (
                  <ChoiceCard
                    key={entry.value}
                    value={entry.value}
                    title={entry.label}
                    description={entry.description}
                  />
                ))}
              </ChoiceCards>
              <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
                It reviews everything either way.
              </p>
            </>
          ) : null}
        </Question>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-og-border px-4 py-3">
        {blocked ? (
          <p className="m-0 mr-auto text-xs text-og-fg-muted">{blocked}</p>
        ) : footer ? (
          <p className="m-0 mr-auto min-w-0 text-xs text-og-fg-muted">{footer}</p>
        ) : null}
        <Button
          type="button"
          size="sm"
          data-setup-continue=""
          className="pointer-coarse:h-11"
          disabled={busy || disabled || Boolean(blocked)}
          onClick={() => onContinue(choice)}
        >
          {busy ? "Starting…" : "Continue"}
        </Button>
      </div>
    </section>
  );
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
