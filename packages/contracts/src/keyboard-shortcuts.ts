import { z } from "zod";
import {
  KEYBOARD_SHORTCUT_ACTION_PATTERN,
  KEYBOARD_SHORTCUT_CODE_PATTERN,
  KEYBOARD_SHORTCUT_LABEL_PATTERN,
  KEYBOARD_SHORTCUT_PLATFORMS,
  MAX_KEYBOARD_SHORTCUT_ACTIONS,
  MAX_KEYBOARD_SHORTCUT_KEYS,
} from "./keyboard-shortcut-settings";

export * from "./keyboard-shortcut-settings";

const Key = z.strictObject({
  code: z.string().regex(KEYBOARD_SHORTCUT_CODE_PATTERN, "Use a KeyboardEvent.code such as KeyO."),
  mod: z.boolean().optional(),
  shift: z.boolean().optional(),
  alt: z.boolean().optional(),
  control: z.boolean().optional(),
  label: z.string().regex(KEYBOARD_SHORTCUT_LABEL_PATTERN, "Use one visible character.").optional(),
});

const Shortcuts = z
  .record(
    z.string().regex(KEYBOARD_SHORTCUT_ACTION_PATTERN),
    z.array(Key).max(MAX_KEYBOARD_SHORTCUT_KEYS),
  )
  .refine((value) => Object.keys(value).length <= MAX_KEYBOARD_SHORTCUT_ACTIONS, {
    message: `Change at most ${MAX_KEYBOARD_SHORTCUT_ACTIONS} shortcuts.`,
  });

/**
 * Replaces one platform's shortcuts. The other platform's are left as they
 * are, so a page open on a Mac never undoes a change made on Windows.
 */
export const UpdateKeyboardShortcutsRequest = z.strictObject({
  platform: z.enum(KEYBOARD_SHORTCUT_PLATFORMS),
  shortcuts: Shortcuts,
});
export type UpdateKeyboardShortcutsRequest = z.infer<typeof UpdateKeyboardShortcutsRequest>;

export const KeyboardShortcutsResponse = z.object({
  /** Only what the person changed; empty until they change something. */
  shortcuts: z.object({ mac: Shortcuts, other: Shortcuts }),
  updatedAt: z.iso.datetime().nullable(),
});
export type KeyboardShortcutsResponse = z.infer<typeof KeyboardShortcutsResponse>;
