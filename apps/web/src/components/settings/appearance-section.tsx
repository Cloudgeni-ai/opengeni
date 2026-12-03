// Settings > Preferences > Appearance: how the app looks for this person, on
// every device they sign in on. Light, dark or the system's mode up front;
// then the theme for the mode on screen (a preset, its accent, background,
// foreground and the font); the code font and text size under Advanced.
// Every change applies at once across the app, which is the preview.
import {
  APPEARANCE_PRESETS,
  DEFAULT_APPEARANCE_THEME,
  decodeAppearanceTheme,
  encodeAppearanceTheme,
  type AppearanceCodeFont,
  type AppearancePreset,
  type AppearanceSettings,
  type AppearanceTextSize,
  type AppearanceTheme,
  type AppearanceUiFont,
} from "@opengeni/contracts/appearance-settings";
import { parseAppearance, useAppearance } from "@opengeni/react/app/lib/appearance";
import {
  APPEARANCE_ACCENT_PRESETS,
  isCustomTheme,
  isDefaultAppearance,
  themeColors,
  type ThemeMode,
} from "@opengeni/react/appearance-theme";
import { Button } from "@opengeni/react/ui/button";
import {
  ColorDot,
  ColorField,
  ColorPicker,
  ColorPickerContent,
} from "@opengeni/react/ui/color-picker";
import { copyText } from "@opengeni/react/ui/copy-field";
import { Section } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SelectMenu, type SelectOption } from "@opengeni/react/ui/select-menu";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { SwatchGroup } from "@opengeni/react/ui/swatch-group";
import { Textarea } from "@opengeni/react/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@opengeni/react/ui/tooltip";
import { cn } from "@opengeni/react/app/lib/utils";
import { CheckIcon, ChevronRightIcon, CopyIcon, DownloadIcon } from "lucide-react";
import { Popover } from "radix-ui";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { localFontsSupported, queryLocalFontFamilies } from "@/lib/local-fonts";

const PRESET_LABELS: Record<AppearancePreset, string> = {
  default: "Opengeni",
  slate: "Slate",
  sand: "Sand",
  sage: "Sage",
  contrast: "High contrast",
};

const UI_FONTS: SelectOption<AppearanceUiFont>[] = [
  { value: "default", label: "Inter", meta: "Default" },
  { value: "system", label: "System" },
  { value: "geist", label: "Geist" },
  { value: "atkinson", label: "Atkinson Hyperlegible" },
];

const CODE_FONTS: SelectOption<AppearanceCodeFont>[] = [
  { value: "default", label: "JetBrains Mono", meta: "Default" },
  { value: "system", label: "System" },
  { value: "geist-mono", label: "Geist Mono" },
  { value: "fira-code", label: "Fira Code" },
];

const TEXT_SIZES = [
  { value: "small", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
] as const satisfies readonly { value: AppearanceTextSize; label: string }[];

const EDIT_MODES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: ThemeMode; label: string }[];

/** A small picture of the app in one theme: the rail, a few lines and a message. */
function ModePreview({ theme, mode }: { theme: AppearanceTheme; mode: ThemeMode }) {
  const colors = themeColors(theme, mode);
  return (
    <span className="flex size-full" style={{ backgroundColor: colors.canvas }}>
      <span
        className="h-full w-4 shrink-0 border-r"
        style={{ backgroundColor: colors.bg, borderColor: colors.border }}
      />
      <span className="flex flex-1 flex-col justify-center gap-1 px-2">
        <span
          className="h-1 w-9 self-end rounded-full"
          style={{ backgroundColor: colors.accent }}
        />
        <span className="h-1 w-8 rounded-full" style={{ backgroundColor: colors.fg }} />
        <span className="h-1 w-6 rounded-full" style={{ backgroundColor: colors.muted }} />
        <span
          className="mt-1 h-2 w-full rounded-full border"
          style={{ backgroundColor: colors.surface, borderColor: colors.border }}
        />
      </span>
    </span>
  );
}

function SystemPreview({ settings }: { settings: AppearanceSettings }) {
  return (
    <span className="relative block size-full">
      <span className="absolute inset-0">
        <ModePreview theme={settings.light} mode="light" />
      </span>
      <span className="absolute inset-0 [clip-path:inset(0_0_0_50%)]">
        <ModePreview theme={settings.dark} mode="dark" />
      </span>
    </span>
  );
}

