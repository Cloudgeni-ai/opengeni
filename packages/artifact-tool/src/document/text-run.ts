import type { DocumentTextStyle, SerializedTextRun } from "./contract";
import { validateText, validateTextStyle } from "./validation";

export class DocumentTextRun {
  readonly text: string;
  readonly style: DocumentTextStyle;
  constructor(text: string, style: DocumentTextStyle = {}) {
    validateText(text, "document text run");
    validateTextStyle(style);
    this.text = text;
    this.style = Object.freeze({ ...style });
    Object.freeze(this);
  }
  serialize(): SerializedTextRun {
    return { text: this.text, style: { ...this.style } };
  }
  static restore(value: SerializedTextRun): DocumentTextRun {
    return new DocumentTextRun(value.text, { ...value.style });
  }
}
