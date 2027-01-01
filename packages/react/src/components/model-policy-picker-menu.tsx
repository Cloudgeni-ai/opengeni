import type { ClientModel, LatencyMode, ReasoningEffort } from "@opengeni/sdk";
import { ArrowRightIcon, CheckIcon, SearchIcon, ZapIcon } from "lucide-react";
import { useRef, useState, type RefObject, type CSSProperties } from "react";
import { Popover, RadioGroup } from "radix-ui";
import { containedPortal } from "../ui/portal-container";
import { cn } from "../lib/cn";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import {
  MENU_CHECK_CLASS,
  MENU_LABEL_CLASS,
  MENU_NOTE_CLASS,
  MENU_SURFACE_CLASS,
} from "../lib/menu-styles";
import { findPickerRow, labelReasoningEffort, type PickerModelRow } from "../model-policy";
import {
  compactEffortLabel,
  groupPresentationFor,
  modelPickerChoice,
  modelPickerMenuView,
} from "../model-picker-model";
import {
  BillingClassMark,
  defaultModelPolicyPickerMessages,
  PickerNavRow,
  type ModelPolicyPickerProps,
} from "./model-policy-picker";
import { ModelMark } from "./model-mark";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { StableLabel } from "../lib/stable-label";

const PopoverContainedPortal = containedPortal(Popover.Portal);

type ClientPickerModelRow = PickerModelRow<ClientModel>;