/** "Aa" in the theme's accent on its canvas. */
function ThemeMark({ theme, mode }: { theme: AppearanceTheme; mode: ThemeMode }) {
  const colors = themeColors(theme, mode);
  return (
    <span
      aria-hidden="true"
      className="flex size-5 items-center justify-center rounded-full border text-[9px] leading-none font-semibold"
      style={{
        backgroundColor: colors.canvas,
        borderColor: colors.border,
        color: colors.accentText,
      }}
    >
      Aa
    </span>
  );
}

function IconAction({
  label,
  children,
  ...props
}: { label: string; children: ReactNode } & ComponentPropsWithoutRef<"button">) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function ImportTheme({ onImport }: { onImport: (theme: AppearanceTheme) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const submit = () => {
    const theme = decodeAppearanceTheme(text);
    if (!theme) {
      setInvalid(true);
      return;
    }
    onImport(theme);
    setOpen(false);
  };
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setText("");
        setInvalid(false);
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Popover.Trigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Import theme">
              <DownloadIcon />
            </Button>
          </Popover.Trigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6}>
          Import theme
        </TooltipContent>
      </Tooltip>
      <ColorPickerContent aria-label="Import theme" className="w-72">
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Textarea
            aria-label="Theme to import"
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            placeholder="Paste a theme"
            rows={3}
            className="font-mono text-xs"
            value={text}
            onChange={(event) => {
              setText(event.currentTarget.value);
              setInvalid(false);
            }}
          />
          {invalid ? (
            <p id={errorId} className="text-xs text-danger">
              That isn't a theme.
            </p>
          ) : null}
          <Button type="submit" size="sm" className="self-end" disabled={!text.trim()}>
            Import
          </Button>
        </form>
      </ColorPickerContent>
    </Popover.Root>
  );
}

function CopyTheme({ theme }: { theme: AppearanceTheme }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const label = state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy theme";
  return (
    <>
      <IconAction
        label={label}
        onClick={async () =>
          setState((await copyText(encodeAppearanceTheme(theme))) ? "copied" : "failed")
        }
      >
        {state === "copied" ? <CheckIcon /> : <CopyIcon />}
      </IconAction>
      <span className="sr-only" aria-live="polite">
        {state === "idle" ? "" : label}
      </span>
    </>
  );
}

function AccentControl({
  theme,
  mode,
  onChange,
}: {
  theme: AppearanceTheme;
  mode: ThemeMode;
  onChange: (accent: AppearanceTheme["accent"]) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const shown = themeColors(theme, mode).accent;
  const preset = APPEARANCE_ACCENT_PRESETS.find((candidate) => candidate.color === theme.accent);
  const value = theme.accent === "default" ? "default" : preset ? preset.color : "custom";
  const defaultAccent = themeColors({ ...theme, accent: "default" }, mode).accent;
  const options: SelectOption[] = [
    { value: "default", label: "Default", leading: <ColorDot color={defaultAccent} /> },
    ...APPEARANCE_ACCENT_PRESETS.map((candidate) => ({
      value: candidate.color,
      label: candidate.label,
      leading: <ColorDot color={candidate.color} />,
    })),
    {
      value: "custom",
      label: "Custom",
      leading: <ColorDot color={value === "custom" ? theme.accent : "transparent"} />,
    },
  ];
  return (
    <Popover.Root open={pickerOpen} onOpenChange={setPickerOpen}>
      <Popover.Anchor asChild>
        <span ref={anchor} className="inline-flex">
          <SelectMenu
            size="sm"
            align="end"
            aria-label="Accent"
            className="w-auto min-w-28 rounded-full"
            options={options}
            value={value}
            onValueChange={(next) => {
              if (next === "custom") {
                if (value !== "custom") onChange(shown as `#${string}`);
                // Open once the menu has closed and handed focus back to its button.
                window.setTimeout(() => setPickerOpen(true));
              } else onChange(next as AppearanceTheme["accent"]);
            }}
          />
        </span>
      </Popover.Anchor>
      <ColorPickerContent
        aria-label="Accent"
        // Focus returning to the Accent menu button doesn't close the picker.
        onFocusOutside={(event) => {
          if (anchor.current?.contains(event.target as Node)) event.preventDefault();
        }}
        // The picker is anchored, not triggered, so it hands focus back itself.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          anchor.current?.querySelector<HTMLElement>("button")?.focus();
        }}
      >
        <ColorPicker
          label="Accent"
          value={theme.accent === "default" ? shown : theme.accent}
          onChange={(hex) => onChange(hex)}
        />
      </ColorPickerContent>
    </Popover.Root>
  );
}

