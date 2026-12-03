// Settings > Preferences > Appearance: how the app looks for this person, on
// every device they sign in on. Three choices up front (light or dark, the
// palette and the accent); fonts and text size behind Customize. Every
// change applies at once across the app, which is the preview.
import {
  APPEARANCE_PALETTES,
  type AppearanceCodeFont,
  type AppearancePalette,
  type AppearanceTextSize,
  type AppearanceUiFont,
} from "@opengeni/contracts/appearance-settings";
import { parseAppearance, useAppearance } from "@opengeni/react/app/lib/appearance";
import {
  APPEARANCE_ACCENT_PRESETS,
  isDefaultAppearance,
  paletteSwatch,
  resolvedAccent,
} from "@opengeni/react/appearance-theme";
import { Button } from "@opengeni/react/ui/button";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { Section } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { SwatchGroup } from "@opengeni/react/ui/swatch-group";
import { PipetteIcon } from "lucide-react";
import { useEffect, useRef } from "react";

const MODES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

const PALETTE_LABELS: Record<AppearancePalette, string> = {
  default: "Default",
  contrast: "High contrast",
  slate: "Slate",
  sand: "Sand",
  sage: "Sage",
};

const UI_FONTS: { value: AppearanceUiFont; label: string; description?: string }[] = [
  { value: "default", label: "Inter", description: "Default" },
  { value: "geist", label: "Geist" },
  {
    value: "atkinson",
    label: "Atkinson Hyperlegible",
    description: "Easiest to tell letters apart",
  },
  { value: "system", label: "System", description: "Your device's own font" },
];

const CODE_FONTS: { value: AppearanceCodeFont; label: string; description?: string }[] = [
  { value: "default", label: "JetBrains Mono", description: "Default" },
  { value: "geist-mono", label: "Geist Mono" },
  { value: "fira-code", label: "Fira Code" },
  { value: "system", label: "System", description: "Your device's own monospace font" },
];

const TEXT_SIZES = [
  { value: "small", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
] as const satisfies readonly { value: AppearanceTextSize; label: string }[];

/** A palette's look in the current theme: the rail, a page with two lines of text and the accent. */
function PalettePreview({ palette }: { palette: AppearancePalette }) {
  const { settings, resolvedTheme } = useAppearance();
  const colors = paletteSwatch(palette, resolvedTheme);
  const accent = resolvedAccent({ ...settings, palette }, resolvedTheme);
  return (
    <span className="flex size-full" style={{ backgroundColor: colors.canvas }}>
      <span
        className="h-full w-4 shrink-0 border-r"
        style={{ backgroundColor: colors.bg, borderColor: colors.border }}
      />
      <span className="flex flex-1 flex-col justify-center gap-1 px-2">
        <span className="h-1 w-8 rounded-full" style={{ backgroundColor: colors.fg }} />
        <span className="h-1 w-6 rounded-full opacity-60" style={{ backgroundColor: colors.fg }} />
        <span className="mt-0.5 h-1.5 w-4 rounded-full" style={{ backgroundColor: accent }} />
      </span>
    </span>
  );
}

/**
 * The custom accent: a hidden native colour input the Custom swatch opens.
 * The app follows while the picker moves, at most once a frame.
 */
function useCustomAccentPicker(onChange: (hex: `#${string}`) => void) {
  const input = useRef<HTMLInputElement>(null);
  const frame = useRef(0);
  const pending = useRef<string | null>(null);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const open = () => {
    const element = input.current;
    if (!element) return;
    try {
      element.showPicker();
    } catch {
      element.click();
    }
  };
  const change = (value: string) => {
    pending.current = value.toLowerCase();
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (pending.current) latest.current(pending.current as `#${string}`);
    });
  };
  return { input, open, change };
}

