import { accessNeededWording } from "@opengeni/react/approval-review-model";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { ChatClient } from "@opengeni/sdk";
import {
  authNeededPresentation,
  canFinishPreparedMcpSetup,
  capabilityReconnectConnectionId,
  inChatConnectDecision,
  isInChatConnectRequest,
  isInChatReconnect,
  isPreparedMcpSetup,
  sessionAuthRecommendation,
  useConnectSetupFlow,
  useInChatConnectSupport,
  useIntegrationCapabilityConnect,
  useMcpCapabilityConnect,
  usePreparedMcpSetupAccess,
  usePreparedMcpSetupAttempt,
  useChatConnectionsAllowed,
  useConnect,
  showsMcpServerLabel,
  type ConnectAttempt,
  type ConnectAttemptHints,
  type ConnectController,
  type InChatConnectSource,
} from "@opengeni/react/in-chat-connect-model";
import type { MachineMoveChat } from "@opengeni/react/machine-request-model";
import type { AuthNeededItem, TimelineItem } from "@opengeni/react/session";
import type { CapabilityCatalogItem, HumanInputSecretSpec, OpenGeniClient } from "@opengeni/sdk";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type RefObject,
} from "react";
import { Linking, Pressable, Text, TextInput, View } from "react-native";
import { allowMoreAccess } from "./allow-more-access";
import { Button } from "./controls";
import { nativeConnectWindowHost, type NativeConnectBrowser } from "./connect-window";
import {
  ConnectionMark,
  bundledConnectionLogos,
  nativeConnectionLogos,
  type ConnectionLogoHost,
} from "./connection-mark";
import { DecisionActions, DecisionButton, DecisionCard } from "./decision-card";
import { Icon, type NativeIconName } from "./icon";
import { useInlineInputFocus } from "./inline-input-focus";
import { SecureValueInput } from "./secret-field";
import { defaultSecretFieldMessages, secretInputTraits } from "./secret-field-model";
import {
  NativeMachineRequestCard,
  NativeRepeatedCapabilityRequestNote,
  NativeRepeatedMachineRequestNote,
  type NativeMachineRequestClient,
} from "./machine-request-card";
import { Selector } from "./selector";
import { useNativeImageProxyState } from "../image-proxy";
import { fontStyle, useNativeTimelineTheme, useTextFieldSelectionColors } from "./theme";
import { LabelText } from "./label-text";

/* ----------------------------------------------------------------------------
   An agent's "connect your account" request, finished in the chat: the same
   cards and decisions as the web conversation (shared from
   @opengeni/react/in-chat-connect-model), drawn natively. Sign-in opens the
   system sign-in browser and returns to the app; keys go into the secure
   field and never enter React state. Each card follows the attempt's durable
   state, so the window closing is never taken as success, and once setup is
   done the agent continues the request that asked.
   -------------------------------------------------------------------------- */

export { nativeConnectWindowHost, type NativeConnectBrowser } from "./connect-window";

export interface NativeInChatConnectOptions {
  browser: NativeConnectBrowser;
  /**
   * The exact page the provider returns to after sign-in, usually one that
   * hands the person back to this app.
   */
  returnUrl: string;
  /** Open an ordinary link (an approval link to pass on, a verification page). */
  openUrl?: ((url: string) => void) | undefined;
  /**
   * Where cards remember an unfinished attempt (for example the app's secure
   * storage), so setup picks up again after the app was closed mid-sign-in.
   */
  attemptHints?: ConnectAttemptHints | undefined;
  /**
   * Share a link to this conversation (for example through the system share
   * sheet). A computer connects from the computer itself, so with this a
   * request to connect one says so and offers the link to open there.
   */
  shareConversation?: (() => void) | undefined;
}

/**
 * The renderer for agents' connect requests in a native conversation: reads
 * the person's grant and the catalog only while such a request is on screen,
 * then draws the card the web conversation would.
 */
