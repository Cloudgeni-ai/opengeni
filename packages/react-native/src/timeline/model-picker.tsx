import type { ClientModel, LatencyMode, ReasoningEffort } from "@opengeni/sdk";
import {
  compactEffortLabel,
  groupPresentationFor,
  modelPickerChoice,
  modelPickerMenuView,
  type ModelPickerGroupPresentation,
  type ModelPickerInput,
} from "@opengeni/react/model-picker-model";
import {
  labelReasoningEffort,
  requiredPlanHint,
  type PickerBillingClass,
} from "@opengeni/react/model-policy";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { Icon, type NativeIconName } from "./icon";
import { ModelMark } from "./session-list";
import { BottomSheetScrollView } from "./sheet";
import { SystemModelPickerSurface } from "./model-picker-surface";
import { PlatformButton } from "./platform-button";
import { ComposerPill, type ComposerPillProps } from "./composer";
import {
  hasSystemModelMenu,
  ModelPickerTrigger,
  type ModelMenuAction,
} from "./model-picker-trigger";
import { fontStyle, useNativeTimelineTheme, useTextFieldSelectionColors } from "./theme";
import { LabelText } from "./label-text";
import { touchTargetSlop, MIN_TOUCH_TARGET } from "./touch-target";

/* ----------------------------------------------------------------------------
   The web composer's model menu as a native sheet: search, payment groups with
   maker marks, the selected check, unavailable rows with their reason, and the
   Thinking segmented control with Fast. Everything it shows comes from the
   shared model picker model; only the chrome is native.
   -------------------------------------------------------------------------- */

type ModelPickerSelectionProps = ModelPickerInput<ReactNode> & {
  loading?: boolean | undefined;
  error?: string | null | undefined;
  disabled?: boolean | undefined;
  onModelChange: (modelId: string) => void;
  onEffortChange: (effort: ReasoningEffort) => void;
  onLatencyModeChange: (mode: LatencyMode) => void;
  /** Called after a choice, for host haptics. */
  onSelectionFeedback?: (() => void) | undefined;
};

export type ModelPickerContentProps = ModelPickerSelectionProps & {
  open: boolean;
  onClose: () => void;
};

export type ModelPickerSheetProps = ModelPickerContentProps & {
  /** Replace the whole system picker while using the same catalog and callbacks. */
  renderPicker?: ((props: ModelPickerContentProps) => ReactNode) | undefined;
};

export type ComposerModelPickerProps = Omit<ModelPickerSheetProps, "open" | "onClose"> & {
  pill: Omit<ComposerPillProps, "onPress" | "renderTrigger">;
  /** Reload the catalog when opening the full catalog or retrying a failed load. */
  onRefresh?: (() => void) | undefined;
};

