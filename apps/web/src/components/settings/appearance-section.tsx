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
import { useId } from "react";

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

function CustomAccent({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (hex: string) => void;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      title="Custom colour"
      className="relative flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border text-fg-muted ring-offset-2 ring-offset-surface transition-shadow duration-[120ms] hover:ring-2 hover:ring-border-strong has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand/55 pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5 data-[checked]:ring-2 data-[checked]:ring-fg"
      data-checked={value ? "" : undefined}
      style={value ? { backgroundColor: value } : undefined}
    >
      {value ? null : <PipetteIcon aria-hidden="true" className="size-3.5" />}
      <input
        id={id}
        type="color"
        aria-label="Custom accent colour"
        className="sr-only"
        value={value ?? "#3b82f6"}
        // `input` fires while the picker moves, so the app follows live.
        onInput={(event) => onChange(event.currentTarget.value.toLowerCase())}
        onChange={(event) => onChange(event.currentTarget.value.toLowerCase())}
      />
    </label>
  );
}

export function AppearanceSection() {
  const { settings, resolvedTheme, updateSettings, setAppearance, replaceSettings } =
    useAppearance();
  // The default accent is the palette's own ink, as the primary button shows it.
  const neutralInk = paletteSwatch(settings.palette, resolvedTheme).fg;
  const presetAccent = APPEARANCE_ACCENT_PRESETS.find((preset) => preset.color === settings.accent);
  const customAccent = settings.accent !== "default" && !presetAccent ? settings.accent : null;
  const uiFont = UI_FONTS.find((font) => font.value === settings.uiFont)!;
  const codeFont = CODE_FONTS.find((font) => font.value === settings.codeFont)!;
  const textSize = TEXT_SIZES.find((size) => size.value === settings.textSize)!;

  return (
    <Section
      title="Appearance"
      description="Only you see these, on every device you sign in on."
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
              value={customAccent ? null : (presetAccent?.color ?? "default")}
              onValueChange={(accent) => updateSettings({ accent })}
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
              ]}
            >
              <CustomAccent
                value={customAccent}
                onChange={(hex) => updateSettings({ accent: hex as `#${string}` })}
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