export function AppearanceSection({ synced = false }: { synced?: boolean | undefined }) {
  const { settings, resolvedTheme, updateSettings, setAppearance, replaceSettings } =
    useAppearance();
  // The default accent is the palette's own ink, as the primary button shows it.
  const neutralInk = paletteSwatch(settings.palette, resolvedTheme).fg;
  const presetAccent = APPEARANCE_ACCENT_PRESETS.find((preset) => preset.color === settings.accent);
  const customAccent = settings.accent !== "default" && !presetAccent ? settings.accent : null;
  const uiFont = UI_FONTS.find((font) => font.value === settings.uiFont)!;
  const codeFont = CODE_FONTS.find((font) => font.value === settings.codeFont)!;
  const textSize = TEXT_SIZES.find((size) => size.value === settings.textSize)!;
  const picker = useCustomAccentPicker((accent) => updateSettings({ accent }));

  return (
    <Section
      title="Appearance"
      description={
        synced ? "Only you see these, on every device you sign in on." : "Only you see these."
      }
      action={
        isDefaultAppearance({ ...settings, mode: "system" }) ? null : (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => replaceSettings({ ...settings, ...RESET, mode: settings.mode })}
          >
            Reset
          </Button>
        )
      }
    >
      <SettingRowGroup>
        <SettingRow
          controlWidth="auto"
          label="Theme"
          control={
            <SegmentedControl
              size="sm"
              options={MODES}
              value={settings.mode}
              onValueChange={(value) => setAppearance(parseAppearance(value))}
            />
          }
        />
        <SettingRow
          variant="stacked"
          label="Colors"
          control={
            <SwatchGroup
              shape="tile"
              value={settings.palette}
              onValueChange={(palette) => updateSettings({ palette })}
              options={APPEARANCE_PALETTES.map((palette) => ({
                value: palette,
                label: PALETTE_LABELS[palette],
                swatch: <PalettePreview palette={palette} />,
              }))}
            />
          }
        />
        <SettingRow
          controlWidth="auto"
          label="Accent"
          description="Buttons, switches, focus and selected marks."
          control={
            <SwatchGroup
              value={customAccent ? "custom" : (presetAccent?.color ?? "default")}
              onValueChange={(accent) => {
                if (accent !== "custom") updateSettings({ accent });
              }}
              options={[
                {
                  value: "default",
                  label: "Default",
                  swatch: (
                    <span className="block size-full" style={{ backgroundColor: neutralInk }} />
                  ),
                },
                ...APPEARANCE_ACCENT_PRESETS.map((preset) => ({
                  value: preset.color,
                  label: preset.label,
                  swatch: (
                    <span className="block size-full" style={{ backgroundColor: preset.color }} />
                  ),
                })),
                {
                  value: "custom",
                  label: "Custom color",
                  onPick: picker.open,
                  swatch: customAccent ? (
                    <span className="block size-full" style={{ backgroundColor: customAccent }} />
                  ) : (
                    <span className="flex size-full items-center justify-center text-fg-muted">
                      <PipetteIcon className="size-3.5" />
                    </span>
                  ),
                },
              ]}
            >
              <input
                ref={picker.input}
                type="color"
                tabIndex={-1}
                aria-hidden="true"
                className="sr-only"
                value={customAccent ?? resolvedAccent(settings, resolvedTheme)}
                onChange={(event) => picker.change(event.currentTarget.value)}
              />
            </SwatchGroup>
          }
        />
        <Disclosure
          title="Customize"
          summary={`${uiFont.label} · ${codeFont.label} · ${textSize.label} text`}
        >
          <SettingRow
            controlWidth="select"
            label="Interface font"
            control={
              <SelectMenu
                size="sm"
                aria-label="Interface font"
                options={UI_FONTS}
                value={settings.uiFont}
                onValueChange={(value) => updateSettings({ uiFont: value })}
              />
            }
          />
          <SettingRow
            controlWidth="select"
            label="Code font"
            control={
              <SelectMenu
                size="sm"
                aria-label="Code font"
                options={CODE_FONTS}
                value={settings.codeFont}
                onValueChange={(value) => updateSettings({ codeFont: value })}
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
                onValueChange={(value) => updateSettings({ textSize: value })}
              />
            }
          />
        </Disclosure>
      </SettingRowGroup>
    </Section>
  );
}

const RESET = {
  palette: "default",
  accent: "default",
  uiFont: "default",
  codeFont: "default",
  textSize: "default",
} as const;
