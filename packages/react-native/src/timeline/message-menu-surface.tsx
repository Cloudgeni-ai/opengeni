import type { ReactNode } from "react";

export type MessageMenuAction = "copy" | "select" | "share";

export interface MessageMenuSurfaceProps {
  targetId: string;
  labels: Record<MessageMenuAction, string>;
  onAction(action: MessageMenuAction): void;
  children: ReactNode;
}

export function MessageMenuSurface({ children }: MessageMenuSurfaceProps) {
  return <>{children}</>;
}

export function hasMessageMenu(): boolean {
  return false;
}