function FontControl({
  value,
  onChange,
}: {
  value: AppearanceUiFont;
  onChange: (font: AppearanceUiFont) => void;
}) {
  const [installed, setInstalled] = useState<string[]>([]);
  const local = value.startsWith("local:") ? value.slice("local:".length) : null;
  const families = local && !installed.includes(local) ? [local, ...installed] : installed;
  const options: SelectOption<AppearanceUiFont>[] = [
    ...UI_FONTS,
    ...families.map((family) => ({
      value: `local:${family}` as AppearanceUiFont,
      label: family,
      group: "On this device",
    })),
  ];
  return (
    <span
      className="inline-flex"
      // The browser asks for the installed fonts only from a click.
      onClickCapture={() => {
        if (localFontsSupported() && installed.length === 0) {
          void queryLocalFontFamilies().then(setInstalled);
        }
      }}
    >
      <SelectMenu
        size="sm"
        align="end"
        aria-label="Font"
        // One kind of menu throughout: the installed fonts arrive while it is open.
        variant={localFontsSupported() ? "combobox" : "menu"}
        showMetaInTrigger={false}
        searchPlaceholder="Search fonts"
        className="w-auto min-w-28 rounded-full"
        menuClassName="max-h-80 w-64"
        options={options}
        value={value}
        onValueChange={onChange}
      />
    </span>
  );
}

