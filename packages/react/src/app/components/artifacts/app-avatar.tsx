import type { SessionAvatar as SessionAvatarValue } from "@opengeni/sdk";
import type { ReactNode } from "react";

import { SessionAvatar, type SessionAvatarSize } from "../session/session-avatar";

/** An app's own icon, drawn like a chat's avatar, or `fallback` for an app without one. */
export function AppAvatar({
  app,
  workspaceId,
  size,
  className,
  fallback = null,
}: {
  app: { id: string; title: string; avatar?: SessionAvatarValue | undefined };
  workspaceId: string;
  size: SessionAvatarSize;
  className?: string | undefined;
  fallback?: ReactNode;
}) {
  return app.avatar ? (
    <SessionAvatar
      avatar={app.avatar}
      name={app.title}
      workspaceId={workspaceId}
      seed={app.id}
      size={size}
      className={className}
    />
  ) : (
    fallback
  );
}
