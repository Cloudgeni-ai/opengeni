import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";
import { CheckIcon, ChevronDownIcon, LanguagesIcon } from "lucide-react";
import { type ReactElement, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/tooltip";
import { cn } from "../../lib/cn";
import { MENU_CHECK_CLASS } from "../../lib/menu-styles";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../dropdown-menu";
import {
  realtimeFailureText,
  realtimeMicrophoneFailureCode,
  realtimeMicrophoneFailureText,
} from "../microphone-failure-text";
import {
  type RealtimeModelOption,
  realtimeAppLanguage,
  useRealtimeLanguagePreference,
} from "../session-realtime";

export type RealtimeVoiceMenuMode =
  | "split"
  | "split-desktop"
  | "context"
  | "settings-only"
  | "none";

export function RealtimeVoiceLanguageMenu({
  model,
  codes,
}: {
  model: RealtimeModelOption;
  codes: readonly string[];
}) {
  const t = useOpenGeniText();
  const [expanded, setExpanded] = useState(false);
  const { language, setLanguage } = useRealtimeLanguagePreference();
  const automatic = model.workspaceVoiceSettings?.language ?? realtimeAppLanguage(t.locale);
  const automaticLabel = automatic
    ? t("realtime.realtimeControl.voiceLanguageAutomaticValue", {
        language: languageDisplayName(baseLanguage(automatic), t.locale),
      })
    : t("realtime.realtimeControl.voiceLanguageAutomatic");
  const options = [{ code: null, name: automaticLabel }, ...sortedLanguages(codes, t.locale)];

  return (
    <>
      <DropdownMenuItem
        aria-expanded={expanded}
        onSelect={(event) => {
          event.preventDefault();
          setExpanded((value) => !value);
        }}
      >
        <LanguagesIcon aria-hidden />
        {t("realtime.realtimeControl.voiceLanguage")}
        <ChevronDownIcon aria-hidden className={cn("ml-auto", expanded && "rotate-180")} />
      </DropdownMenuItem>
      {expanded ? (
        <div
          role="group"
          aria-label={t("realtime.realtimeControl.voiceLanguage")}
          className="min-h-0 max-h-48 overflow-y-auto overscroll-contain"
        >
          <p className="px-2.5 py-1 text-og-xs text-og-fg-muted">
            {t("realtime.realtimeControl.usedWhenYouStartA")}
          </p>
          {options.map(({ code, name }) => (
            <DropdownMenuItem
              key={code ?? "automatic"}
              role="menuitemradio"
              aria-checked={language === code}
              onSelect={() => setLanguage(code)}
            >
              <CheckIcon
                aria-hidden
                className={cn(MENU_CHECK_CLASS, language !== code && "invisible")}
              />
              {name}
            </DropdownMenuItem>
          ))}
        </div>
      ) : null}
    </>
  );
}

/**
 * Without a caret, the voice button says where its settings are: a tooltip
 * with the action, the voice model and "Right-click for voice settings" (a
 * long press on touch opens the same menu).
 */
export function VoiceSettingsTip(props: {
  enabled: boolean;
  label: string;
  hint: string;
  model: string;
  children: ReactElement;
}) {
  if (!props.enabled) return props.children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{props.children}</TooltipTrigger>
      <TooltipContent side="top" className="text-left">
        <span className="block font-medium">{props.label}</span>
        <span className="block opacity-75">
          {props.model} · {props.hint}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

export function baseLanguage(tag: string): string {
  return tag.split(/[-_]/)[0] ?? tag;
}

export function languageDisplayName(code: string, locale: string | undefined): string {
  try {
    return (
      new Intl.DisplayNames(locale ? [locale] : undefined, { type: "language" }).of(code) ?? code
    );
  } catch {
    return code;
  }
}

export function sortedLanguages(
  codes: readonly string[],
  locale: string | undefined,
): { code: string; name: string; nativeName: string }[] {
  return codes
    .map((code) => ({
      code,
      name: languageDisplayName(code, locale),
      nativeName: languageDisplayName(code, code),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, locale));
}

export function RealtimeDiagnosticsMenu({
  snapshot,
}: {
  snapshot: SessionRealtimeControllerSnapshot;
}) {
  const t = useOpenGeniText();
  const bridge = snapshot.bridge;
  const rows = [
    ["controller", snapshot.status],
    ["microphone", snapshot.microphone],
    [t("realtime.realtimeControl.microphoneMuted"), String(snapshot.inputMuted)],
    ["audio", snapshot.audibleOutput],
    [t("realtime.realtimeControl.audioMuted"), String(snapshot.outputMuted)],
    ["generation", String(snapshot.connectionGeneration)],
    [t("realtime.realtimeControl.reconnectAttempt"), String(snapshot.reconnectAttempt)],
    ["mode", snapshot.mode?.state ?? "none"],
    [
      t("realtime.realtimeControl.modeVersion"),
      snapshot.mode ? String(snapshot.mode.version) : "—",
    ],
    [
      t("realtime.realtimeControl.connectionEpoch"),
      snapshot.mode ? String(snapshot.mode.connectionEpoch) : "—",
    ],
    [
      t("realtime.realtimeControl.providerStarted"),
      bridge ? String(bridge.providerStarted) : "false",
    ],
    [t("realtime.realtimeControl.providerSpeaking"), bridge ? String(bridge.speaking) : "false"],
    ["delegation", bridge?.activeDelegationId ? "active" : "none"],
    [
      t("realtime.realtimeControl.pendingDurableEvents"),
      bridge ? String(bridge.pendingInbound) : "0",
    ],
    [t("realtime.realtimeControl.pendingBytes"), bridge ? String(bridge.pendingInboundBytes) : "0"],
    [t("realtime.realtimeControl.clientAck"), bridge?.clientAckThroughSequence?.toString() ?? "—"],
    [
      t("realtime.realtimeControl.ignoredProviderEvents"),
      bridge ? String(bridge.ignoredEventCount) : "0",
    ],
    [t("realtime.realtimeControl.lastIgnoredEvent"), bridge?.lastIgnoredEventType ?? "none"],
    [t("realtime.realtimeControl.bridgeError"), bridge?.lastError ?? "none"],
    ["diagnostic", snapshot.diagnostic?.kind ?? "none"],
  ] as const;

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="text-og-fg-muted">
          {t("realtime.realtimeControl.realtimeDiagnostics")}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-80 w-72 overflow-y-auto">
          {rows.map(([label, value]) => (
            <DropdownMenuItem
              key={label}
              disabled
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 rounded-og-md font-og-mono text-[11px] opacity-100"
            >
              <span className="truncate text-og-fg-subtle">{label}</span>
              <span className="truncate text-right text-og-fg">{value}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  );
}

/** Use only structured failure data here: host and service strings can name providers. */
export function voiceSettingsErrorText(
  t: OpenGeniText,
  snapshot: SessionRealtimeControllerSnapshot,
  showPurchasePrompts: boolean,
): string | null {
  const microphone = realtimeMicrophoneFailureCode(snapshot.microphone);
  if (microphone) return realtimeMicrophoneFailureText(t, microphone, "browser");
  switch (snapshot.failureCode) {
    case "incompatible":
    case "entitlement_denied":
    case "subscription_disabled":
    case "reconnect_required":
    case "credential_unavailable":
    case "voice_unavailable":
      return t("realtime.startFailure.voiceUnavailable");
    case null:
    case undefined:
      return snapshot.status === "error" ? t("realtime.startFailure.generic") : null;
    default:
      return realtimeFailureText(t, snapshot.failureCode, showPurchasePrompts ? "browser" : "app");
  }
}
