import type { SessionRealtimeModel } from "@opengeni/sdk/realtime";
import { CheckIcon, LanguagesIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  BillingClassMark,
  PickerAnimatedPage,
  PickerBackHeader,
  PickerNavRow,
} from "../../components/model-policy-picker";
import { regionRestrictedText } from "../../inference-region";
import { cn } from "../../lib/cn";
import { MENU_CHECK_CLASS } from "../../lib/menu-styles";
import { useOpenGeniText } from "../../messages/runtime";
import {
  type RealtimeModelOption,
  realtimeAppLanguage,
  useRealtimeLanguagePreference,
} from "../session-realtime";
import {
  REALTIME_MODEL_PROVIDERS,
  REALTIME_PROVIDER_META,
  type RealtimeModelProvider,
  realtimeProviderLabel,
} from "./providers";
import { baseLanguage, languageDisplayName, sortedLanguages } from "./voice-menus";

/** Drill-in body for the mobile composer “+” menu — same catalog as the desktop chevron. */
export function RealtimeVoiceModelPanel(props: {
  models: readonly RealtimeModelOption[];
  selectedModel: RealtimeModelOption;
  disabled?: boolean | undefined;
  leading?: ReactNode | undefined;
  onSelect: (modelId: SessionRealtimeModel) => void;
}) {
  const t = useOpenGeniText();
  const [provider, setProvider] = useState<RealtimeModelProvider | null>(null);
  const [direction, setDirection] = useState<1 | -1>(1);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="realtime-voice-model-panel">
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-og-border px-2 pb-2">
        {props.leading}
        <div className="min-w-0 flex-1 text-og-menu font-medium text-og-fg">
          {t("realtime.realtimeControl.voiceModel")}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        <p className="mb-3 text-og-control text-og-fg-muted">
          {t("realtime.realtimeControl.usedWhenYouStartA")}
        </p>
        <RealtimeModelPickerMenu
          models={props.models}
          selectedModel={props.selectedModel}
          provider={provider}
          direction={direction}
          disabled={props.disabled === true}
          onProviderChange={(next, nextDirection) => {
            setDirection(nextDirection);
            setProvider(next);
          }}
          onSelect={props.onSelect}
        />
      </div>
    </div>
  );
}

