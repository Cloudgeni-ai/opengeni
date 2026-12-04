import { z } from "zod";
import {
  APPEARANCE_CODE_FONTS,
  APPEARANCE_COLOR_PATTERN,
  APPEARANCE_LOCAL_FONT_PATTERN,
  APPEARANCE_MODES,
  APPEARANCE_PRESETS,
  APPEARANCE_TEXT_SIZES,
  APPEARANCE_UI_FONTS,
  type AppearanceSettings as AppearanceSettingsValue,
  type AppearanceTheme as AppearanceThemeValue,
} from "./appearance-settings";

export * from "./appearance-settings";

export const AppearanceColor = z.union([
  z.literal("default"),
  z.string().regex(APPEARANCE_COLOR_PATTERN, "Use a 6-digit lowercase hex color such as #3b82f6."),
]) as z.ZodType<AppearanceThemeValue["accent"]>;

export const AppearanceTheme: z.ZodType<AppearanceThemeValue> = z.strictObject({
  preset: z.enum(APPEARANCE_PRESETS),
  accent: AppearanceColor,
  background: AppearanceColor,
  foreground: AppearanceColor,
});

export const AppearanceSettings: z.ZodType<AppearanceSettingsValue> = z.strictObject({
  mode: z.enum(APPEARANCE_MODES),
  light: AppearanceTheme,
  dark: AppearanceTheme,
  uiFont: z.union([
    z.enum(APPEARANCE_UI_FONTS),
    z
      .string()
      .regex(
        APPEARANCE_LOCAL_FONT_PATTERN,
        "Use local: and a font name of letters, digits, spaces, dots, hyphens or underscores.",
      ),
  ]) as z.ZodType<AppearanceSettingsValue["uiFont"]>,
  codeFont: z.enum(APPEARANCE_CODE_FONTS),
  textSize: z.enum(APPEARANCE_TEXT_SIZES),
});

export type AppearanceSettings = AppearanceSettingsValue;
export type AppearanceTheme = AppearanceThemeValue;
export type AppearanceColor = AppearanceThemeValue["accent"];

export const UpdateAppearanceRequest = z.strictObject({ settings: AppearanceSettings });
export type UpdateAppearanceRequest = z.infer<typeof UpdateAppearanceRequest>;

export const AppearanceResponse = z.object({
  /** Null until the person saves a choice on any device. */
  settings: AppearanceSettings.nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
export type AppearanceResponse = z.infer<typeof AppearanceResponse>;
