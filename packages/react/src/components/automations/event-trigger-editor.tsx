/**
 * The event half of an automation's "When": one block per trigger (where the
 * events come from, which events, and optional conditions), plus "Run once".
 * Controlled and data-agnostic: the host passes the sources it can read and a
 * loader for each source's event types.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { PlusIcon, Trash2Icon, XIcon } from "lucide-react";

import { eventTypeFamily, type EventTypeNameSource } from "@opengeni/contracts/event-triggers";
import type { EventSource, EventTypeDescriptor } from "@opengeni/sdk";

import { useOpenGeniText, type OpenGeniText } from "../../messages/runtime";
import { Button } from "../../ui/button";
import { CheckboxField, Field, TextInput } from "../../ui/field";
import {
  ComboboxSelect,
  filterSelectOptions,
  SelectMenu,
  type SelectOption,
} from "../../ui/select-menu";
import { EventArgumentsField } from "./event-arguments-field";
import { eventArgumentsForEvent } from "./event-arguments-model";
import {
  eventSourceAddLabel,
  eventSourceChoiceName,
  eventSourceKindLabel,
  eventSourceReasonName,
  eventStatusReasonText,
  type EventSourceChoice,
} from "./event-source-model";
import { EventSourceTile, type EventSourceLogoResolver } from "./event-source-tile";
import {
  automationTemplateSourceChoice,
  eventSourceFitsTemplate,
} from "./automation-template-model";
import {
  EVENT_CONDITION_OPERATORS,
  EVENT_TRIGGER_CONDITIONS_MAX,
  EVENT_TRIGGERS_PER_AUTOMATION_MAX,
  eventConditionFieldSuggestions,
  eventConditionOperator,
  eventConditionOperatorLabel,
  eventTypeIssue,
  eventTypeLabel,
  eventTypesLabel,
  newEventConditionDraft,
  newEventTriggerDraft,
  type EventConditionDraft,
  type EventTriggerDraft,
  type EventTriggerIssues,
  type EventTriggersDraft,
  type EventTriggersIssues,
} from "./event-trigger-model";

/** A source's event types, or why they couldn't be read. */
export type EventTypesState =
  | { status: "loading" }
  | { status: "ready"; eventTypes: EventTypeDescriptor[] }
  | { status: "error"; message: string };

/**
 * Reads each picked source's event types once and keeps them, so switching a
 * trigger's source back and forth never refetches.
 */
export function useEventTypes(
  sourceIds: readonly string[],
  load: (sourceId: string) => Promise<EventTypeDescriptor[]>,
): Record<string, EventTypesState> {
  const t = useOpenGeniText();
  const [states, setStates] = useState<Record<string, EventTypesState>>({});
  const requested = useRef(new Set<string>());
  const loadRef = useRef(load);
  loadRef.current = load;
  const textRef = useRef(t);
  textRef.current = t;
  const key = [...new Set(sourceIds)].filter(Boolean).sort().join(",");
  useEffect(() => {
    for (const sourceId of key ? key.split(",") : []) {
      if (requested.current.has(sourceId)) continue;
      requested.current.add(sourceId);
      setStates((current) => ({ ...current, [sourceId]: { status: "loading" } }));
      loadRef.current(sourceId).then(
        (eventTypes) =>
          setStates((current) => ({ ...current, [sourceId]: { status: "ready", eventTypes } })),
        (error: unknown) => {
          requested.current.delete(sourceId);
          setStates((current) => ({
            ...current,
            [sourceId]: {
              status: "error",
              message:
                error instanceof Error
                  ? error.message
                  : textRef.current("automations.editor.loadEventsFailed"),
            },
          }));
        },
      );
    }
  }, [key]);
  return states;
}

/* ----------------------------------------------------------------------------
   The field: every trigger, Add, and Run once.
   -------------------------------------------------------------------------- */

export interface EventTriggersFieldProps {
  value: EventTriggersDraft;
  onChange: (next: EventTriggersDraft) => void;
  /** Sources the person can point triggers at; undefined while loading. */
  sources: EventSource[] | undefined;
  /** Reads one source's event types. */
  loadEventTypes: (sourceId: string) => Promise<EventTypeDescriptor[]>;
  issues?: EventTriggersIssues | undefined;
  /** The source's brand logo, from the host's connector catalog. */
  sourceLogo?: EventSourceLogoResolver | undefined;
  /**
   * Opens the host's "Add a source" page; offered when no source fits. Gets
   * the kind a template's trigger asks for, when it asks for one.
   */
  onAddSource?: ((choice?: EventSourceChoice) => void) | undefined;
  /** Offer "Run once, then finish" (default true). */
  allowOnce?: boolean | undefined;
  /**
   * Arguments a new MCP subscription starts with, by name, such as the
   * project the host's chat belongs to. Only arguments the event takes apply.
   */
  argumentDefaults?: Readonly<Record<string, unknown>> | undefined;
  /** More buttons beside Add an event, such as the host's Add a schedule. */
  actions?: ReactNode | undefined;
  disabled?: boolean | undefined;
}