/** Model selection stays flat; reasoning never becomes a navigation destination. */
export function ModelPolicyPickerMenu(props: ModelPolicyPickerProps) {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const [query, setQuery] = useState("");
  const view = modelPickerMenuView(t, { ...props, showPurchasePrompts }, query);
  const { messages, rows, groups } = view;
  const selected = view.selected;
  const inherit = props.inheritOption;
  const inheriting = inherit?.selected === true;
  const inheritedRow = inherit?.model ? findPickerRow(rows, inherit.model) : null;
  const choose = (row: ClientPickerModelRow) => {
    if (props.disabled) return;
    const choice = modelPickerChoice(props, row);
    if (!choice) return;
    // A setting that can inherit always hears which row was chosen, even the
    // current one: while inheriting it makes that model the setting's own,
    // and otherwise it tells a row click apart from a Thinking choice.
    const model = choice.model ?? (inherit ? row.id : null);
    if (model !== null) props.onModelChange(model);
    // Hosts may commit the combined model/effort draft through this callback.
    props.onEffortChange(choice.effort);
    if (choice.latencyMode !== null) props.onLatencyModeChange(choice.latencyMode);
  };
  const modelRow = (row: ClientPickerModelRow) => {
    const hint = row.unavailableReason ?? row.fundingHint;
    const checked = !inheriting && row.id === (selected?.id ?? props.model);
    return (
      <PickerNavRow
        key={row.id}
        icon={
          props.collapseScopes === false ? undefined : (
            <ModelMark model={row.catalog} className="size-4 text-og-fg-muted" />
          )
        }
        label={row.label}
        hint={hint}
        disabled={props.disabled || !row.selectable}
        title={[row.label, hint].filter(Boolean).join(" · ")}
        active={row.selectable && checked}
        showChevron={false}
        trailing={
          row.catalog.cost === "free" || checked ? (
            <span className="flex items-center gap-2">
              {row.catalog.cost === "free" ? (
                <span className="rounded-full bg-og-surface-2 px-1.5 py-0.5 text-og-control text-og-fg-muted">
                  {messages.free}
                </span>
              ) : null}
              {checked ? (
                <CheckIcon className={MENU_CHECK_CLASS} aria-label={messages.selected} />
              ) : null}
            </span>
          ) : null
        }
        testId={`model-picker-choice-${row.id}`}
        onClick={() => choose(row)}
      />
    );
  };
  // The inheriting choice comes first, set apart like a group.
  const inheritSection = inherit ? (
    <section
      aria-label={inherit.label}
      className="[&+section]:mt-1.5 [&+section]:border-t [&+section]:border-og-border [&+section]:pt-1.5"
    >
      <PickerNavRow
        icon={
          inheritedRow && props.collapseScopes !== false ? (
            <ModelMark model={inheritedRow.catalog} className="size-4 text-og-fg-muted" />
          ) : undefined
        }
        label={inherit.label}
        hint={inheritedRow?.label}
        disabled={props.disabled}
        active={inheriting}
        showChevron={false}
        trailing={
          inheriting ? (
            <CheckIcon className={MENU_CHECK_CLASS} aria-label={messages.selected} />
          ) : null
        }
        testId="model-picker-choice-inherit"
        onClick={() => {
          if (!props.disabled) inherit.onSelect();
        }}
      />
    </section>
  ) : null;
  // A level of its own can always go back to Default, even when its model
  // dropped out of the catalog, offers no level to choose, or is unavailable.
  const levelPinnedWithoutChoices =
    props.allowModelOptions !== false &&
    inherit?.effort?.selected === false &&
    !(selected && view.thinking?.showThinking && view.anySelectable);
  return (
    <div
      data-testid="model-picker-menu"
      className="flex min-h-0 flex-col"
      onKeyDown={(event) => {
        if (
          !(event.target instanceof HTMLButtonElement) ||
          !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
        )
          return;
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            '[data-testid^="model-picker-choice-"]:not(:disabled)',
          ),
        );
        const index = buttons.indexOf(event.target);
        if (index < 0) return;
        event.preventDefault();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }}
    >
      {rows.some((row) => row.selectable) ? (
        <div className="border-b border-og-border py-1">
          <label className="og-model-policy-search flex items-center gap-2 px-2.5 py-0.5">
            <SearchIcon className="size-4 shrink-0 text-og-fg-subtle" aria-hidden />
            <input
              aria-label={messages.searchLabel}
              placeholder={messages.searchPlaceholder}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  event.currentTarget
                    .closest('[data-testid="model-picker-menu"]')
                    ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
                    ?.focus();
                }
              }}
              className="og-model-policy-search-input h-8 min-w-0 flex-1 bg-transparent text-og-menu text-og-fg outline-hidden placeholder:text-og-fg-subtle"
            />
          </label>
        </div>
      ) : null}
      {props.error ? (
        <p className={cn(MENU_NOTE_CLASS, "text-og-sm text-og-status-failed")} role="alert">
          {props.error}
        </p>
      ) : null}
      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1"
        data-testid="model-picker-models"
      >
        {props.loading ? (
          // Rows at the menu's row height, never a sentence, so nothing jumps.
          <div role="status" aria-label={messages.loading}>
            {[58, 44, 66, 50].map((width) => (
              <div key={width} aria-hidden="true" className="flex h-8 items-center gap-3 px-2.5">
                <span className="size-4 shrink-0 animate-og-tw-pulse rounded-og-md bg-og-surface-2" />
                <span
                  className="h-2.5 animate-og-tw-pulse rounded-og-md bg-og-surface-2"
                  style={{ width: `${width}%` }}
                />
              </div>
            ))}
          </div>
        ) : rows.some((row) => row.selectable) ? (
          <>
            {view.searching ? null : inheritSection}
            {groups.map((group) => (
              <section
                key={group.billingClass}
                aria-label={group.label}
                className="[&+section]:mt-1.5 [&+section]:border-t [&+section]:border-og-border [&+section]:pt-1.5"
              >
                <div className={cn(MENU_LABEL_CLASS, "flex items-center gap-2")}>
                  <BillingClassMark
                    billingClass={group.billingClass}
                    presentation={groupPresentationFor(props, group.billingClass)}
                    aria-label=""
                  />
                  <span className="min-w-0 break-words">{group.label}</span>
                </div>
                {group.description ? (
                  <p className="break-words px-2.5 pb-1 text-og-sm text-og-fg-muted">
                    {group.description}
                  </p>
                ) : null}
                {group.rows.map(modelRow)}
              </section>
            ))}
            {view.matchCount === 0 ? (
              <p className={MENU_NOTE_CLASS}>
                {view.searching ? messages.noMatches : messages.noModels}
              </p>
            ) : null}
          </>
        ) : (
          // With no model to choose, a pinned setting can still go back to
          // inheriting; the reason there's nothing to choose follows.
          <>
            {inheritSection}
            {props.connectModelsHref || rows.length > 0 ? (
              <ConnectModelsPanel
                href={props.connectModelsHref}
                claude={props.claudeSubscriptionAvailable === true}
                antigravity={props.antigravitySubscriptionAvailable === true}
                cursor={props.cursorSubscriptionAvailable === true}
                messages={messages}
              />
            ) : (
              <p className={MENU_NOTE_CLASS}>{messages.noModels}</p>
            )}
          </>
        )}
      </div>
      {(view.anySelectable &&
        selected &&
        (view.unsupportedAttachments || (props.allowModelOptions !== false && view.thinking))) ||
      levelPinnedWithoutChoices ? (
        <div className="border-t border-og-border px-2.5 py-2.5">
          {view.unsupportedAttachments && selected ? (
            <p className="pb-1.5 text-og-control leading-relaxed text-og-fg-subtle">
              {messages.unsupportedAttachments}
            </p>
          ) : null}
          {props.allowModelOptions === false ? null : selected && view.thinking ? (
            <ModelThinkingControls {...props} />
          ) : (
            <EffortDefaultOnly {...props} />
          )}
        </div>
      ) : null}
    </div>
  );
}

