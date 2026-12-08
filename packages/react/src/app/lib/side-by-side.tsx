import { createContext, useContext, type ReactNode } from "react";
import type { ChatSession } from "@opengeni/sdk";

/**
 * Side by side: a surface that can show a second chat beside the current one
 * provides this; menus then offer "Open to the side". Surfaces without it
 * (embedded chats, phones) show no such item, so nothing changes there.
 */
export type OpenToSide = (session: Pick<ChatSession, "id" | "workspaceId">) => void;

const OpenToSideContext = createContext<OpenToSide | null>(null);

export function OpenToSideProvider(props: { value: OpenToSide | null; children?: ReactNode }) {
  return <OpenToSideContext.Provider value={props.value}>{props.children}</OpenToSideContext.Provider>;
}

export function useOpenToSide(): OpenToSide | null {
  return useContext(OpenToSideContext);
}