/** The composer picker opens a menu anchored to its pill; the full catalog remains searchable. */
export function ComposerModelPicker({
  pill,
  renderPicker,
  onRefresh,
  ...props
}: ComposerModelPickerProps) {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts() && props.showPurchasePrompts !== false;
  const [open, setOpen] = useState(false);
  const openCatalog = () => {
    onRefresh?.();
    setOpen(true);
  };
  const hosted = Boolean(renderPicker) || !hasSystemModelMenu();
  const view = modelPickerMenuView(t, { ...props, showPurchasePrompts }, "");
  const callbacks = new Map<string, () => void>();
  const { messages, groups, thinking } = view;
  const actions: ModelMenuAction[] = [];
  const action = (
    id: string,
    title: string,
    invoke?: () => void,
    on?: boolean,
  ): ModelMenuAction => {
    if (invoke) callbacks.set(id, invoke);
    return { id, title, ...(on ? { state: "on" } : {}), attributes: { disabled: !invoke } };
  };
  const chooseEffort = (effort: ReasoningEffort) => {
    props.onEffortChange(effort);
    props.onSelectionFeedback?.();
  };
  const chooseLatency = (mode: LatencyMode) => {
    props.onLatencyModeChange(mode);
    props.onSelectionFeedback?.();
  };
  if (!hosted && !props.disabled) {
    actions.push({
      ...action("catalog", t("modelPickerModel.searchModelsOrProviders"), openCatalog),
      image: "magnifyingglass",
    });
    if (props.loading) actions.push(action("loading", messages.loading));
    if (props.error) actions.push(action("error", props.error));
    if (!props.loading && !props.error && groups.length === 0)
      actions.push(action("empty", messages.noModels));
    for (const group of groups) {
      const entries = group.rows.map((row) => {
        const hint =
          row.unavailableReason ??
          (!showPurchasePrompts ? row.fundingHint : requiredPlanHint(t, row.catalog));
        return action(
          `model:${row.id}`,
          [row.label, hint].filter(Boolean).join(" · "),
          row.selectable ? () => selectPickerModel(props, row) : undefined,
          row.id === props.model,
        );
      });
      if (groups.length === 1) actions.push(...entries);
      else
        actions.push({
          id: `group:${group.billingClass}`,
          title: group.label,
          subactions: entries,
        });
    }
    if (thinking?.showThinking) {
      actions.push({
        id: "thinking",
        title: messages.thinkingEffort ?? messages.thinking,
        displayInline: true,
        subactions: thinking.efforts.map((effort) =>
          action(
            `effort:${effort}`,
            labelReasoningEffort(t, effort),
            thinking.disabled ? undefined : () => chooseEffort(effort),
            effort === thinking.value,
          ),
        ),
      });
    }
    if (thinking?.speeds) {
      actions.push({
        id: "speed",
        title: t("modelPickerModel.speed"),
        subactions: thinking.speeds.map((speed) =>
          action(
            `speed:${speed.id}`,
            [speed.label, speed.hint].filter(Boolean).join(" · "),
            thinking.disabled ? undefined : () => chooseLatency(speed.id),
            speed.id === props.latencyMode,
          ),
        ),
      });
    } else if (thinking?.showFast) {
      actions.push(
        action(
          "fast",
          [messages.fast, messages.fastRateHint].filter(Boolean).join(" · "),
          thinking.disabled
            ? undefined
            : () => chooseLatency(props.latencyMode === "fast" ? "standard" : "fast"),
          props.latencyMode === "fast",
        ),
      );
    }
    if (view.unsupportedAttachments && messages.unsupportedAttachments)
      actions.push(action("attachments", messages.unsupportedAttachments));
  }
  return (
    <>
      {hosted || props.disabled ? (
        <ComposerPill {...pill} onPress={props.disabled ? undefined : openCatalog} />
      ) : (
        <ComposerPill
          {...pill}
          renderTrigger={(label, accessibilityLabel) => (
            <ModelPickerTrigger
              accessibilityLabel={accessibilityLabel}
              actions={actions}
              onAction={(id) => callbacks.get(id)?.()}
            >
              {label}
            </ModelPickerTrigger>
          )}
        />
      )}
      {open ? (
        <ModelPickerSheet
          {...props}
          renderPicker={renderPicker}
          open={open}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function selectPickerModel(
  props: ModelPickerSelectionProps,
  row: ReturnType<typeof modelPickerMenuView>["rows"][number],
) {
  if (props.disabled) return;
  const choice = modelPickerChoice(props, row);
  if (!choice) return;
  if (choice.model !== null) props.onModelChange(choice.model);
  props.onEffortChange(choice.effort);
  if (choice.latencyMode !== null) props.onLatencyModeChange(choice.latencyMode);
  props.onSelectionFeedback?.();
}

const GROUP_ICON: Record<PickerBillingClass, NativeIconName> = {
  opengeni_credits: "sparkles",
  external: "globe",
  codex_subscription: "sparkles",
  claude_subscription: "sparkles",
  supergrok_subscription: "sparkles",
  byok: "key-round",
  organization_byok: "key-round",
};

/** The subscription rails carry their maker's mark, as on web. */
const GROUP_MARK_MODEL: Partial<Record<PickerBillingClass, string>> = {
  codex_subscription: "codex/gpt",
  claude_subscription: "claude",
  supergrok_subscription: "grok",
};

function GroupMark(props: {
  billingClass: PickerBillingClass;
  icon: ReactNode | undefined;
  color: string;
}) {
  if (props.icon === null) return null;
  if (props.icon !== undefined) return <>{props.icon}</>;
  const model = GROUP_MARK_MODEL[props.billingClass];
  if (model) return <ModelMark model={model} size={14} color={props.color} scaleWithText />;
  return <Icon scaleWithText name={GROUP_ICON[props.billingClass]} size={14} color={props.color} />;
}

export function ModelPickerSheet({ renderPicker, ...props }: ModelPickerSheetProps) {
  return renderPicker ? <>{renderPicker(props)}</> : <DefaultModelPicker {...props} />;
}

function DefaultModelPicker(props: ModelPickerContentProps) {
  const theme = useNativeTimelineTheme();
  const textFieldColors = useTextFieldSelectionColors();
  const c = theme.colors;
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts() && props.showPurchasePrompts !== false;
  const [query, setQuery] = useState("");
  const view = modelPickerMenuView(t, { ...props, showPurchasePrompts }, query);
  const { messages, groups, thinking } = view;
  const selectedSpeed =
    thinking?.speeds?.find((speed) => speed.id === props.latencyMode) ?? thinking?.speeds?.[0];
  const close = () => {
    setQuery("");
    props.onClose();
  };
  const label = { ...fontStyle(theme), fontSize: 15, color: c.fg };
  const muted = { ...fontStyle(theme), fontSize: 13, color: c["fg-muted"] };
  return (
    <SystemModelPickerSurface open={props.open} onClose={close} accessibilityLabel={messages.label}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 20,
          paddingTop: 0,
          paddingBottom: 6,
        }}
      >
        <Text
          accessibilityRole="header"
          style={{ ...fontStyle(theme, 600), fontSize: 17, color: c.fg }}
        >
          {messages.label}
        </Text>
        <PlatformButton
          appearance="quiet"
          label={t("native.timeline.modelPicker.done")}
          onPress={close}
          fallback={
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("native.timeline.modelPicker.done")}
              onPress={close}
              hitSlop={8}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 4 }}
            >
              <Text style={{ ...fontStyle(theme, 600), fontSize: 16, color: c.accent }}>
                {t("native.timeline.modelPicker.done")}
              </Text>
            </Pressable>
          }
        />
      </View>
      {view.anySelectable ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            marginHorizontal: 16,
            marginBottom: 4,
            paddingHorizontal: 12,
            minHeight: 40,
            borderRadius: theme.radius.md,
            backgroundColor: c["surface-2"],
          }}
        >
          <Icon scaleWithText name="search" size={16} color={c["fg-subtle"]} />
          <TextInput
            {...textFieldColors}
            accessibilityLabel={messages.searchLabel}
            placeholder={messages.searchPlaceholder}
            placeholderTextColor={c["fg-subtle"]}
            value={query}
            onChangeText={setQuery}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            style={{
              ...fontStyle(theme),
              flex: 1,
              fontSize: 16,
              color: c.fg,
              paddingVertical: 8,
            }}
          />
        </View>
      ) : null}
      {props.error ? (
        <Text
          accessibilityRole="alert"
          style={{
            ...muted,
            color: c["status-failed"],
            paddingHorizontal: 20,
            paddingVertical: 6,
          }}
        >
          {props.error}
        </Text>
      ) : null}
      <BottomSheetScrollView
        style={{ flexGrow: 0 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingVertical: 4 }}
      >
        {props.loading ? (
          <View accessibilityRole="progressbar" accessibilityLabel={messages.loading}>
            {[58, 44, 66, 50].map((width) => (
              <View
                key={width}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  height: 48,
                  paddingHorizontal: 20,
                }}
              >
                <View
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    backgroundColor: c["surface-2"],
                  }}
                />
                <View
                  style={{
                    height: 10,
                    width: `${width}%`,
                    borderRadius: 4,
                    backgroundColor: c["surface-2"],
                  }}
                />
              </View>
            ))}
          </View>
        ) : view.anySelectable ? (
          <>
            {groups.map((group, index) => (
              <View
                key={group.billingClass}
                accessibilityLabel={group.label}
                style={
                  index > 0
                    ? {
                        marginTop: 6,
                        paddingTop: 6,
                        borderTopWidth: 1,
                        borderTopColor: c.border,
                      }
                    : undefined
                }
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 20,
                    paddingTop: 8,
                    paddingBottom: 2,
                  }}
                >
                  <GroupMark
                    billingClass={group.billingClass}
                    icon={groupPresentationFor(props, group.billingClass)?.icon}
                    color={c["fg-subtle"]}
                  />
                  <Text style={{ ...fontStyle(theme, 500), fontSize: 13, color: c["fg-muted"] }}>
                    {group.label}
                  </Text>
                </View>
                {group.description ? (
                  <Text style={{ ...muted, paddingHorizontal: 20, paddingBottom: 4 }}>
                    {group.description}
                  </Text>
                ) : null}
                {group.rows.map((row) => {
                  const active = row.selectable && row.id === props.model;
                  const enabled = row.selectable && !props.disabled;
                  const hint =
                    row.unavailableReason ??
                    (!showPurchasePrompts ? row.fundingHint : requiredPlanHint(t, row.catalog));
                  return (
                    <Pressable
                      key={row.id}
                      accessibilityRole="button"
                      accessibilityLabel={[row.label, hint].filter(Boolean).join(", ")}
                      accessibilityState={{ selected: active, disabled: !enabled }}
                      disabled={!enabled}
                      onPress={() => selectPickerModel(props, row)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 12,
                        minHeight: 48,
                        paddingHorizontal: 20,
                        paddingVertical: 6,
                        backgroundColor: pressed ? c.hover : "transparent",
                        opacity: row.selectable ? 1 : 0.5,
                      })}
                    >
                      {props.collapseScopes === false ? null : (
                        <ModelMark model={row.id} size={18} color={c["fg-muted"]} scaleWithText />
                      )}
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <LabelText style={label}>{row.label}</LabelText>
                        {hint ? (
                          <LabelText lines={2} style={muted}>
                            {hint}
                          </LabelText>
                        ) : null}
                      </View>
                      {row.catalog.cost === "free" ? (
                        <Text
                          style={{
                            ...muted,
                            fontSize: 12,
                            paddingHorizontal: 8,
                            paddingVertical: 2,
                            borderRadius: 999,
                            overflow: "hidden",
                            backgroundColor: c["surface-2"],
                          }}
                        >
                          {messages.free}
                        </Text>
                      ) : null}
                      {row.id === props.model ? (
                        <Icon scaleWithText name="check" size={18} color={c.fg} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ))}
            {view.matchCount === 0 ? (
              <Text style={{ ...muted, paddingHorizontal: 20, paddingVertical: 12 }}>
                {view.searching ? messages.noMatches : messages.noModels}
              </Text>
            ) : null}
          </>
        ) : (
          <View style={{ paddingHorizontal: 20, paddingVertical: 12, gap: 4 }}>
            <Text style={{ ...fontStyle(theme, 500), fontSize: 15, color: c.fg }}>
              {messages.connectTitle}
            </Text>
            <Text style={muted}>
              {view.rows.length > 0 ? messages.connectBody : messages.noModels}
            </Text>
          </View>
        )}
      </BottomSheetScrollView>
      {view.anySelectable && view.selected && (view.unsupportedAttachments || thinking) ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: c.border,
            paddingHorizontal: 20,
            paddingTop: 12,
            gap: 8,
          }}
        >
          {view.unsupportedAttachments ? (
            <Text style={{ ...muted, color: c["fg-subtle"] }}>
              {messages.unsupportedAttachments}
            </Text>
          ) : null}
          {thinking ? (
            <>
              {thinking.showThinking || thinking.showFast ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    minHeight: 32,
                  }}
                >
                  {thinking.showThinking ? (
                    <Text style={{ ...muted, color: c["fg-subtle"] }}>{messages.thinking}</Text>
                  ) : (
                    <View />
                  )}
                  {thinking.showFast ? (
                    <Pressable
                      hitSlop={touchTargetSlop(MIN_TOUCH_TARGET, 36)}
                      accessibilityRole="switch"
                      accessibilityLabel={`${messages.fast}, ${messages.fastRateHint}`}
                      accessibilityState={{
                        checked: props.latencyMode === "fast",
                        disabled: Boolean(props.disabled || thinking.disabled),
                      }}
                      disabled={props.disabled || thinking.disabled}
                      onPress={() => {
                        props.onLatencyModeChange(
                          props.latencyMode === "fast" ? "standard" : "fast",
                        );
                        props.onSelectionFeedback?.();
                      }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        minHeight: 36,
                        paddingHorizontal: 8,
                        borderRadius: theme.radius.sm,
                        backgroundColor: pressed ? c.hover : "transparent",
                      })}
                    >
                      <Icon
                        scaleWithText
                        name="zap"
                        size={14}
                        color={c["fg-muted"]}
                        fill={props.latencyMode === "fast" ? c["fg-muted"] : undefined}
                      />
                      <Text style={muted}>{messages.fast}</Text>
                      <Text style={{ ...muted, color: c["fg-subtle"] }}>
                        {messages.fastRateHint}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
              {thinking.showThinking ? (
                <SegmentedChoice
                  label={messages.thinkingEffort ?? messages.thinking}
                  value={thinking.value}
                  disabled={Boolean(props.disabled || thinking.disabled)}
                  options={thinking.efforts.map((effort) => ({
                    id: effort,
                    label: compactEffortLabel(t, effort, labelReasoningEffort(t, effort)),
                    accessibilityLabel: labelReasoningEffort(t, effort),
                  }))}
                  onChange={(effort) => {
                    props.onEffortChange(effort);
                    props.onSelectionFeedback?.();
                  }}
                />
              ) : null}
              {thinking.speeds ? (
                <>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      minHeight: 32,
                    }}
                  >
                    <Text style={{ ...muted, color: c["fg-subtle"] }}>{messages.speed}</Text>
                    {selectedSpeed?.hint ? (
                      <Text style={{ ...muted, color: c["fg-subtle"] }}>{selectedSpeed.hint}</Text>
                    ) : null}
                  </View>
                  <SegmentedChoice
                    label={messages.speed ?? messages.fast}
                    value={selectedSpeed?.id ?? "standard"}
                    disabled={Boolean(props.disabled || thinking.disabled)}
                    options={thinking.speeds.map((speed) => ({
                      id: speed.id,
                      label: speed.label,
                      accessibilityLabel: speed.hint
                        ? `${speed.label}, ${speed.hint}`
                        : speed.label,
                      icon: speed.id === "standard" ? undefined : "zap",
                    }))}
                    onChange={(speed) => {
                      props.onLatencyModeChange(speed);
                      props.onSelectionFeedback?.();
                    }}
                  />
                </>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </SystemModelPickerSurface>
  );
}

