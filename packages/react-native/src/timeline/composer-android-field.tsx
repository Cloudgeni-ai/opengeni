import type { ReactNode, Ref } from "react";
import type { ComposerFocusHandle } from "./composer";

export interface AndroidComposerFieldProps {
  value: string;
  onChangeText(value: string): void;
  placeholder: string;
  maxLines: number;
  autoFocus?: boolean | undefined;
  focusRef?: Ref<ComposerFocusHandle> | undefined;
  legacyInputRef: boolean;
  fallback: ReactNode;
}

export function AndroidComposerField({ fallback }: AndroidComposerFieldProps) {
  return <>{fallback}</>;
}