const CONNECT_MODEL_OPTIONS = (
  t: OpenGeniText,
  claude: boolean,
  antigravity: boolean,
  cursor: boolean,
): Array<{
  billingClass:
    | "codex_subscription"
    | "claude_subscription"
    | "supergrok_subscription"
    | "antigravity_subscription"
    | "cursor_subscription"
    | "byok"
    | "external";
  title: string;
  detail: string;
}> => [
  {
    billingClass: "codex_subscription",
    title: t("modelPolicyPickerMenu.codex"),
    detail: "ChatGPT",
  },
  ...(claude
    ? [
        {
          billingClass: "claude_subscription" as const,
          title: t("modelPolicyPicker.claude"),
          detail: "Anthropic",
        },
      ]
    : []),
  { billingClass: "supergrok_subscription", title: "SuperGrok", detail: "xAI" },
  ...(antigravity
    ? [
        {
          billingClass: "antigravity_subscription" as const,
          title: "Gemini",
          detail: "Antigravity",
        },
      ]
    : []),
  ...(cursor
    ? [{ billingClass: "cursor_subscription" as const, title: "Cursor", detail: "Composer" }]
    : []),
  {
    billingClass: "byok",
    title: t("modelPolicyPickerMenu.aiGateway"),
    detail: t("modelPolicyPickerMenu.vercel"),
  },
  { billingClass: "external", title: "OpenRouter", detail: t("modelPolicyPickerMenu.apiKey") },
];

function ConnectModelsPanel(props: {
  href: string | undefined;
  claude: boolean;
  antigravity: boolean;
  cursor: boolean;
  messages: ReturnType<typeof defaultModelPolicyPickerMessages>;
}) {
  const t = useOpenGeniText();
  return (
    <div className="px-1.5 pb-1.5 pt-2" data-testid="model-picker-connect">
      <div className="px-1.5 pb-3">
        <p className="text-og-menu font-medium tracking-tight text-og-fg">
          {props.messages.connectTitle}
        </p>
        <p className="mt-1 text-og-control leading-snug text-og-fg-subtle">
          {props.messages.connectBody}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-1">
        {CONNECT_MODEL_OPTIONS(t, props.claude, props.antigravity, props.cursor).map((option) => {
          const content = (
            <>
              <span className="flex size-8 shrink-0 items-center justify-center rounded-og-md bg-og-surface-2 text-og-fg">
                <BillingClassMark
                  billingClass={option.billingClass}
                  aria-label=""
                  className="size-4 text-og-fg"
                />
              </span>
              <span className="min-w-0">
                <span className="block truncate text-og-control font-medium text-og-fg">
                  {option.title}
                </span>
                <span className="block truncate text-og-control text-og-fg-subtle">
                  {option.detail}
                </span>
              </span>
            </>
          );
          const className =
            // An odd last tile spans both columns instead of sitting alone.
            "flex min-w-0 items-center gap-2 rounded-og-md px-1.5 py-1.5 outline-hidden transition-colors odd:last:col-span-2 hover:bg-og-hover focus-visible:ring-2 focus-visible:ring-og-accent/40";
          return props.href ? (
            <a key={option.title} href={props.href} className={className}>
              {content}
            </a>
          ) : (
            <div key={option.title} className={className}>
              {content}
            </div>
          );
        })}
      </div>
      {props.href ? (
        <a
          href={props.href}
          className="mt-2 flex h-9 w-full items-center justify-center gap-1.5 rounded-og-md border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover text-og-control font-medium outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-og-accent/40"
        >
          {props.messages.connectAction}
          <ArrowRightIcon className="size-3.5" aria-hidden />
        </a>
      ) : (
        <p className="px-1.5 pt-3 text-og-control text-og-fg-subtle">{props.messages.noModels}</p>
      )}
    </div>
  );
}