export function RealtimeModelPickerMenu(props: {
  models: readonly RealtimeModelOption[];
  selectedModel: RealtimeModelOption;
  provider: RealtimeModelProvider | null;
  /**
   * Opens on this provider's voices as the menu's root: no back arrow, and
   * the other providers one row away under "Other voices".
   */
  rootProvider?: RealtimeModelProvider | undefined;
  direction: 1 | -1;
  disabled: boolean;
  onProviderChange: (provider: RealtimeModelProvider | null, direction: 1 | -1) => void;
  onSelect: (modelId: SessionRealtimeModel) => void;
}) {
  const t = useOpenGeniText();
  const { language: languagePreference, setLanguage } = useRealtimeLanguagePreference();
  // The language page is local to the menu; leaving a provider closes it.
  const [languagePage, setLanguagePage] = useState<{
    provider: RealtimeModelProvider;
    open: boolean;
  } | null>(null);
  const changeProvider = (provider: RealtimeModelProvider | null, direction: 1 | -1) => {
    setLanguagePage(null);
    props.onProviderChange(provider, direction);
  };
  const providers = REALTIME_MODEL_PROVIDERS.filter((provider) =>
    props.models.some((model) => model.provider === provider),
  );
  const atRoot = props.rootProvider !== undefined && props.provider === props.rootProvider;
  const providerLanguages = props.provider
    ? props.models.find((model) => model.provider === props.provider && model.languages?.length)
        ?.languages
    : undefined;
  const languagePageOpen =
    providerLanguages !== undefined &&
    languagePage?.provider === props.provider &&
    languagePage.open;
  const direction =
    languagePage?.provider === props.provider ? (languagePage.open ? 1 : -1) : props.direction;
  const pageKey = languagePageOpen
    ? `voice-languages:${props.provider}`
    : props.provider
      ? `voice-models:${props.provider}`
      : "voice-providers";
  const appLanguage = realtimeAppLanguage(t.locale);
  const appLanguageName = appLanguage
    ? languageDisplayName(baseLanguage(appLanguage), t.locale)
    : null;
  // Without a pick of their own, the person talks in the workspace's language
  // for this provider's voice, else their app language.
  const workspaceLanguage = props.provider
    ? props.models.find(
        (model) => model.provider === props.provider && model.workspaceVoiceSettings?.language,
      )?.workspaceVoiceSettings?.language
    : undefined;
  const workspaceLanguageName = workspaceLanguage
    ? languageDisplayName(baseLanguage(workspaceLanguage), t.locale)
    : null;
  const automaticLanguageName = workspaceLanguageName ?? appLanguageName;
  const body =
    languagePageOpen && props.provider ? (
      <div data-testid="realtime-language-picker">
        <PickerBackHeader
          label={t("realtime.realtimeControl.voiceLanguage")}
          icon={<LanguagesIcon className="size-4 text-og-fg-muted" aria-hidden />}
          onBack={() => setLanguagePage({ provider: props.provider!, open: false })}
        />
        <p className="px-2.5 pb-1.5 text-og-sm text-og-fg-muted">
          {t("realtime.realtimeControl.voiceLanguageDescription")}
        </p>
        <div className="flex flex-col gap-0.5">
          <PickerNavRow
            label={t("realtime.realtimeControl.voiceLanguageAutomatic")}
            hint={
              workspaceLanguageName
                ? t("realtime.realtimeControl.voiceLanguageWorkspaceLanguage", {
                    language: workspaceLanguageName,
                  })
                : appLanguageName
                  ? t("realtime.realtimeControl.voiceLanguageAppLanguage", {
                      language: appLanguageName,
                    })
                  : undefined
            }
            disabled={props.disabled}
            active={languagePreference === null}
            showChevron={false}
            trailing={
              languagePreference === null ? (
                <CheckIcon className={MENU_CHECK_CLASS} aria-hidden />
              ) : undefined
            }
            testId="realtime-language-choice-automatic"
            onClick={() => setLanguage(null)}
          />
          {sortedLanguages(providerLanguages ?? [], t.locale).map(({ code, name, nativeName }) => {
            const selected = languagePreference === code;
            return (
              <PickerNavRow
                key={code}
                label={name}
                hint={nativeName !== name ? nativeName : undefined}
                disabled={props.disabled}
                active={selected}
                showChevron={false}
                trailing={
                  selected ? <CheckIcon className={MENU_CHECK_CLASS} aria-hidden /> : undefined
                }
                testId={`realtime-language-choice-${code}`}
                onClick={() => setLanguage(code)}
              />
            );
          })}
        </div>
      </div>
    ) : props.provider ? (
      <div data-testid="realtime-model-picker-models">
        {atRoot ? (
          <div className="flex min-h-8 items-center gap-2 px-2.5 pb-1 text-og-sm text-og-fg-muted">
            <BillingClassMark
              billingClass={REALTIME_PROVIDER_META(t)[props.provider].billingClass}
              aria-label=""
            />
            <span className="min-w-0 truncate">{realtimeProviderLabel(t, props.provider)}</span>
          </div>
        ) : (
          <PickerBackHeader
            label={realtimeProviderLabel(t, props.provider)}
            icon={
              <BillingClassMark
                billingClass={REALTIME_PROVIDER_META(t)[props.provider].billingClass}
                aria-label=""
              />
            }
            onBack={() => changeProvider(null, -1)}
          />
        )}
        <div className="flex flex-col gap-0.5">
          {props.models
            .filter((model) => model.provider === props.provider)
            .map((model) => {
              const selected = model.id === props.selectedModel.id;
              return (
                <PickerNavRow
                  key={model.id}
                  label={model.label}
                  hint={
                    regionRestrictedText(t, model.unavailableCode) ??
                    model.unavailableReason ??
                    (model.recommended
                      ? t("realtime.realtimeControl.recommendedDescription", {
                          description: model.description,
                        })
                      : model.description)
                  }
                  disabled={props.disabled || !model.available}
                  title={
                    regionRestrictedText(t, model.unavailableCode) ??
                    model.unavailableReason ??
                    model.description
                  }
                  active={selected}
                  showChevron={false}
                  trailing={
                    selected ? <CheckIcon className={MENU_CHECK_CLASS} aria-hidden /> : undefined
                  }
                  testId={`realtime-model-choice-${model.id}`}
                  onClick={() => props.onSelect(model.id)}
                />
              );
            })}
        </div>
        {providerLanguages ? (
          <div className="mt-1.5 border-t border-og-border pt-1.5">
            <PickerNavRow
              label={t("realtime.realtimeControl.voiceLanguage")}
              hint={
                languagePreference !== null
                  ? languageDisplayName(languagePreference, t.locale)
                  : automaticLanguageName
                    ? t("realtime.realtimeControl.voiceLanguageAutomaticValue", {
                        language: automaticLanguageName,
                      })
                    : t("realtime.realtimeControl.voiceLanguageAutomatic")
              }
              icon={<LanguagesIcon className="size-4 shrink-0 text-og-fg-muted" aria-hidden />}
              disabled={props.disabled}
              testId="realtime-language-row"
              onClick={() => setLanguagePage({ provider: props.provider!, open: true })}
            />
          </div>
        ) : null}
        {atRoot && providers.length > 1 ? (
          <div className={cn(!providerLanguages && "mt-1.5 border-t border-og-border pt-1.5")}>
            <PickerNavRow
              label={t("realtime.realtimeControl.otherVoices")}
              disabled={props.disabled}
              testId="realtime-other-voices-row"
              onClick={() => changeProvider(null, 1)}
            />
          </div>
        ) : null}
      </div>
    ) : (
      <div className="flex flex-col gap-0.5" data-testid="realtime-model-picker-providers">
        {props.rootProvider !== undefined ? (
          <PickerBackHeader
            label={t("realtime.realtimeControl.otherVoices")}
            onBack={() => changeProvider(props.rootProvider ?? null, -1)}
          />
        ) : null}
        {providers.map((provider) => {
          const meta = REALTIME_PROVIDER_META(t)[provider];
          return (
            <PickerNavRow
              key={provider}
              label={realtimeProviderLabel(t, provider)}
              hint={meta.hint}
              icon={<BillingClassMark billingClass={meta.billingClass} aria-label="" />}
              active={props.selectedModel.provider === provider}
              testId={`realtime-model-provider-${meta.key}`}
              onClick={() => changeProvider(provider, 1)}
            />
          );
        })}
      </div>
    );

  return (
    <div className="relative overflow-hidden" data-testid="realtime-model-picker-menu">
      <PickerAnimatedPage pageKey={pageKey} direction={direction}>
        {body}
      </PickerAnimatedPage>
    </div>
  );
}