export function useNativeInChatConnect({
  client,
  workspaceId,
  sessionId,
  items,
  options,
  chat,
  onChatMoved,
}: {
  client: ChatClient<OpenGeniClient> | undefined;
  workspaceId: string;
  sessionId: string;
  items: readonly TimelineItem[];
  options: NativeInChatConnectOptions | undefined;
  /**
   * What a composer Send would carry now, so allowing a machine the agent
   * asked for moves the chat there by the composer's own rules. Without it a
   * machine request offers only the link to open this chat on that computer.
   */
  chat?: (() => MachineMoveChat) | undefined;
  /** Re-read the session once the chat moved to another machine. */
  onChatMoved?: (() => Promise<void> | void) | undefined;
}): ((item: AuthNeededItem) => ReactNode) | undefined {
  const needed = useMemo(
    () =>
      items.some(
        (item) =>
          item.kind === "auth-needed" && (isInChatConnectRequest(item) || isInChatReconnect(item)),
      ),
    [items],
  );
  const enabled = Boolean(client && options);
  const source = (client ?? {}) as Partial<InChatConnectSource>;
  const chatConnections = useChatConnectionsAllowed(
    (client ?? {}) as Parameters<typeof useChatConnectionsAllowed>[0],
  );
  const support = useInChatConnectSupport(
    source,
    workspaceId,
    needed && enabled && chatConnections,
  );
  // The catalog read for connect requests also finds each one's logo; third
  // parties' logos show once the image proxy has a ticket.
  const imageProxy = useNativeImageProxyState();
  const logos = useMemo(
    () =>
      nativeConnectionLogos(
        support.status === "ready" ? [...support.catalog.values()] : [],
        client as Partial<ConnectionLogoHost> | undefined,
        imageProxy,
      ),
    [support, client, imageProxy],
  );
  const latest = useRef(options);
  latest.current = options;
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const movedRef = useRef(onChatMoved);
  movedRef.current = onChatMoved;
  const hasChat = chat !== undefined;
  const readChat = useCallback(() => chatRef.current!(), []);
  const moved = useCallback(() => movedRef.current?.(), []);
  const t = useOpenGeniText();
  return useCallback(
    (notice: AuthNeededItem) => {
      const host = latest.current;
      // A notice about an account that stopped working names a connection, not
      // a connector: with the catalog read, it is that connector's own
      // reconnect card, as on the web.
      const connector =
        support.status === "ready" && isInChatReconnect(notice)
          ? sessionAuthRecommendation(t, notice, [...support.catalog.values()])
          : undefined;
      const reconnects = connector
        ? inChatConnectDecision(connector, support, chatConnections).kind
        : undefined;
      // Without a card to press, the notice keeps its own words and reason.
      const item =
        connector && (reconnects === "card" || reconnects === "integration") ? connector : notice;
      const logo = logos.forServer(item.capability?.id, item.providerDomain);
      if (item.capability?.id === "api:connected-machine") {
        // The same request was made again further down, where its card is live.
        if (item.askedAgainLater)
          return <NativeRepeatedMachineRequestNote chrome={item.purpose === "chrome"} />;
        // A computer (and its Chrome) connects from the computer itself,
        // never from this phone: offer the link to open this chat there.
        const share = (
          <NativeAuthNeededRow item={item} onShareConversation={host?.shareConversation} />
        );
        if (item.purpose === "chrome" || !client || !hasChat) return share;
        // A machine already connected can be chosen right here.
        return (
          <NativeMachineRequestCard
            key={`${workspaceId}:${sessionId}:${item.id}`}
            item={item}
            client={client as unknown as NativeMachineRequestClient}
            workspaceId={workspaceId}
            sessionId={sessionId}
            chat={readChat}
            onMoved={moved}
            onShareConversation={host?.shareConversation}
            fallback={share}
          />
        );
      }
      // The same connection was asked for again further down, where its card is live.
      if (item.capability && item.askedAgainLater && !item.setupRequest)
        return <NativeRepeatedCapabilityRequestNote name={item.capability.name} />;
      if (!client || !host || !chatConnections)
        return <NativeAuthNeededRow item={item} logo={logo} />;
      const key = `${workspaceId}:${sessionId}:${item.id}`;
      // A failed read says nothing about this person's access: offer to try
      // again rather than a card that claims they cannot connect.
      if (
        support.status === "failed" &&
        (isInChatConnectRequest(item) || (isInChatReconnect(item) && !item.authorizationUrl))
      )
        return <NativeConnectLoadFailed item={item} logo={logo} onRetry={support.retry} />;
      if (isPreparedMcpSetup(item)) {
        // A server not in the catalog yet: found by its address, as on the web.
        const endpointUrl = item.setupRequest?.endpointUrl;
        const proposed =
          logo ??
          (endpointUrl
            ? logos.forItem({
                id: "",
                kind: "mcp",
                source: "manual",
                logoAssetPath: null,
                metadata: {},
                mcpUrl: endpointUrl,
                endpointUrl,
              } as unknown as CapabilityCatalogItem)
            : null);
        if (support.status === "idle" || support.status === "loading")
          return <NativeAuthNeededRow item={item} logo={proposed} />;
        return (
          <NativePreparedMcpSetupCard
            key={`${key}:${JSON.stringify(item.setupRequest)}`}
            client={client}
            workspaceId={workspaceId}
            sessionId={sessionId}
            item={item}
            canConfigure={canFinishPreparedMcpSetup(support)}
            options={host}
            logo={proposed}
          />
        );
      }
      // The grant and catalog decide which card, exactly as on the web.
      const decision = inChatConnectDecision(item, support, chatConnections);
      if (decision.kind === "unavailable")
        return <NativeAuthNeededRow item={item} logo={logo} setupUnavailable />;
      if (decision.kind === "integration")
        return (
          <NativeIntegrationCapabilityCard
            key={`${key}:${decision.capabilityId}`}
            client={client}
            workspaceId={workspaceId}
            sessionId={sessionId}
            capabilityId={decision.capabilityId}
            name={decision.name}
            logo={logos.forServer(decision.capabilityId, item.providerDomain)}
            rationale={item.capability?.rationale ?? ""}
            cardId={item.id}
            options={host}
          />
        );
      if (decision.kind === "card")
        return (
          <NativeMcpCapabilityCard
            key={`${key}:${decision.item.id}`}
            client={client}
            workspaceId={workspaceId}
            sessionId={sessionId}
            capabilityId={decision.item.id}
            name={decision.item.name}
            logo={logos.forItem(decision.item, item.providerDomain)}
            personalOnly={decision.personalOnly}
            reconnectConnectionId={capabilityReconnectConnectionId(item)}
            rationale={item.capability?.rationale ?? ""}
            cardId={item.id}
            options={host}
          />
        );
      // A connected account that needs more access: allow it right here.
      if (
        item.reason === "insufficient_scope" &&
        item.authoritySource !== "host" &&
        item.connectionId &&
        item.scopes.length > 0 &&
        !item.capability &&
        !item.setupRequest
      )
        return (
          <NativeMoreAccessCard
            key={key}
            client={client}
            workspaceId={workspaceId}
            sessionId={sessionId}
            item={item}
            connectionId={item.connectionId}
            options={host}
            logo={logo}
          />
        );
      return <NativeAuthNeededRow item={item} logo={logo} />;
    },
    [client, workspaceId, sessionId, support, chatConnections, hasChat, readChat, moved, logos, t],
  );
}

/**
 * A connected account that lacks the access an action needed: Allow opens the
 * provider's own page in the sign-in browser, and the agent carries on once
 * the account has it.
 */