export function AppearanceSection({ synced = false }: { synced?: boolean | undefined }) {
  const { settings, resolvedTheme, updateSettings, setAppearance, replaceSettings } =
    useAppearance();
  const [advanced, setAdvanced] = useState(false);
  // In System mode either theme can be edited, starting with the one on screen.
  const [editing, setEditing] = useState<ThemeMode | null>(null);
  const advancedId = useId();
  const system = settings.mode === "system";
  const mode = system ? (editing ?? resolvedTheme) : resolvedTheme;
  const theme = settings[mode];
  const colors = themeColors(theme, mode);
  const updateTheme = (change: Partial<AppearanceTheme>) =>
    updateSettings({ [mode]: { ...theme, ...change } });
  const custom = isCustomTheme(theme);
  const presetOptions: SelectOption[] = [
    ...(custom
      ? [
          {
            value: "custom",
            label: "Custom",
            meta: PRESET_LABELS[theme.preset],
            leading: <ThemeMark theme={theme} mode={mode} />,
          },
        ]
      : []),
    ...APPEARANCE_PRESETS.map((preset) => ({
      value: preset,
      label: PRESET_LABELS[preset],
      leading: <ThemeMark theme={{ ...DEFAULT_APPEARANCE_THEME, preset }} mode={mode} />,
    })),
  ];
  const adjusted = (chosen: AppearanceTheme["background"], shown: string) =>
    chosen !== "default" && chosen !== shown ? `Shown as ${shown} so text stays readable.` : null;

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex min-w-0 flex-col gap-3">
        <Section
          title="Appearance"
          description={
            synced ? "Only you see these, on every device you sign in on." : "Only you see these."
          }
        >
          <SettingRow
            controlWidth="auto"
            label="Mode"
            control={
              <SwatchGroup
                value={settings.mode}
                onValueChange={(value) => setAppearance(parseAppearance(value))}
                options={[
                  {
                    value: "system",
                    label: "System",
                    swatch: <SystemPreview settings={settings} />,
                  },
                  {
                    value: "light",
                    label: "Light",
                    swatch: <ModePreview theme={settings.light} mode="light" />,
                  },
                  {
                    value: "dark",
                    label: "Dark",
                    swatch: <ModePreview theme={settings.dark} mode="dark" />,
                  },
                ]}
              />
            }
          />
        </Section>
        <Section aria-label={mode === "dark" ? "Dark theme" : "Light theme"}>
          {system ? (
            <SettingRow
              controlWidth="auto"
              label="Edit"
              control={
                <SegmentedControl
                  size="sm"
                  options={EDIT_MODES}
                  value={mode}
                  onValueChange={setEditing}
                />
              }
            />
          ) : null}
          <SettingRow
            controlWidth="auto"
            label={system ? "Theme" : mode === "dark" ? "Dark theme" : "Light theme"}
            control={
              <span className="flex items-center gap-1">
                <ImportTheme onImport={(next) => updateSettings({ [mode]: next })} />
                <CopyTheme theme={theme} />
                <SelectMenu
                  size="sm"
                  align="end"
                  aria-label="Theme"
                  showMetaInTrigger={false}
                  className="ml-1 w-44 rounded-full"
                  options={presetOptions}
                  value={custom ? "custom" : theme.preset}
                  onValueChange={(next) => {
                    if (next !== "custom") {
                      updateSettings({
                        [mode]: { ...DEFAULT_APPEARANCE_THEME, preset: next as AppearancePreset },
                      });
                    }
                  }}
                />
              </span>
            }
          />
          <SettingRow
            controlWidth="auto"
            label="Accent"
            control={
              <AccentControl
                theme={theme}
                mode={mode}
                onChange={(accent) => updateTheme({ accent })}
              />
            }
          />
          <SettingRow
            controlWidth="auto"
            label="Background"
            hint={adjusted(theme.background, colors.canvas)}
            control={
              <ColorField
                label="Background"
                value={theme.background === "default" ? colors.canvas : theme.background}
                onChange={(background) => updateTheme({ background })}
              />
            }
          />
          <SettingRow
            controlWidth="auto"
            label="Foreground"
            hint={adjusted(theme.foreground, colors.fg)}
            control={
              <ColorField
                label="Foreground"
                value={theme.foreground === "default" ? colors.fg : theme.foreground}
                onChange={(foreground) => updateTheme({ foreground })}
              />
            }
          />
          <SettingRow
            controlWidth="auto"
            label="Font"
            control={
              <FontControl
                value={settings.uiFont}
                onChange={(uiFont) => updateSettings({ uiFont })}
              />
            }
          />
        </Section>
        <div className="flex items-center justify-between px-1 pt-2">
          <button
            type="button"
            aria-expanded={advanced}
            aria-controls={advanced ? advancedId : undefined}
            onClick={() => setAdvanced((open) => !open)}
            className="inline-flex items-center gap-1 rounded-md text-sm text-fg-muted outline-none hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand/55"
          >
            Advanced
            <ChevronRightIcon
              aria-hidden="true"
              className={cn(
                "size-4 transition-transform duration-[120ms]",
                advanced && "rotate-90",
              )}
            />
          </button>
          {isDefaultAppearance({ ...settings, mode: "system" }) ? null : (
            <button
              type="button"
              onClick={() =>
                replaceSettings({
                  ...settings,
                  light: DEFAULT_APPEARANCE_THEME,
                  dark: DEFAULT_APPEARANCE_THEME,
                  uiFont: "default",
                  codeFont: "default",
                  textSize: "default",
                })
              }
              className="rounded-md text-sm text-fg-muted outline-none hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand/55"
            >
              Reset to default
            </button>
          )}
        </div>
        {advanced ? (
          <Section id={advancedId} aria-label="Advanced">
            <SettingRow
              controlWidth="select"
              label="Code font"
              control={
                <SelectMenu
                  size="sm"
                  aria-label="Code font"
                  options={CODE_FONTS}
                  value={settings.codeFont}
                  onValueChange={(codeFont) => updateSettings({ codeFont })}
                />
              }
            />
            <SettingRow
              controlWidth="auto"
              label="Text size"
              control={
                <SegmentedControl
                  size="sm"
                  options={TEXT_SIZES}
                  value={settings.textSize}
                  onValueChange={(textSize) => updateSettings({ textSize })}
                />
              }
            />
          </Section>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
