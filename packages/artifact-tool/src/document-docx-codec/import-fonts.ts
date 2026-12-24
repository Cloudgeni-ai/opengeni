import type {
  ImportedFontSlot,
  ImportedRunStyle,
  ImportedScriptFonts,
} from "../document-docx-import";
import { UnsupportedArtifactFeatureError } from "../errors";
import type { OfficeLeftOutContent } from "../office-left-out";

/** Layers run formatting, later layers winning, with the font of each script kept apart. */
export function mergeRunStyles(...layers: readonly ImportedRunStyle[]): ImportedRunStyle {
  const merged: ImportedRunStyle = Object.assign({}, ...layers);
  delete merged.scriptFonts;
  delete merged.strictFonts;
  const dropped = Object.assign({}, ...layers.map((layer) => layer.dropped));
  // A later layer that names the East Asian font itself no longer uses the theme's.
  for (const layer of layers) {
    if (layer.scriptFonts ? layer.scriptFonts.eastAsia !== undefined : layer.fontFamily)
      dropped.eastAsiaTheme = layer.dropped?.eastAsiaTheme;
  }
  if (Object.keys(dropped).length > 0) merged.dropped = dropped;
  const fonts: ImportedScriptFonts = {};
  let hasFonts = false;
  for (const { fontFamily, scriptFonts, strictFonts } of layers) {
    if (strictFonts) merged.strictFonts = true;
    if (scriptFonts) Object.assign(fonts, scriptFonts);
    else if (fontFamily !== undefined)
      Object.assign(fonts, {
        ascii: fontFamily,
        hAnsi: fontFamily,
        eastAsia: fontFamily,
        cs: fontFamily,
      });
    hasFonts ||= scriptFonts !== undefined || fontFamily !== undefined;
  }
  if (hasFonts) merged.scriptFonts = fonts;
  return merged;
}

const EAST_ASIAN =
  /[\u1100-\u11ff\u2e80-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{20000}-\u{3ffff}]/u;
const COMPLEX_SCRIPT = /[\u0590-\u109f\u1780-\u18af\ufb1d-\ufdff\ufe70-\ufefe]/u;
const ASCII = /[\0-\x7f]/u;
const OTHER =
  /[^\0-\x7f\u1100-\u11ff\u2e80-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{20000}-\u{3ffff}\u0590-\u109f\u1780-\u18af\ufb1d-\ufdff\ufe70-\ufefe]/u;

export function usesComplexScript(text: string): boolean {
  return COMPLEX_SCRIPT.test(text);
}

/** The one font the text is drawn with. A run of the document model holds one font. */
export function importedFontFamily(
  style: ImportedRunStyle,
  text: string,
  leftOut: Set<OfficeLeftOutContent>,
): string | undefined {
  if (!style.strictFonts) return style.fontFamily;
  const slots: ImportedFontSlot[] = [];
  if (text === "" || ASCII.test(text)) slots.push("ascii");
  if (OTHER.test(text)) slots.push("hAnsi");
  if (COMPLEX_SCRIPT.test(text)) slots.push("cs");
  const eastAsia = style.scriptFonts?.eastAsia;
  let otherThemeFont = false;
  if (EAST_ASIAN.test(text)) {
    if (!style.dropped?.eastAsiaTheme) slots.push("eastAsia");
    else if (slots.length > 0) otherThemeFont = true;
    else if (eastAsia) slots.push("eastAsia");
    else {
      // The theme leaves this font to the application, and so does the model.
      leftOut.add("east_asian_fonts");
      return style.scriptFonts?.ascii || undefined;
    }
  }
  const fonts = new Set(slots.map((slot) => style.scriptFonts?.[slot]));
  const [font] = fonts;
  if (fonts.size > 1 || font === null || font === "") {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "text whose scripts use different or unnamed fonts",
      "DOCX import",
    );
  }
  if (otherThemeFont && font !== eastAsia) leftOut.add("east_asian_fonts");
  return font;
}
