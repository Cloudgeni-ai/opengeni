import { type ReactNode } from "react";

/** The one muted sentence on a read-only account: who can change it. */
export function ManagedNote({ children }: { children: ReactNode }) {
  return <p className="m-0 pt-2 pb-6 text-sm leading-5 text-fg-muted">{children}</p>;
}