function NativeMoreAccessCard({
  client,
  workspaceId,
  sessionId,
  item,
  connectionId,
  options,
  logo,
}: {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
  item: AuthNeededItem;
  connectionId: string;
  options: NativeInChatConnectOptions;
  logo: string | null;
}) {
  const t = useOpenGeniText();
  const [run, setRun] = useState<{ busy: boolean; done: boolean; error: string | null }>({
    busy: false,
    done: false,
    error: null,
  });
  // Presses land before the busy state re-renders. Not ended on unmount: the
  // conversation may recycle this row while the sign-in browser covers it.
  const running = useRef(false);
  const allow = async () => {
    if (running.current) return;
    running.current = true;
    setRun({ busy: true, done: false, error: null });
    try {
      await allowMoreAccess({
        t,
        client,
        workspaceId,
        connectionId,
        scopes: item.scopes,
        consent: accessNeededWording(t, item).consent,
        options,
        continueAfterSetup: () =>
          client.continueAfterCapabilitySetup(workspaceId, sessionId, { connectionId }),
      });
      setRun({ busy: false, done: true, error: null });
    } catch (error) {
      setRun({
        busy: false,
        done: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running.current = false;
    }
  };
  // Asked again later in this chat: only that latest card is shown, as on the web.
  if (item.askedAgainLater) return null;
  return (
    <NativeAuthNeededRow
      item={item}
      logo={logo}
      moreAccess={{
        busy: run.busy,
        done: run.done || item.setupFinished === true,
        error: run.error,
        onAllow: () => void allow(),
      }}
    />
  );
}

/** The grant or catalog could not be read: say so plainly and offer a retry. */
function NativeConnectLoadFailed({
  item,
  logo,
  onRetry,
}: {
  item: AuthNeededItem;
  logo: string | null;
  onRetry: () => void;
}) {
  const t = useOpenGeniText();
  const { theme, c } = useText();
  const name = authNeededPresentation(t, item).provider;
  return (
    <DecisionCard settled style={{ padding: 16, gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <ConnectionMark name={name} logo={logo} />
        <LabelText
          lines={2}
          style={{ ...fontStyle(theme, 600), fontSize: theme.size.md, color: c.fg, flex: 1 }}
        >
          {name}
        </LabelText>
      </View>
      <Line icon="circle-alert" role="status">
        {t("native.timeline.inChatConnect.couldNotLoad")}
      </Line>
      <DecisionActions
        primary={
          <DecisionButton
            icon="rotate-ccw"
            label={t("sessionIntegrationCapabilityCard.retry")}
            onPress={onRetry}
          />
        }
      />
    </DecisionCard>
  );
}

/* ------------------------------------------------------------------ frame -- */

function useText() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return {
    theme,
    c,
    body: { ...fontStyle(theme), fontSize: theme.size.base, lineHeight: 20, color: c.fg },
    muted: {
      ...fontStyle(theme),
      fontSize: theme.size.base,
      lineHeight: 20,
      color: c["fg-muted"],
    },
    small: { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 17, color: c["fg-muted"] },
    label: { ...fontStyle(theme, 500), fontSize: theme.size.sm, lineHeight: 18, color: c.fg },
  };
}

function Line({
  children,
  tone = "muted",
  icon,
  role,
  lines,
}: {
  children: ReactNode;
  tone?: "body" | "muted" | "small" | "error" | "waiting" | "done";
  icon?: NativeIconName | undefined;
  /**
   * `status` is announced politely (progress, outcomes); `alert` only for a
   * step that failed.
   */
  role?: "status" | "alert" | undefined;
  /** Cap the line count (the agent's reason on a connect card). */
  lines?: number | undefined;
}) {
  const text = useText();
  const color =
    tone === "error"
      ? text.c["status-failed"]
      : tone === "waiting"
        ? text.c["status-waiting"]
        : tone === "done"
          ? text.c["status-idle"]
          : undefined;
  const base =
    tone === "body" || tone === "done" ? text.body : tone === "small" ? text.small : text.muted;
  const line = (
    <Text
      accessibilityRole={role === "alert" ? "alert" : undefined}
      accessibilityLiveRegion={role === "alert" ? "assertive" : role ? "polite" : undefined}
      numberOfLines={lines}
      style={{ ...base, ...(color ? { color } : {}), flexShrink: 1 }}
    >
      {children}
    </Text>
  );
  if (!icon) return line;
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
      <View style={{ paddingTop: tone === "small" ? 1 : 3 }}>
        <Icon scaleWithText name={icon} size={13} color={color ?? text.c["fg-subtle"]} />
      </View>
      {line}
    </View>
  );
}

/**
 * The web capability card at phone width, on the shared decision card: who it
 * is, why the agent asks, and one clear action.
 */
function CapabilityFrame({
  name,
  logo,
  subtitle,
  description,
  clampDescription = false,
  complete,
  completeLabel,
  note,
  children,
}: {
  name: string;
  /** The service's logo; its letters show when there is none. */
  logo: string | null;
  subtitle?: string | undefined;
  /** The connection's kind, for hosts that show it elsewhere; the card shows none. */
  typeLabel: string;
  description?: string | undefined;
  /** The description is the agent's reason: at most two lines, so the action stays in view. */
  clampDescription?: boolean | undefined;
  complete: boolean;
  completeLabel?: string | undefined;
  note?: string | undefined;
  children?: ReactNode;
}) {
  const t = useOpenGeniText();
  const text = useText();
  const { theme, c } = text;
  return (
    <View style={{ gap: 8 }}>
      <DecisionCard
        settled={complete}
        accessibilityLabel={t("sessionCapabilityFrame.nameSetup", { name })}
        style={{ padding: 16, gap: 12 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <ConnectionMark name={name} logo={logo} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <LabelText
              accessibilityRole="header"
              lines={2}
              style={{
                ...fontStyle(theme, 600),
                fontSize: theme.size.md,
                lineHeight: 21,
                color: c.fg,
              }}
            >
              {name}
            </LabelText>
            {subtitle ? <LabelText style={text.small}>{subtitle}</LabelText> : null}
          </View>
        </View>
        {complete ? (
          <Line tone="done" role="status" icon="check">
            {completeLabel ?? t("sessionCapabilityFrame.connected")}
          </Line>
        ) : description ? (
          <Line tone="body" lines={clampDescription ? 2 : undefined}>
            {description}
          </Line>
        ) : null}
        {children}
      </DecisionCard>
      {!complete && note ? (
        <View style={{ paddingHorizontal: 4 }}>
          <Line tone="small">{note}</Line>
        </View>
      ) : null}
    </View>
  );
}

/** The card's one solid action, with "You choose what to authorize" under it. */
function PrimaryAction({
  label,
  accessibilityLabel,
  onPress,
  busy,
  disabled,
  lead,
  secondary,
}: {
  label: string;
  /** The full name when the label is only the verb the card's title completes. */
  accessibilityLabel?: string | undefined;
  onPress: () => void;
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
  /** Under the action; "You choose what to authorize" unless given. `null` shows none. */
  lead?: ReactNode | null | undefined;
  secondary?: ReactNode | undefined;
}) {
  const t = useOpenGeniText();
  return (
    <DecisionActions
      style={{ marginTop: 4 }}
      primary={
        <DecisionButton
          kind="primary"
          label={label}
          accessibilityLabel={accessibilityLabel}
          busy={busy}
          disabled={disabled}
          onPress={onPress}
        />
      }
      secondary={secondary}
      lead={
        lead === undefined ? (
          <Line tone="small" icon="shield-check">
            {t("sessionCapabilityFrame.youChooseWhatToAuthorize")}
          </Line>
        ) : (
          lead
        )
      }
    />
  );
}

function openLink(options: NativeInChatConnectOptions | undefined, url: string) {
  if (options?.openUrl) options.openUrl(url);
  else void Linking.openURL(url);
}

/* ------------------------------------------------------- connect setup -- */

function Choice({
  label,
  detail,
  multi,
  selected,
  disabled,
  onPress,
}: {
  label: string;
  detail?: string | undefined;
  multi: boolean;
  selected: boolean;
  disabled?: boolean | undefined;
  onPress: () => void;
}) {
  const text = useText();
  return (
    <Pressable
      accessibilityRole={multi ? "checkbox" : "radio"}
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 44,
        opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
      })}
    >
      <Selector multi={multi} selected={selected} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={text.label}>{label}</Text>
        {detail ? <Text style={text.small}>{detail}</Text> : null}
      </View>
    </Pressable>
  );
}

/** A key is no website password: no autofill, no saving prompt. */
const KEY_TRAITS = secretInputTraits({ itemType: "api_key" } as HumanInputSecretSpec);

type CredentialField = Extract<
  ConnectAttempt["nextAction"],
  { type: "credentials" }
>["fields"][number];

/** One credential: a choice list, a plain text field, or the secure field. */
function CredentialInput({
  field,
  disabled,
  onValue,
  register,
}: {
  field: CredentialField;
  disabled: boolean;
  onValue: (value: string) => void;
  register: (clear: (() => void) | null) => void;
}) {
  const t = useOpenGeniText();
  const text = useText();
  const { theme, c } = text;
  const secretText = defaultSecretFieldMessages(t);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [revealed, setRevealed] = useState(false);
  const [option, setOption] = useState("");
  const registerClear = useRef(register);
  registerClear.current = register;
  useEffect(() => {
    registerClear.current(() => {
      input.current?.clear();
      setRevealed(false);
      setOption("");
    });
    return () => registerClear.current(null);
  }, []);
  if (field.options) {
    const choices = field.required
      ? field.options
      : [{ value: "", label: t("connectSetup.noAccountPublicService") }, ...field.options];
    return (
      <View style={{ gap: 2 }}>
        <Text style={text.label}>{field.label}</Text>
        <View accessibilityRole="radiogroup" accessibilityLabel={field.label}>
          {choices.map((choice) => (
            <Choice
              key={choice.value || "none"}
              label={choice.label}
              multi={false}
              selected={option === choice.value}
              disabled={disabled}
              onPress={() => {
                setOption(choice.value);
                onValue(choice.value);
              }}
            />
          ))}
        </View>
      </View>
    );
  }
  return (
    <View style={{ gap: 6 }}>
      <Text style={text.label}>{field.label}</Text>
      {field.secret ? (
        <SecureValueInput
          inputRef={input}
          testID={`connect-secret-${field.name}`}
          accessibilityLabel={field.label}
          editable={!disabled}
          traits={KEY_TRAITS}
          placeholder={field.label}
          onChangeText={onValue}
          revealed={revealed}
          onRevealedChange={setRevealed}
          showLabel={secretText.show}
          hideLabel={secretText.hide}
        />
      ) : (
        <PlainInput
          inputRef={input}
          label={field.label}
          disabled={disabled}
          onValue={onValue}
          style={{
            ...fontStyle(theme),
            fontSize: theme.size.sm,
            color: c.fg,
            minHeight: 44,
            borderRadius: theme.radius.sm,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c["surface-1"],
            paddingHorizontal: 10,
          }}
        />
      )}
    </View>
  );
}

function PlainInput({
  inputRef,
  label,
  disabled,
  onValue,
  style,
}: {
  inputRef: RefObject<ComponentRef<typeof TextInput> | null>;
  label: string;
  disabled: boolean;
  onValue: (value: string) => void;
  style: object;
}) {
  const { c } = useText();
  const focus = useInlineInputFocus(() => inputRef.current);
  const textFieldColors = useTextFieldSelectionColors();
  return (
    <TextInput
      {...textFieldColors}
      ref={inputRef}
      accessibilityLabel={label}
      editable={!disabled}
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
      autoCorrect={false}
      autoCapitalize="none"
      autoComplete="off"
      importantForAutofill="no"
      onChangeText={onValue}
      placeholderTextColor={c["fg-subtle"]}
      style={style}
    />
  );
}

/** Counts controller swaps, so a view keyed by it never outlives its controller. */
function useControllerGeneration(controller: ConnectController | null): number {
  const [scope, setScope] = useState(controller);
  const [generation, setGeneration] = useState(0);
  if (scope !== controller) {
    setScope(controller);
    setGeneration(generation + 1);
  }
  return generation;
}

type NativeConnectSetupProps = {
  controller: ConnectController;
  authorizeLabel?: string | undefined;
  onAuthorize: (attempt: ConnectAttempt) => void | Promise<unknown>;
  options?: NativeInChatConnectOptions | undefined;
};

/**
 * The step after the first tap: the same steps as the web setup view. Like
 * the web form it starts fresh for each controller and each attempt, so a
 * key typed into an attempt that was cancelled can never reach a new one.
 */
export function NativeConnectSetup(props: NativeConnectSetupProps) {
  const generation = useControllerGeneration(props.controller);
  const attemptId = useConnect(props.controller).attempt?.id ?? "";
  return <ScopedConnectSetup key={`${generation}:${attemptId}`} {...props} />;
}

function ScopedConnectSetup({
  controller,
  authorizeLabel,
  onAuthorize,
  options,
}: NativeConnectSetupProps) {
  const t = useOpenGeniText();
  const text = useText();
  const flow = useConnectSetupFlow(controller, { onAuthorize, inChat: true });
  const { view, attempt } = flow;
  // Typed values live in this ref until submit, never in React state.
  const values = useRef(new Map<string, string>());
  const clears = useRef(new Map<string, () => void>());
  const [filled, setFilled] = useState<ReadonlySet<string>>(new Set());
  const [choice, setChoice] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const step = attempt ? `${attempt.id}:${attempt.revision}` : "";
  const [shownStep, setShownStep] = useState(step);
  if (shownStep !== step) {
    // A new step asks afresh: nothing typed or chosen for the last one stays.
    setShownStep(step);
    setChoice(null);
    setPicked(new Set());
    setFilled(new Set());
    values.current.clear();
  }
  if (!attempt) return <Line role="status">{flow.status}</Line>;
  const action = attempt.nextAction;
  const disabled = flow.busy;
  const toggle = (id: string) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const missingRequired =
    action.type === "credentials" &&
    action.fields.some((field) => field.required && !filled.has(field.name));
  const submit = () => {
    if (flow.busy) return;
    if (action.type === "credentials") {
      if (missingRequired) return;
      const submitted = Object.fromEntries(
        action.fields.map((field) => [field.name, values.current.get(field.name) ?? ""]),
      );
      // Empty the fields before the remote work; nothing here keeps the values.
      values.current.clear();
      for (const clear of clears.current.values()) clear();
      setFilled(new Set());
      flow.submitCredentials(submitted);
    } else if (action.type === "select_account") {
      if (choice) flow.selectAccount(choice);
    } else if (action.type === "select_resources") {
      flow.selectResources([...picked]);
    } else if (action.type === "preview") {
      flow.install([...picked]);
    }
  };
  return (
    <View
      accessibilityLabel={t("connectSetup.connectionSetup")}
      accessibilityState={{ busy: flow.busy }}
      style={{ gap: 12 }}
    >
      <View style={{ gap: 2 }}>
        <Text style={{ ...text.small, color: text.c["fg-muted"] }}>{flow.scopeLabel}</Text>
        <Line tone="body" role="status">
          {flow.status}
        </Line>
        <Line tone="small">{flow.scopeDescription}</Line>
      </View>
      {attempt.account ? (
        <Line>{t("connectSetup.accountLabel", { label: attempt.account.label })}</Line>
      ) : null}
      {flow.awaitingOwner ? (
        <View style={{ gap: 4 }}>
          <Line tone="body">{t("connectSetup.yourRequestWasSentGithub")}</Line>
          <Line>1. {t("connectSetup.anOrganizationOwnerApprovesThe")}</Line>
          <Line>2. {t("connectSetup.anOwnerThenConnectsThe")}</Line>
          <Line tone="small">{t("connectSetup.nothingIsConnectedUntilThen")}</Line>
        </View>
      ) : null}
      {flow.adminApproval ? (
        <View style={{ gap: 4 }}>
          <Line tone="waiting" role="status" icon="circle-alert">
            {flow.adminApproval.required
              ? t("connectSetup.microsoftAdminApprovalRequired")
              : t("connectSetup.microsoftAdminApprovalMaybe")}
          </Line>
          <Line>1. {t("connectSetup.sendTheApprovalLinkTo")}</Line>
          <Line>2. {t("connectSetup.afterTheyApproveConnectAgain")}</Line>
          <Button
            icon="external-link"
            label={t("connectSetup.adminApprovalLink")}
            onPress={() => openLink(options, flow.adminApproval!.url)}
            style={{ alignSelf: "flex-start" }}
          />
        </View>
      ) : null}
      {flow.errorText ? (
        <Line tone="error" role="alert" icon="circle-alert">
          {flow.errorText}
        </Line>
      ) : null}
      {flow.notice ? (
        <Line role="status" icon="circle-alert">
          {flow.notice}
        </Line>
      ) : null}
      {flow.interactive ? (
        <View key={step} style={{ gap: 12 }}>
          {attempt.state === "connected_but_incomplete" &&
          action.type === "none" &&
          !flow.awaitingOwner ? (
            <Button
              variant="primary"
              size="form"
              label={t("connectSetup.chooseTools")}
              disabled={disabled}
              onPress={flow.chooseTools}
            />
          ) : null}
          {action.type === "credentials"
            ? action.fields.map((field) => (
                <CredentialInput
                  key={field.name}
                  field={field}
                  disabled={disabled}
                  register={(clear) => {
                    if (clear) clears.current.set(field.name, clear);
                    else clears.current.delete(field.name);
                  }}
                  onValue={(value) => {
                    values.current.set(field.name, value);
                    const has = value.length > 0;
                    setFilled((current) => {
                      if (current.has(field.name) === has) return current;
                      const next = new Set(current);
                      if (has) next.add(field.name);
                      else next.delete(field.name);
                      return next;
                    });
                  }}
                />
              ))
            : null}
          {action.type === "select_account" ? (
            <View accessibilityRole="radiogroup" accessibilityLabel={t("connectSetup.account")}>
              <Text style={text.label}>{t("connectSetup.chooseAnAccount")}</Text>
              {action.accounts.map((account) => (
                <Choice
                  key={account.id}
                  label={account.label}
                  detail={account.ownership}
                  multi={false}
                  selected={choice === account.id}
                  disabled={disabled || account.status === "disabled"}
                  onPress={() => setChoice(account.id)}
                />
              ))}
              {flow.offersGitHubRequest ? (
                <Line tone="small">{t("connectSetup.donTSeeYourOrganization")}</Line>
              ) : null}
            </View>
          ) : null}
          {action.type === "select_resources" ? (
            <View>
              {action.resources.map((resource) => (
                <Choice
                  key={resource.id}
                  label={resource.label}
                  detail={resource.kind}
                  multi
                  selected={picked.has(resource.id)}
                  disabled={disabled}
                  onPress={() => toggle(resource.id)}
                />
              ))}
              {action.cursor ? (
                <Line tone="small">{t("connectSetup.moreResourcesAreAvailableReview")}</Line>
              ) : null}
            </View>
          ) : null}
          {action.type === "preview" ? (
            <View>
              <Line>{t("connectSetup.chooseTheToolsAgentsCan")}</Line>
              {action.operations.map((operation) => (
                <Choice
                  key={operation.id}
                  label={operation.label}
                  detail={operation.kind}
                  multi
                  selected={picked.has(operation.id)}
                  disabled={disabled}
                  onPress={() => toggle(operation.id)}
                />
              ))}
            </View>
          ) : null}
          {flow.formStep ? (
            <Button
              variant="primary"
              size="form"
              label={flow.submitLabel}
              busy={view.busy}
              disabled={
                disabled ||
                missingRequired ||
                (action.type === "select_account" && !choice) ||
                (action.type === "select_resources" && Boolean(action.cursor))
              }
              onPress={submit}
            />
          ) : null}
          {flow.signInHost ? (
            <Line tone="small" role="status">
              {t("connectSetup.signInAtHost", { host: flow.signInHost })}
            </Line>
          ) : null}
          {action.type === "authorize" ? (
            <Button
              icon="external-link"
              variant="primary"
              size="form"
              label={
                flow.navigating
                  ? t("connectSetup.waitingForAuthorization")
                  : flow.signInClosed
                    ? t("connectSetup.trySigningInAgain")
                    : (authorizeLabel ?? t("connectSetup.authorizeConnection"))
              }
              onPress={flow.authorize}
            />
          ) : null}
          {action.type === "wait" ? (
            <View style={{ gap: 6 }}>
              {/* In reading order: the code, the page to enter it on, then
                  what to do there. */}
              {action.userCode ? (
                <Text selectable style={text.body}>
                  {t("connectSetup.verificationCode")}{" "}
                  <Text style={fontStyle(text.theme, 600, "mono")}>{action.userCode}</Text>
                </Text>
              ) : null}
              {flow.verificationUrl ? (
                <Button
                  icon="external-link"
                  variant="primary"
                  size="form"
                  label={t("connectSetup.openProviderVerificationPageNew")}
                  onPress={() => openLink(options, flow.verificationUrl!)}
                />
              ) : null}
              <Line>{t("connectSetup.completeProviderAuthorizationThenCheck")}</Line>
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button
              variant="secondary"
              label={t("connectSetup.checkStatus")}
              disabled={disabled}
              onPress={flow.refresh}
            />
            <Button
              variant="secondary"
              label={t("connectSetup.cancelSetup")}
              disabled={disabled}
              onPress={flow.cancel}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------- reviewed integration -- */

type CardProps = {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
  capabilityId: string;
  name: string;
  rationale: string;
  options: NativeInChatConnectOptions;
  /** The chat card this is: it settles its own wait, apart from earlier cards. */
  cardId?: string | undefined;
  /** The service's logo (default: its bundled mark, if any). */
  logo?: string | null | undefined;
};

/** One-tap Connect for a reviewed integration: your own account, then the agent continues. */
export function NativeIntegrationCapabilityCard({
  client,
  workspaceId,
  sessionId,
  capabilityId,
  name,
  rationale,
  options,
  cardId,
  logo,
}: CardProps) {
  const t = useOpenGeniText();
  const [windows] = useState(() => nativeConnectWindowHost(options.browser, options.attemptHints));
  const flow = useIntegrationCapabilityConnect({
    client,
    workspaceId,
    sessionId,
    capabilityId,
    name,
    returnUrl: options.returnUrl,
    windows,
    cardId,
  });
  const { availability, attempt, busy, waiting, error } = flow;
  const connected = availability.kind === "connected";
  const settingUp =
    availability.kind === "ready" && Boolean(attempt || busy || error || flow.signInClosed);
  return (
    <CapabilityFrame
      name={name}
      logo={logo !== undefined ? logo : bundledConnectionLogos.forServer(capabilityId)}
      typeLabel={t("sessionIntegrationCapabilityCard.integration")}
      description={rationale}
      clampDescription
      complete={connected}
      completeLabel={t("sessionIntegrationCapabilityCard.connected")}
      note={t("sessionIntegrationCapabilityCard.note")}
    >
      {connected ? (
        <>
          {flow.chatAccessFailed ? (
            <Line role="status">{t("sessionIntegrationCapabilityCard.chatAccessFailed")}</Line>
          ) : null}
          {flow.notRequester ? (
            <Line role="status">{t("sessionIntegrationCapabilityCard.notRequester")}</Line>
          ) : null}
        </>
      ) : availability.kind === "unavailable" ? (
        <Line icon="circle-alert">{availability.reason}</Line>
      ) : availability.kind === "error" ? (
        <View style={{ gap: 8 }}>
          <Line icon="circle-alert" role="status">
            {t("native.timeline.inChatConnect.couldNotLoad")}
          </Line>
          <Button
            icon="rotate-ccw"
            label={t("sessionIntegrationCapabilityCard.retry")}
            onPress={flow.reload}
            style={{ alignSelf: "flex-start" }}
          />
        </View>
      ) : settingUp ? (
        <View style={{ gap: 12 }}>
          {error ? (
            <Line tone="error" role="alert" icon="circle-alert">
              {error}
            </Line>
          ) : null}
          {flow.notice ? (
            <Line role="status" icon="circle-alert">
              {flow.notice}
            </Line>
          ) : null}
          {attempt ? (
            <NativeConnectSetup
              controller={flow.controller}
              authorizeLabel={
                flow.signInClosed || error
                  ? t("connectSetup.trySigningInAgain")
                  : t("sessionIntegrationCapabilityCard.signIn")
              }
              onAuthorize={flow.authorizeAttempt}
              options={options}
            />
          ) : busy ? (
            <Line role="status">{t("sessionIntegrationCapabilityCard.preparing")}</Line>
          ) : null}
          {waiting ? (
            <WaitingForSignIn
              text={t("sessionIntegrationCapabilityCard.finishSigningIn", { name })}
              stopLabel={t("sessionIntegrationCapabilityCard.stopWaiting")}
              onStop={flow.stopWaiting}
            />
          ) : null}
          {!busy && !waiting && (flow.restartable || ((error || flow.signInClosed) && !attempt)) ? (
            <Button
              icon="rotate-ccw"
              variant="primary"
              size="form"
              label={t("sessionIntegrationCapabilityCard.tryAgain")}
              onPress={flow.start}
            />
          ) : null}
        </View>
      ) : (
        <PrimaryAction
          label={t("sessionIntegrationCapabilityCard.connect")}
          accessibilityLabel={t("sessionIntegrationCapabilityCard.connectName", { name })}
          busy={busy || availability.kind === "loading"}
          onPress={flow.start}
        />
      )}
    </CapabilityFrame>
  );
}

function WaitingForSignIn({
  text,
  stopLabel,
  onStop,
}: {
  text: string;
  stopLabel: string;
  onStop: () => void;
}) {
  const { c } = useText();
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon scaleWithText name="loader-circle" size={14} color={c["status-running"]} />
        <View style={{ flex: 1 }}>
          <Line tone="body" role="status">
            {text}
          </Line>
        </View>
      </View>
      <Button
        variant="ghost"
        label={stopLabel}
        onPress={onStop}
        style={{ alignSelf: "flex-start" }}
      />
    </View>
  );
}

/* ------------------------------------------------------------ OAuth MCP -- */

/** Sign in to an OAuth MCP server, enable it with that account, add it here, continue. */
export function NativeMcpCapabilityCard({
  client,
  workspaceId,
  sessionId,
  capabilityId,
  name,
  rationale,
  personalOnly: configuredPersonalOnly,
  reconnectConnectionId,
  options,
  cardId,
  logo,
}: CardProps & { personalOnly: boolean; reconnectConnectionId?: string | undefined }) {
  const t = useOpenGeniText();
  const text = useText();
  const [windows] = useState(() => nativeConnectWindowHost(options.browser, options.attemptHints));
  const flow = useMcpCapabilityConnect({
    client,
    workspaceId,
    sessionId,
    capabilityId,
    returnUrl: options.returnUrl,
    windows,
    personalOnly: configuredPersonalOnly,
    reconnectConnectionId,
    cardId,
  });
  const reconnecting = Boolean(reconnectConnectionId);
  const { item, personalOnly, busy, waiting, reconciling, connected, ownership, offHere } = flow;
  const title = item?.name ?? name;
  // Your own login, off here or for a connector not set up here yet: one tap
  // uses it here instead of signing in again, as on the web card. It comes
  // first even where others could use a shared connection: you already chose
  // to connect your own account. Connecting one for everyone stays a choice.
  const useOwnLoginHere = offHere !== null && !connected && item !== null;
  const ownLoginAccount = useOwnLoginHere
    ? connectionAccountLabel(
        offHere,
        t("sessionMcpCapabilityCard.yourNameAccount", { name: item.name }),
      )
    : "";
  const ownLoginQuestion = useOwnLoginHere
    ? `${
        offHere.workspaceId === workspaceId
          ? t("sessionMcpCapabilityCard.useYourLoginHere", { account: ownLoginAccount })
          : t("sessionMcpCapabilityCard.useYourLoginHereToo", { account: ownLoginAccount })
      } ${t("sessionMcpCapabilityCard.useYourLoginHereScope")}`
    : null;
  // Who can use a new connection: asked only where someone else could.
  const canShare = item !== null && !item.connectionRef && !personalOnly && !reconnecting;
  const forEveryoneInstead = (andOpen: boolean) => {
    flow.setOwnership("workspace");
    if (andOpen) void flow.open();
  };
  return (
    <CapabilityFrame
      name={title}
      logo={logo !== undefined ? logo : bundledConnectionLogos.forItem(item ?? undefined)}
      subtitle={
        (flow.reconnectAccount ? connectionAccountLabel(flow.reconnectAccount, "") : "") ||
        (item?.providerDomain ?? "")
      }
      typeLabel={showsMcpServerLabel(item) ? t("sessionMcpCapabilityCard.mcpServer") : ""}
      // While checking, the checking line stands in for the description, as on the web.
      description={
        !flow.settled && !flow.expanded ? undefined : rationale || item?.description || undefined
      }
      clampDescription={Boolean(rationale)}
      complete={flow.complete}
      note={
        !flow.settled || (flow.checkFailed && !flow.expanded)
          ? undefined
          : ((flow.signInHost ? undefined : ownLoginQuestion) ??
            t("sessionMcpCapabilityCard.returnToThisConversationAfterSigningIn"))
      }
    >
      {flow.complete ? null : !flow.settled && !flow.expanded ? (
        // Until this person's state is known, no Connect or Reconnect.
        // Not announced: a chat opening with several cards would say it once each.
        <Line>{t("sessionMcpCapabilityCard.checkingConnection")}</Line>
      ) : !flow.expanded && flow.checkFailed ? (
        // The first check failed: say so and retry it, never Connect or Reconnect.
        <View style={{ gap: 12 }}>
          <Line role="status" icon="circle-alert">
            {t("sessionMcpCapabilityCard.couldnTLoadConnectionDetails")}
          </Line>
          <PrimaryAction
            label={t("sessionMcpCapabilityCard.retry")}
            busy={busy}
            onPress={() => void flow.recheck()}
            lead={null}
          />
        </View>
      ) : !flow.expanded && useOwnLoginHere ? (
        <PrimaryAction
          label={t("sessionMcpCapabilityCard.useMyNameHere", { name: item.name })}
          busy={busy}
          onPress={() => void flow.useHere()}
          // No sign-in: there is nothing to authorize, so no line about it.
          lead={null}
          secondary={
            canShare ? (
              <DecisionButton
                label={t("sessionMcpCapabilityCard.connectAnAccountForEveryone")}
                disabled={busy}
                onPress={() => forEveryoneInstead(true)}
              />
            ) : undefined
          }
        />
      ) : !flow.expanded ? (
        <PrimaryAction
          label={
            connected
              ? t("sessionMcpCapabilityCard.useInThisConversation")
              : reconnecting
                ? t("sessionMcpCapabilityCard.reconnect")
                : t("sessionMcpCapabilityCard.connect")
          }
          accessibilityLabel={
            connected
              ? undefined
              : reconnecting
                ? t("sessionMcpCapabilityCard.reconnectName", { name: title })
                : t("sessionMcpCapabilityCard.connectName", { name: title })
          }
          busy={busy}
          // Which account is settled, so one press opens its sign-in.
          onPress={reconnecting && !connected ? flow.reconnect : flow.open}
        />
      ) : (
        <View style={{ gap: 12 }}>
          {flow.error ? (
            <Line tone="error" role="alert" icon="circle-alert">
              {flow.error}
            </Line>
          ) : null}
          {flow.notice ? <Line role="status">{flow.notice}</Line> : null}
          {!item ? (
            <View style={{ gap: 8 }}>
              <Line role="status">
                {busy
                  ? t("sessionMcpCapabilityCard.loadingConnectionDetails")
                  : t("sessionMcpCapabilityCard.connectionDetailsAreUnavailable")}
              </Line>
              <Button
                icon="rotate-ccw"
                label={t("sessionMcpCapabilityCard.retry")}
                disabled={busy}
                onPress={flow.open}
                style={{ alignSelf: "flex-start" }}
              />
            </View>
          ) : busy ? (
            waiting ? (
              <WaitingForSignIn
                text={t("sessionMcpCapabilityCard.finishSigningInWithName", { name: item.name })}
                stopLabel={t("sessionMcpCapabilityCard.stopWaiting")}
                onStop={flow.stopWaiting}
              />
            ) : (
              <Line role="status">
                {reconciling
                  ? t("sessionMcpCapabilityCard.finishingYourConnection")
                  : t("sessionMcpCapabilityCard.preparingYourConnection")}
              </Line>
            )
          ) : ownLoginQuestion && !flow.signInHost ? (
            // Your own login first, without asking who can use it; a new
            // connection for everyone stays a choice where others could use it.
            <>
              <Line tone="small">{ownLoginQuestion}</Line>
              <Button
                icon="check"
                variant="primary"
                size="form"
                label={t("sessionMcpCapabilityCard.useMyNameHere", { name: item.name })}
                disabled={flow.view.busy}
                onPress={() => void flow.useHere()}
              />
              <Button
                icon="external-link"
                label={t("sessionMcpCapabilityCard.connectADifferentAccount")}
                onPress={flow.signIn}
              />
              {canShare ? (
                <Button
                  label={t("sessionMcpCapabilityCard.connectAnAccountForEveryone")}
                  onPress={() => forEveryoneInstead(false)}
                />
              ) : null}
            </>
          ) : !connected ? (
            <>
              {canShare && !flow.signInHost ? (
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel={t("sessionMcpCapabilityCard.whoCanUseThisConnection")}
                >
                  <Text style={text.label}>
                    {t("sessionMcpCapabilityCard.whoCanUseThisConnection")}
                  </Text>
                  <Choice
                    label={t("sessionMcpCapabilityCard.everyoneInThisWorkspace")}
                    multi={false}
                    selected={ownership === "workspace"}
                    onPress={() => flow.setOwnership("workspace")}
                  />
                  <Choice
                    label={t("sessionMcpCapabilityCard.onlyMe")}
                    multi={false}
                    selected={ownership === "personal"}
                    onPress={() => flow.setOwnership("personal")}
                  />
                </View>
              ) : null}
              <Line tone="small" role={flow.signInHost ? "status" : undefined}>
                {flow.signInHost
                  ? t("connectSetup.signInAtHost", { host: flow.signInHost })
                  : reconnecting
                    ? t("sessionMcpCapabilityCard.reconnectsTheSameAccount")
                    : personalOnly && ownership === "personal"
                      ? t("sessionMcpCapabilityCard.connectsYourOwnAccountOnly")
                      : ownership === "workspace"
                        ? t("sessionMcpCapabilityCard.thisConnectionWillBeAvailable")
                        : t("sessionMcpCapabilityCard.thisConnectionBelongsToYou")}
              </Line>
              <Button
                icon="external-link"
                variant="primary"
                size="form"
                label={
                  flow.retrySignIn
                    ? t("sessionMcpCapabilityCard.trySigningInAgain")
                    : t("sessionMcpCapabilityCard.continueToName", { name: item.name })
                }
                onPress={flow.signIn}
              />
            </>
          ) : (
            <>
              <Line tone="small">{t("sessionMcpCapabilityCard.yourAccountIsConnectedEnable")}</Line>
              <Button
                icon="check"
                variant="primary"
                size="form"
                label={t("sessionMcpCapabilityCard.useInThisConversation")}
                disabled={flow.view.busy}
                onPress={flow.addHere}
              />
            </>
          )}
          {!busy ? (
            <Button
              variant="ghost"
              label={t("native.timeline.inChatConnect.close")}
              onPress={flow.close}
              style={{ alignSelf: "flex-start" }}
            />
          ) : null}
        </View>
      )}
    </CapabilityFrame>
  );
}

/* ------------------------------------------------- prepared key setup -- */

/**
 * An agent's prepared custom MCP setup: the server and its headers are
 * proposed, the person enters the requested key in the secure field.
 */
export function NativePreparedMcpSetupCard({
  client,
  workspaceId,
  sessionId,
  item,
  canConfigure,
  options,
  logo,
}: {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
  item: AuthNeededItem;
  canConfigure: boolean;
  options: NativeInChatConnectOptions;
  /** The server's logo (default: its bundled mark, if any). */
  logo?: string | null | undefined;
}) {
  const t = useOpenGeniText();
  const setup = usePreparedMcpSetupAttempt({
    client,
    workspaceId,
    item,
    canConfigure,
    returnUrl: options.returnUrl,
  });
  const { proposal, controller, failed } = setup;
  const generation = useControllerGeneration(controller);
  return (
    <CapabilityFrame
      name={proposal.name}
      logo={logo !== undefined ? logo : bundledConnectionLogos.forDomain(item.providerDomain)}
      subtitle={proposal.endpointUrl}
      typeLabel={t("sessionMcpCapabilityCard.mcpServer")}
      description={proposal.rationale}
      clampDescription
      complete={false}
      note={t("preparedMcpSetup.note")}
    >
      {!canConfigure ? (
        <Line icon="circle-alert">{t("preparedMcpSetup.needsManager")}</Line>
      ) : failed ? (
        <View style={{ gap: 8 }}>
          <Line tone="error" role="alert" icon="circle-alert">
            {t("preparedMcpSetup.loadFailed")}
          </Line>
          <Button
            icon="rotate-ccw"
            label={t("preparedMcpSetup.reloadSetup")}
            onPress={setup.reload}
            style={{ alignSelf: "flex-start" }}
          />
        </View>
      ) : controller ? (
        <PreparedSetup
          key={generation}
          controller={controller}
          client={client}
          workspaceId={workspaceId}
          sessionId={sessionId}
          onRestart={setup.restart}
          options={options}
        />
      ) : (
        <Line role="status">{t("preparedMcpSetup.preparing")}</Line>
      )}
    </CapabilityFrame>
  );
}

function PreparedSetup({
  controller,
  client,
  workspaceId,
  sessionId,
  onRestart,
  options,
}: {
  controller: ConnectController;
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
  onRestart: (previousId: string) => void;
  options: NativeInChatConnectOptions;
}) {
  const t = useOpenGeniText();
  const access = usePreparedMcpSetupAccess({ t, controller, client, workspaceId, sessionId });
  const attempt = access.view.attempt;
  return (
    <View style={{ gap: 12 }}>
      {access.connectedCapabilityId ? null : (
        <NativeConnectSetup
          controller={controller}
          onAuthorize={() => {
            throw new Error("Prepared key setup does not use OAuth");
          }}
          options={options}
        />
      )}
      {access.restartable && attempt ? (
        <Button
          icon="rotate-ccw"
          label={t("preparedMcpSetup.startNewSetup")}
          onPress={() => onRestart(attempt.id)}
          style={{ alignSelf: "flex-start" }}
        />
      ) : null}
      {access.connectedCapabilityId ? (
        access.access === "ready" ? (
          <Line tone="body" role="status" icon="check">
            {t("preparedMcpSetup.connected")}
          </Line>
        ) : access.access === "failed" ? (
          <View style={{ gap: 8 }}>
            <Line role="status" icon="circle-alert">
              {t("preparedMcpSetup.chatAccessFailed")}
            </Line>
            <Button
              icon="rotate-ccw"
              label={t("preparedMcpSetup.checkChatAccess")}
              onPress={access.recheckAccess}
              style={{ alignSelf: "flex-start" }}
            />
          </View>
        ) : (
          <Line role="status">{t("preparedMcpSetup.checkingChatAccess")}</Line>
        )
      ) : null}
    </View>
  );
}

/* ---------------------------------------------------------- static row -- */

/**
 * A connection the chat cannot finish here: a lapsed account to reconnect, a
 * request this person cannot set up, or tools unavailable in this chat. Says
 * "reconnect" only for an account that was connected before.
 */
export function NativeAuthNeededRow({
  item,
  logo,
  setupUnavailable = false,
  openUrl,
  onShareConversation,
  moreAccess,
}: {
  item: AuthNeededItem;
  /** The service's logo (default: its bundled mark, if any). */
  logo?: string | null | undefined;
  setupUnavailable?: boolean | undefined;
  openUrl?: ((url: string) => void) | undefined;
  /** For a computer request: share this chat's link to open on that computer. */
  onShareConversation?: (() => void) | undefined;
  /** Ask the account's provider for the access from this card, and how that goes. */
  moreAccess?:
    | { busy: boolean; done: boolean; error: string | null; onAllow: () => void }
    | undefined;
}) {
  const t = useOpenGeniText();
  const text = useText();
  const { theme, c } = text;
  const presentation = authNeededPresentation(t, item, { setupUnavailable });
  if (item.capability?.id === "api:connected-machine") {
    return (
      <DecisionCard settled={!onShareConversation} style={{ padding: 16, gap: 12 }}>
        <View style={{ gap: 4 }}>
          <Text
            style={{
              ...fontStyle(theme, 600),
              fontSize: theme.size.md,
              lineHeight: 21,
              color: c.fg,
            }}
          >
            {t("thisComputer.card.name")}
          </Text>
          <Line>
            {onShareConversation
              ? t("thisComputer.card.connectOnThatComputer")
              : t("thisComputer.card.hostSetupUnavailable")}
          </Line>
        </View>
        {onShareConversation ? (
          <DecisionActions
            primary={
              <DecisionButton
                icon="share-2"
                label={t("thisComputer.card.shareConversation")}
                onPress={onShareConversation}
              />
            }
          />
        ) : null}
      </DecisionCard>
    );
  }
  const link = moreAccess ? null : presentation.authorizationUrl;
  return (
    <View style={{ gap: 8 }}>
      <DecisionCard
        settled={!link && (!moreAccess || moreAccess.done)}
        style={{ padding: 16, gap: 12 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <ConnectionMark
            name={presentation.provider}
            logo={
              logo !== undefined
                ? logo
                : bundledConnectionLogos.forServer(item.capability?.id, item.providerDomain)
            }
          />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text
              accessibilityRole="header"
              style={{
                ...fontStyle(theme, 600),
                fontSize: theme.size.md,
                lineHeight: 21,
                color: c.fg,
              }}
            >
              {presentation.title}
            </Text>
            {presentation.providerLine ? (
              <Line tone="small">{presentation.providerLine}</Line>
            ) : null}
          </View>
        </View>
        <Line tone="body" lines={presentation.reasonFromAgent ? 2 : undefined}>
          {presentation.reasonLine}
        </Line>
        {presentation.variablesLine ? <Line tone="small">{presentation.variablesLine}</Line> : null}
        {moreAccess?.error ? (
          <Line role="alert" icon="circle-alert">
            {moreAccess.error}
          </Line>
        ) : null}
        {moreAccess?.done ? (
          <Line tone="done" role="status" icon="check">
            {presentation.doneLabel}
          </Line>
        ) : moreAccess ? (
          <DecisionActions
            style={{ marginTop: 4 }}
            primary={
              <DecisionButton
                kind="primary"
                label={moreAccess.busy ? presentation.pendingLabel : presentation.actionLabel}
                busy={moreAccess.busy}
                onPress={moreAccess.onAllow}
              />
            }
          />
        ) : null}
        {link ? (
          <DecisionActions
            style={{ marginTop: 4 }}
            primary={
              <DecisionButton
                kind="primary"
                icon={presentation.missing ? undefined : "rotate-ccw"}
                label={presentation.actionLabel}
                onPress={() => (openUrl ? openUrl(link) : void Linking.openURL(link))}
              />
            }
          />
        ) : null}
      </DecisionCard>
      {presentation.footnote && !moreAccess?.done ? (
        <View style={{ paddingHorizontal: 4 }}>
          <Line tone="small">{presentation.footnote}</Line>
        </View>
      ) : null}
    </View>
  );
}
