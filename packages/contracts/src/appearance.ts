import { z } from "zod";
import {
  APPEARANCE_ACCENT_PATTERN,
  APPEARANCE_CODE_FONTS,
  APPEARANCE_MODES,
  APPEARANCE_PALETTES,
  APPEARANCE_TEXT_SIZES,
  APPEARANCE_UI_FONTS,
  type AppearanceSettings as AppearanceSettingsValue,
} from "./appearance-settings";

export * from "./appearance-settings";

export const AppearanceAccent = z.union([
  z.literal("default"),
  z
    .string()
    .regex(APPEARANCE_ACCENT_PATTERN, "Use a 6-digit lowercase hex colour such as #3b82f6."),
]);

export const AppearanceSettings: z.ZodType<AppearanceSettingsValue> = z.strictObject({
  mode: z.enum(APPEARANCE_MODES),
  palette: z.enum(APPEARANCE_PALETTES),
  accent: AppearanceAccent as z.ZodType<AppearanceSettingsValue["accent"]>,
  uiFont: z.enum(APPEARANCE_UI_FONTS),
  codeFont: z.enum(APPEARANCE_CODE_FONTS),
  textSize: z.enum(APPEARANCE_TEXT_SIZES),
});

export type AppearanceSettings = AppearanceSettingsValue;
export type AppearanceAccent = AppearanceSettingsValue["accent"];

export const UpdateAppearanceRequest = z.strictObject({ settings: AppearanceSettings });
export type UpdateAppearanceRequest = z.infer<typeof UpdateAppearanceRequest>;

export const AppearanceResponse = z.object({
  /** Null until the person saves a choice on any device. */
  settings: AppearanceSettings.nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
export type AppearanceResponse = z.infer<typeof AppearanceResponse>;