export function EventTriggersField({
  value,
  onChange,
  sources,
  loadEventTypes,
  issues,
  sourceLogo,
  onAddSource,
  allowOnce = true,
  argumentDefaults,
  actions,
  disabled = false,
}: EventTriggersFieldProps) {
  const t = useOpenGeniText();
  const eventTypes = useEventTypes(
    value.triggers.map((trigger) => trigger.sourceId),
    loadEventTypes,
  );
  const lastAdded = useRef<string | null>(null);
  const update = (key: string, next: EventTriggerDraft) =>
    onChange({
      ...value,
      triggers: value.triggers.map((trigger) => (trigger.key === key ? next : trigger)),
    });
  const remove = (key: string) => {
    const triggers = value.triggers.filter((trigger) => trigger.key !== key);
    onChange({ ...value, triggers, ...(triggers.length === 0 ? { once: false } : {}) });
  };
  const add = () => {
    const only = sources?.length === 1 ? sources[0]!.id : "";
    const trigger = newEventTriggerDraft(only);
    lastAdded.current = trigger.key;
    onChange({ ...value, triggers: [...value.triggers, trigger] });
  };
  const full = value.triggers.length >= EVENT_TRIGGERS_PER_AUTOMATION_MAX;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {value.triggers.map((trigger, index) => (
        <EventTriggerEditor
          key={trigger.key}
          index={index}
          value={trigger}
          onChange={(next) => update(trigger.key, next)}
          onRemove={() => remove(trigger.key)}
          sources={sources}
          eventTypes={trigger.sourceId ? eventTypes[trigger.sourceId] : undefined}
          issues={issues?.triggers[trigger.key]}
          sourceLogo={sourceLogo}
          onAddSource={onAddSource}
          argumentDefaults={argumentDefaults}
          autoFocus={lastAdded.current === trigger.key}
          disabled={disabled}
        />
      ))}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={add}
          disabled={disabled || full}
          className="pointer-coarse:h-11"
        >
          <PlusIcon aria-hidden="true" />
          {value.triggers.length === 0
            ? t("automations.editor.addEvent")
            : t("automations.editor.addAnotherEvent")}
        </Button>
        {actions}
        {full ? (
          <span className="text-xs text-og-fg-muted">
            {t("automations.editor.triggersMax", { max: EVENT_TRIGGERS_PER_AUTOMATION_MAX })}
          </span>
        ) : null}
      </div>
      {allowOnce && value.triggers.length > 0 ? (
        <CheckboxField
          label={t("automations.editor.once")}
          description={t("automations.editor.onceDescription")}
          checked={value.once}
          onCheckedChange={(once) => onChange({ ...value, once })}
          disabled={disabled}
        />
      ) : null}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   One trigger.
   -------------------------------------------------------------------------- */

export interface EventTriggerEditorProps {
  value: EventTriggerDraft;
  onChange: (next: EventTriggerDraft) => void;
  onRemove: () => void;
  /** Position in the list, for accessible names. */
  index: number;
  sources: EventSource[] | undefined;
  /** The chosen source's event types; undefined before a source is chosen. */
  eventTypes: EventTypesState | undefined;
  issues?: EventTriggerIssues | undefined;
  sourceLogo?: EventSourceLogoResolver | undefined;
  onAddSource?: ((choice?: EventSourceChoice) => void) | undefined;
  /** Arguments a new MCP subscription starts with; see `EventTriggersField`. */
  argumentDefaults?: Readonly<Record<string, unknown>> | undefined;
  /** Move focus to the source picker when the block appears. */
  autoFocus?: boolean | undefined;
  disabled?: boolean | undefined;
}

export function EventTriggerEditor({
  value,
  onChange,
  onRemove,
  index,
  sources,
  eventTypes,
  issues,
  sourceLogo,
  onAddSource,
  argumentDefaults,
  autoFocus = false,
  disabled = false,
}: EventTriggerEditorProps) {
  const t = useOpenGeniText();
  const blockRef = useRef<HTMLDivElement>(null);
  const source = sources?.find((candidate) => candidate.id === value.sourceId);
  /** What a template asked for, while no source of that kind is chosen. */
  const wanted = !value.sourceId ? value.templateSource : undefined;
  const wantedChoice = wanted ? automationTemplateSourceChoice(wanted) : undefined;
  const descriptors = eventTypes?.status === "ready" ? eventTypes.eventTypes : [];
  const schemaOf = (types: readonly string[]) =>
    types
      .map((type) => descriptors.find((descriptor) => descriptor.type === type)?.argumentsSchema)
      .find((schema) => schema && Object.keys(schema).length > 0);
  const argumentsSchema = schemaOf(value.eventTypes);
  useEffect(() => {
    if (!autoFocus) return;
    blockRef.current?.querySelector<HTMLElement>("button, input")?.focus();
  }, [autoFocus]);

  /** Why a source sends nothing right now: shown in the menu, and under it once chosen. */
  const heldReason = (candidate: EventSource) =>
    candidate.status === "active"
      ? undefined
      : (eventStatusReasonText(
          t,
          {
            text: candidate.statusReason,
            code: candidate.statusReasonCode,
            detail: candidate.statusReasonDetail,
          },
          eventSourceReasonName(t, candidate),
        ) ?? t("automations.editor.sourceOff"));
  const sourceOptions: SelectOption[] = (sources ?? []).map((candidate) => ({
    value: candidate.id,
    label: candidate.name,
    meta: eventSourceKindLabel(t, candidate),
    leading: <EventSourceTile source={candidate} logo={sourceLogo} size="sm" />,
    ...(candidate.status === "active" ? {} : { description: heldReason(candidate) }),
  }));
  const label = t("automations.editor.eventN", { index: index + 1 });

  return (
    <div
      ref={blockRef}
      role="group"
      aria-label={label}
      className="flex min-w-0 flex-col gap-4 rounded-og-lg border border-og-border bg-og-surface-1 p-4"
    >
      <div className="flex min-w-0 items-start gap-3">
        <Field
          label={t("automations.editor.from")}
          error={issues?.source}
          hint={source ? heldReason(source) : undefined}
          className="min-w-0 flex-1"
        >
          <SelectMenu
            variant={sourceOptions.length > 8 ? "combobox" : "menu"}
            options={sourceOptions}
            value={value.sourceId || null}
            onValueChange={(sourceId) => {
              const picked = sources?.find((candidate) => candidate.id === sourceId);
              // A source of the kind the template asked for keeps its events.
              onChange(
                wanted && picked && eventSourceFitsTemplate(wanted, picked)
                  ? { ...value, sourceId }
                  : { ...value, sourceId, eventTypes: [], conditions: [], argumentsText: "" },
              );
            }}
            placeholder={
              sources === undefined
                ? t("automations.editor.loadingSources")
                : t("automations.editor.chooseSource")
            }
            loading={sources === undefined}
            searchPlaceholder={t("automations.editor.searchSources")}
            emptyMessage={
              onAddSource ? (
                <span>
                  {t("automations.editor.noSources")}{" "}
                  <button
                    type="button"
                    className="og-link"
                    onClick={() => onAddSource(wantedChoice)}
                  >
                    {t("automations.editor.addSource")}
                  </button>
                </span>
              ) : (
                t("automations.editor.noSourcesAskAdmin")
              )
            }
            invalid={Boolean(issues?.source)}
            disabled={disabled}
            className="max-w-full"
          />
        </Field>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onRemove}
          disabled={disabled}
          aria-label={t("automations.editor.removeEventN", { index: index + 1 })}
          title={t("automations.editor.remove")}
          className="mt-7 shrink-0 text-og-fg-muted pointer-coarse:size-11"
        >
          <Trash2Icon aria-hidden="true" />
        </Button>
      </div>
      {wanted && wantedChoice && sources !== undefined ? (
        <p className="m-0 text-sm leading-5 text-og-fg-muted">
          {t("automations.editor.templateWants", {
            events: eventTypesLabel(t, value.eventTypes, wanted, { quoted: true }),
            source:
              wanted.kind === "mcp" && wanted.mcpServerId
                ? wanted.mcpServerId
                : eventSourceChoiceName(t, wantedChoice),
          })}
          {onAddSource ? (
            <>
              {" "}
              <button
                type="button"
                className="og-link"
                onClick={() => onAddSource(wantedChoice)}
                disabled={disabled}
              >
                {eventSourceAddLabel(t, wantedChoice)}
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {value.sourceId ? (
        <>
          <Field
            label={
              source?.kind === "mcp"
                ? t("automations.editor.event")
                : t("automations.editor.events")
            }
            error={issues?.eventTypes}
            hint={
              source?.kind === "mcp"
                ? t("automations.editor.mcpOneEventHint")
                : t("automations.editor.anyStartsRun")
            }
          >
            <EventTypePicker
              value={value.eventTypes}
              onChange={(picked) =>
                onChange({
                  ...value,
                  eventTypes: picked,
                  // A newly picked MCP event keeps what applies and fills in the host's defaults.
                  ...(source?.kind === "mcp" && picked.length > 0
                    ? {
                        argumentsText: eventArgumentsForEvent(
                          schemaOf(picked),
                          value.argumentsText,
                          argumentDefaults,
                        ),
                      }
                    : {}),
                })
              }
              state={eventTypes}
              sourceName={source ? eventSourceReasonName(t, source) : undefined}
              source={source}
              single={source?.kind === "mcp"}
              grouped={source?.kind === "workspace"}
              invalid={Boolean(issues?.eventTypes)}
              disabled={disabled}
            />
          </Field>
          {source?.kind === "mcp" ? (
            <EventArgumentsField
              schema={argumentsSchema}
              value={value.argumentsText}
              onChange={(argumentsText) => onChange({ ...value, argumentsText })}
              error={issues?.arguments}
              disabled={disabled}
            />
          ) : null}
          <EventConditionsEditor
            value={value.conditions}
            onChange={(conditions) => onChange({ ...value, conditions })}
            suggestions={eventConditionFieldSuggestions(t, value.eventTypes, descriptors)}
            issues={issues?.conditions}
            disabled={disabled}
          />
          {source?.kind === "github" || source?.kind === "slack" || source?.kind === "workspace" ? (
            <CheckboxField
              label={t("automations.editor.includeOwn")}
              description={
                source.kind === "workspace"
                  ? t("automations.editor.includeOwnWorkspaceDescription")
                  : t("automations.editor.includeOwnDescription")
              }
              checked={value.includeOwnEvents}
              onCheckedChange={(includeOwnEvents) => onChange({ ...value, includeOwnEvents })}
              disabled={disabled}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   Event types.
   -------------------------------------------------------------------------- */

const CUSTOM_PREFIX = "custom:";
/** One empty list while types load, so the picker's options keep their identity. */
const NO_EVENT_TYPES: EventTypeDescriptor[] = [];

/** "This workspace" types under Chats, Usage, Meetings and Apps, in the catalog's order. */
function workspaceEventGroup(t: OpenGeniText, type: string): string | undefined {
  if (type.startsWith("app.")) return t("automations.picker.groupApps");
  if (type.startsWith("recording.")) return t("automations.picker.groupMeetings");
  if (type.startsWith("usage.")) return t("automations.picker.groupUsage");
  if (type.startsWith("turn.") || type.startsWith("session.")) {
    return t("automations.picker.groupChats");
  }
  return undefined;
}

/** "A meeting recording finished" says nothing "Meeting recording finished" doesn't. */
function sameWords(sentence: string, name: string): boolean {
  const words = (text: string) =>
    text
      .toLowerCase()
      .replace(/^(a|an|the)\s+/u, "")
      .replace(/[.!]+$/u, "")
      .trim();
  return words(sentence) === words(name);
}

export function EventTypePicker({
  value,
  onChange,
  state,
  sourceName,
  source,
  single = false,
  grouped = false,
  invalid = false,
  disabled = false,
}: {
  value: string[];
  onChange: (eventTypes: string[]) => void;
  state: EventTypesState | undefined;
  /** The source's name, which the reasons a type can't be picked mention. */
  sourceName?: string | undefined;
  /** The source, whose kind names its types; This workspace, Gmail and Slack (your DMs) send only the types listed. */
  source?: EventTypeNameSource | undefined;
  /** Only one type (MCP triggers); picking replaces it. */
  single?: boolean | undefined;
  /** Headings for "This workspace" types: Chats, Usage, Meetings and Apps. */
  grouped?: boolean | undefined;
  invalid?: boolean | undefined;
  disabled?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const [query, setQuery] = useState("");
  const descriptors = state?.status === "ready" ? state.eventTypes : NO_EVENT_TYPES;
  const closed =
    source?.kind === "workspace" || source?.kind === "gmail" || source?.kind === "slack_personal";
  // Where types have no plain names (MCP, hand-written webhooks), the raw type tells them apart.
  const showsRawType = eventTypeFamily(source) === null;
  const options = useMemo(() => {
    const picked = new Set(value);
    const known: SelectOption[] = descriptors
      .filter((descriptor) => !picked.has(descriptor.type))
      .map((descriptor) => {
        const unavailable = descriptor.available
          ? null
          : eventStatusReasonText(
              t,
              {
                text: descriptor.unavailableReason,
                code: descriptor.unavailableReasonCode,
                detail: descriptor.unavailableReasonDetail,
              },
              sourceName,
            );
        const label = eventTypeLabel(t, descriptor.type, source);
        return {
          value: descriptor.type,
          label,
          ...(showsRawType ? { meta: descriptor.type } : {}),
          // The catalog's sentence when it says more than the name.
          description:
            unavailable ??
            (sameWords(descriptor.description, label) ? undefined : descriptor.description),
          disabled: !descriptor.available,
          ...(grouped ? { group: workspaceEventGroup(t, descriptor.type) } : {}),
          ...(descriptor.available
            ? {}
            : { disabledReason: unavailable ?? t("automations.picker.cantReceive") }),
          keywords: [descriptor.type, descriptor.description],
        };
      });
    const all: SelectOption[] =
      single || picked.has("*")
        ? []
        : [
            {
              value: "*",
              label: eventTypeLabel(t, "*"),
              description: t("automations.picker.everyEventDescription"),
            },
          ];
    const matches = filterSelectOptions([...all, ...known], query);
    const typed = query.trim();
    // A closed source sends only what it lists, so a typed prefix must cover a listed type.
    const typedFits =
      !closed ||
      (typed.endsWith(".*") &&
        descriptors.some((descriptor) => descriptor.type.startsWith(typed.slice(0, -1))));
    const custom =
      typed &&
      !single &&
      typedFits &&
      !picked.has(typed) &&
      !descriptors.some((descriptor) => descriptor.type === typed) &&
      eventTypeIssue(t, typed) === null
        ? [
            {
              value: `${CUSTOM_PREFIX}${typed}`,
              label: t("automations.picker.use", { type: typed }),
              description: typed.endsWith(".*")
                ? t("automations.picker.prefixDescription", { prefix: typed.slice(0, -1) })
                : t("automations.picker.unlisted"),
            },
          ]
        : [];
    return [...matches, ...custom];
  }, [closed, descriptors, grouped, query, showsRawType, single, source, sourceName, t, value]);

  const add = (picked: string) => {
    const type = picked.startsWith(CUSTOM_PREFIX) ? picked.slice(CUSTOM_PREFIX.length) : picked;
    setQuery("");
    onChange(single ? [type] : [...value, type]);
  };
  const loading = state === undefined || state.status === "loading";
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {value.length > 0 ? (
        <ul
          aria-label={t("automations.picker.picked")}
          className="m-0 flex min-w-0 list-none flex-wrap gap-1.5 p-0"
        >
          {value.map((type) => {
            const description = descriptors.find((entry) => entry.type === type)?.description;
            const label = eventTypeLabel(t, type, source);
            return (
              <li
                key={type}
                // The raw type stays a hover away, for those who match on it.
                title={type === "*" ? description : [description, type].filter(Boolean).join(" · ")}
                className="inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-full border border-og-border bg-og-surface-2 pr-0.5 pl-2.5 text-xs font-medium text-og-fg"
              >
                <span className="min-w-0 truncate">{label}</span>
                <button
                  type="button"
                  onClick={() => onChange(value.filter((entry) => entry !== type))}
                  disabled={disabled}
                  aria-label={t("automations.picker.removeType", { type: label })}
                  className="grid size-6 shrink-0 place-items-center rounded-full text-og-fg-muted hover:bg-og-hover hover:text-og-fg pointer-coarse:size-8"
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {state?.status === "error" ? (
        <p className="m-0 text-xs leading-4.5 text-og-fg-muted">
          {t("automations.picker.loadFailed", { reason: state.message.replace(/\.$/, "") })}
        </p>
      ) : null}
      {single && value.length > 0 ? null : (
        <ComboboxSelect
          options={options}
          value={null}
          onValueChange={add}
          onSearchChange={setQuery}
          filterLocally={false}
          placeholder={
            value.length === 0 ? t("automations.picker.choose") : t("automations.picker.addEvent")
          }
          searchPlaceholder={t("automations.picker.search")}
          loading={loading && state?.status !== "error"}
          loadingLabel={t("automations.picker.loading")}
          emptyMessage={t("automations.picker.empty")}
          invalid={invalid}
          disabled={disabled}
          showMetaInTrigger={false}
          className="max-w-full sm:max-w-80"
          aria-label={
            value.length === 0 ? t("automations.picker.choose") : t("automations.picker.addEvent")
          }
        />
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   Conditions.
   -------------------------------------------------------------------------- */

export function EventConditionsEditor({
  value,
  onChange,
  suggestions,
  issues,
  disabled = false,
}: {
  value: EventConditionDraft[];
  onChange: (conditions: EventConditionDraft[]) => void;
  /** Fields worth matching, for autocomplete. */
  suggestions: ReadonlyArray<{ field: string; description: string }>;
  /** By condition key. */
  issues?: Record<string, string> | undefined;
  disabled?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const listId = useId();
  const headingId = useId();
  const update = (key: string, next: Partial<EventConditionDraft>) =>
    onChange(
      value.map((condition) => (condition.key === key ? { ...condition, ...next } : condition)),
    );
  const full = value.length >= EVENT_TRIGGER_CONDITIONS_MAX;
  return (
    <div role="group" aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2">
      <p id={headingId} className="m-0 text-sm leading-5 font-medium text-og-fg">
        {t("automations.conditions.heading")}
        <span className="ml-1.5 text-xs font-normal text-og-fg-subtle">
          {t("automations.conditions.optional")}
        </span>
      </p>
      <datalist id={listId}>
        {suggestions.map((entry) => (
          <option key={entry.field} value={entry.field}>
            {entry.description}
          </option>
        ))}
      </datalist>
      {value.map((condition, index) => {
        const operator = eventConditionOperator(condition.op);
        const issue = issues?.[condition.key];
        const position = { index: index + 1 };
        return (
          <div key={condition.key} className="flex min-w-0 flex-col gap-1.5">
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1.2fr)_9.5rem_minmax(0,1fr)_auto]">
              <TextInput
                value={condition.field}
                onChange={(event) => update(condition.key, { field: event.target.value })}
                list={listId}
                placeholder="data.action"
                aria-label={t("automations.conditions.fieldFor", position)}
                aria-invalid={issue ? true : undefined}
                mono
                suppressAutofill
                disabled={disabled}
                className="col-span-1"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onChange(value.filter((entry) => entry.key !== condition.key))}
                disabled={disabled}
                aria-label={t("automations.conditions.remove", position)}
                title={t("automations.editor.remove")}
                className="text-og-fg-muted sm:order-last pointer-coarse:size-11"
              >
                <XIcon aria-hidden="true" />
              </Button>
              <SelectMenu
                variant="native"
                options={EVENT_CONDITION_OPERATORS.map((option) => ({
                  value: option.value,
                  label: eventConditionOperatorLabel(t, option.value),
                }))}
                value={condition.op}
                onValueChange={(op) =>
                  update(condition.key, {
                    op,
                    ...(eventConditionOperator(op).takes === null ? { value: "" } : {}),
                  })
                }
                aria-label={t("automations.conditions.comparisonFor", position)}
                showSelectedDescription={false}
                disabled={disabled}
                className="col-span-2 sm:col-span-1"
              />
              {operator.takes === null ? (
                <span className="hidden sm:block" />
              ) : (
                <TextInput
                  value={condition.value}
                  onChange={(event) => update(condition.key, { value: event.target.value })}
                  placeholder={operator.takes === "list" ? "opened, reopened" : "opened"}
                  aria-label={t("automations.conditions.valueFor", position)}
                  aria-invalid={issue ? true : undefined}
                  suppressAutofill
                  disabled={disabled}
                  className="col-span-2 sm:col-span-1"
                />
              )}
            </div>
            {issue ? <p className="m-0 text-xs leading-4.5 text-og-danger">{issue}</p> : null}
          </div>
        );
      })}
      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onChange([...value, newEventConditionDraft()])}
          disabled={disabled || full}
          className="-ml-2 text-og-fg-muted pointer-coarse:h-11"
        >
          <PlusIcon aria-hidden="true" />
          {t("automations.conditions.add")}
        </Button>
      </div>
    </div>
  );
}
