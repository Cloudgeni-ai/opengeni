import type { ReactNode } from "react";
import { BottomSheet } from "./sheet";

export interface ModelPickerSurfaceProps {
  open: boolean;
  onClose(): void;
  accessibilityLabel: string;
  children: ReactNode;
}

export function SystemModelPickerSurface(props: ModelPickerSurfaceProps) {
  return <BottomSheet {...props} />;
}