function ModelThinkingControls(props: ModelPolicyPickerProps) {
  const t = useOpenGeniText();
  const view = modelPickerMenuView(t, props, "");
  const thinking = view.thinking;
  if (!view.selected || !thinking) return null;
  const messages = view.messages;
  const efforts = thinking.efforts;
  const showThinking = thinking.showThinking;
  const showFast = thinking.showFast;
  const speeds = thinking.speeds;
  const selectedSpeed = speeds?.find((speed) => speed.id === props.latencyMode) ?? speeds?.[0];
  // "Default" follows the inherited level; the rest pin one.
  const effortInherit = props.inheritOption?.effort;
  const EFFORT_INHERIT = "inherit";
  return (
    <div className="space-y-2 text-og-control" data-testid="model-picker-reasoning">
      {showThinking || showFast ? (
        <div className="flex min-h-7 items-center justify-between gap-3">
          {showThinking ? <span className="text-og-fg-subtle">{messages.thinking}</span> : <span />}
          {showFast ? (
            <button
              type="button"
              data-testid="model-picker-fast"
              disabled={props.disabled || thinking.disabled}
              aria-pressed={props.latencyMode === "fast"}
              title={messages.fast + " · " + messages.fastRateHint}
              onClick={() =>
                props.onLatencyModeChange(props.latencyMode === "fast" ? "standard" : "fast")
              }
              className="flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-og-sm px-2 text-og-fg-muted hover:bg-og-hover focus-visible:ring-2 focus-visible:ring-og-accent/40 disabled:opacity-50"
            >
              <ZapIcon className={cn("size-3.5", props.latencyMode === "fast" && "fill-current")} />
              {messages.fast}
              <span className="text-og-fg-subtle">{messages.fastRateHint}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {showThinking ? (
        <RadioGroup.Root
          aria-label={messages.thinkingEffort}
          value={effortInherit?.selected ? EFFORT_INHERIT : thinking.value}
          // An unavailable model's levels can't be chosen, but Default stays.
          disabled={props.disabled || (thinking.disabled && !effortInherit)}
          onValueChange={(value) => {
            if (value === EFFORT_INHERIT) effortInherit?.onSelect();
            else props.onEffortChange(value as ReasoningEffort);
          }}
          orientation="horizontal"
          className="flex flex-wrap gap-0.5 rounded-og-md bg-og-surface-2 p-0.5"
        >
          {effortInherit ? (
            <RadioGroup.Item
              value={EFFORT_INHERIT}
              aria-label={effortInherit.label}
              title={effortInherit.label}
              data-testid="model-picker-effort-inherit"
              className="min-h-8 min-w-10 flex-1 cursor-pointer whitespace-nowrap rounded-og-sm px-1.5 text-og-control text-og-fg-muted outline-hidden transition-colors hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 data-[state=checked]:bg-og-surface-1 data-[state=checked]:text-og-fg data-[state=checked]:shadow-og-tw-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              {effortInherit.label}
            </RadioGroup.Item>
          ) : null}
          {efforts.map((effort) => (
            <RadioGroup.Item
              key={effort}
              value={effort}
              disabled={thinking.disabled}
              aria-label={labelReasoningEffort(t, effort)}
              title={labelReasoningEffort(t, effort)}
              className="min-h-8 min-w-10 flex-1 cursor-pointer whitespace-nowrap rounded-og-sm px-1.5 text-og-control text-og-fg-muted outline-hidden transition-colors hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 data-[state=checked]:bg-og-surface-1 data-[state=checked]:text-og-fg data-[state=checked]:shadow-og-tw-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              {compactEffortLabel(t, effort, labelReasoningEffort(t, effort))}
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
      ) : effortInherit && !effortInherit.selected ? (
        <EffortDefaultOnly {...props} />
      ) : null}
      {speeds && selectedSpeed ? (
        <div className="space-y-2 pt-1" data-testid="model-picker-speed">
          <div className="flex min-h-7 items-center justify-between gap-3">
            <span className="text-og-fg-subtle">{messages.speed}</span>
            {selectedSpeed.hint ? (
              <span className="text-og-fg-subtle">{selectedSpeed.hint}</span>
            ) : null}
          </div>
          <RadioGroup.Root
            aria-label={messages.speed}
            value={selectedSpeed.id}
            disabled={props.disabled || thinking.disabled}
            onValueChange={(value) => props.onLatencyModeChange(value as LatencyMode)}
            orientation="horizontal"
            className="flex flex-wrap gap-0.5 rounded-og-md bg-og-surface-2 p-0.5"
          >
            {speeds.map((speed) => (
              <RadioGroup.Item
                key={speed.id}
                value={speed.id}
                aria-label={speed.hint ? `${speed.label} · ${speed.hint}` : speed.label}
                title={speed.hint ? `${speed.label} · ${speed.hint}` : speed.label}
                className="flex min-h-8 min-w-10 flex-1 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-og-sm px-1.5 text-og-control text-og-fg-muted outline-hidden transition-colors hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 data-[state=checked]:bg-og-surface-1 data-[state=checked]:text-og-fg data-[state=checked]:shadow-og-tw-sm disabled:cursor-not-allowed disabled:opacity-50"
              >
                {speed.id === "standard" ? null : (
                  <ZapIcon
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0",
                      speed.id === selectedSpeed.id && "fill-current",
                    )}
                  />
                )}
                <StableLabel>{speed.label}</StableLabel>
              </RadioGroup.Item>
            ))}
          </RadioGroup.Root>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Thinking with only its Default choice, for a level of its own whose model
 * has no levels to show (dropped from the catalog, or offering no choice).
 */
function EffortDefaultOnly(props: ModelPolicyPickerProps) {
  const t = useOpenGeniText();
  const effortInherit = props.inheritOption?.effort;
  if (!effortInherit || effortInherit.selected) return null;
  const messages = modelPickerMenuView(t, props, "").messages;
  return (
    <div className="space-y-2 text-og-control" data-testid="model-picker-reasoning-default">
      <div className="flex min-h-7 items-center">
        <span className="text-og-fg-subtle">{messages.thinking}</span>
      </div>
      <RadioGroup.Root
        aria-label={messages.thinkingEffort}
        value=""
        disabled={props.disabled}
        onValueChange={() => effortInherit.onSelect()}
        orientation="horizontal"
        className="flex flex-wrap gap-0.5 rounded-og-md bg-og-surface-2 p-0.5"
      >
        <RadioGroup.Item
          value="inherit"
          aria-label={effortInherit.label}
          title={effortInherit.label}
          data-testid="model-picker-effort-inherit"
          className="min-h-8 min-w-10 flex-1 cursor-pointer whitespace-nowrap rounded-og-sm px-1.5 text-og-control text-og-fg-muted outline-hidden transition-colors hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {effortInherit.label}
        </RadioGroup.Item>
      </RadioGroup.Root>
    </div>
  );
}

export function ModelPolicyPickerPopover(
  props: ModelPolicyPickerProps & {
    anchor: RefObject<HTMLButtonElement | null>;
    contentId: string;
    portalStyle: CSSProperties;
  },
) {
  const t = useOpenGeniText();
  const outside = useRef(false);
  const messages = { ...defaultModelPolicyPickerMessages(t), ...props.messages };
  return (
    <Popover.Root open onOpenChange={(open) => props.onOpenChange?.(open)}>
      <Popover.Anchor virtualRef={props.anchor} />
      <PopoverContainedPortal>
        <Popover.Content
          id={props.contentId}
          aria-label={messages.label}
          align="start"
          side={props.menuSide ?? "bottom"}
          sideOffset={8}
          collisionPadding={12}
          onInteractOutside={(event) => {
            if (props.anchor.current?.contains(event.target as Node)) event.preventDefault();
            else outside.current = true;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (outside.current) return;
            // Back where the host's key opened the menu (typing in the composer), else the trigger.
            const opener = props.returnFocusRef?.current;
            (opener?.isConnected ? opener : props.anchor.current)?.focus();
          }}
          className={cn(
            MENU_SURFACE_CLASS,
            "og-root og-model-policy-menu z-50 flex max-h-[min(32rem,var(--radix-popover-content-available-height))] w-[22rem] max-w-[calc(100vw-16px)] flex-col overflow-hidden p-[var(--og-model-picker-menu-padding)]",
            props.contentClassName,
          )}
          style={{ ...props.portalStyle, ...props.contentStyle }}
          data-testid="model-picker-content"
          data-og-model-picker=""
        >
          <ModelPolicyPickerMenu {...props} />
        </Popover.Content>
      </PopoverContainedPortal>
    </Popover.Root>
  );
}