/** A horizontal single-choice row, shared by the effort and speed choices. */
function SegmentedChoice<T extends string>(props: {
  label: string | undefined;
  value: T;
  disabled: boolean;
  options: ReadonlyArray<{
    id: T;
    label: string;
    accessibilityLabel: string;
    icon?: NativeIconName | undefined;
  }>;
  onChange: (value: T) => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={props.label}
      style={{
        flexDirection: "row",
        gap: 2,
        padding: 2,
        borderRadius: theme.radius.md,
        backgroundColor: c["surface-2"],
      }}
    >
      {props.options.map((option) => {
        const checked = option.id === props.value;
        const color = checked ? c.fg : c["fg-muted"];
        return (
          <Pressable
            hitSlop={touchTargetSlop(MIN_TOUCH_TARGET, 36)}
            key={option.id}
            accessibilityRole="radio"
            accessibilityLabel={option.accessibilityLabel}
            accessibilityState={{ checked, disabled: props.disabled }}
            disabled={props.disabled}
            onPress={() => {
              if (!checked) props.onChange(option.id);
            }}
            style={{
              flex: 1,
              flexDirection: "row",
              gap: 4,
              minHeight: 36,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: theme.radius.sm,
              backgroundColor: checked ? c["surface-1"] : "transparent",
              opacity: props.disabled ? 0.5 : 1,
              ...(checked
                ? {
                    shadowColor: "#000",
                    shadowOpacity: 0.06,
                    shadowRadius: 2,
                    shadowOffset: { width: 0, height: 1 },
                    elevation: 1,
                  }
                : null),
            }}
          >
            {option.icon ? (
              <Icon
                scaleWithText
                name={option.icon}
                size={13}
                color={color}
                fill={checked ? color : undefined}
              />
            ) : null}
            <LabelText style={{ ...fontStyle(theme), fontSize: 13, color }}>
              {option.label}
            </LabelText>
          </Pressable>
        );
      })}
    </View>
  );
}

export type { ClientModel, ModelPickerGroupPresentation };
