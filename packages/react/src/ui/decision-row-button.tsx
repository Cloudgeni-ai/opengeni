import type { ComponentPropsWithoutRef } from "react";

import { useDecisionPress } from "../components/decision-press";
import { RowButton } from "./page-actions";

/**
 * A row's button that decides something (Approve, Deny). It counts a press only
 * if it began on this button, for this decision, while the button was usable:
 * rows move and buttons change while a list updates under a finger.
 */
export function DecisionRowButton({
  decides,
  onDecide,
  ...props
}: Omit<ComponentPropsWithoutRef<typeof RowButton>, "onClick" | "asChild"> & {
  /** What pressing it decides, compared by value. */
  decides: unknown;
  onDecide: () => void;
}) {
  const press = useDecisionPress(decides, onDecide);
  return <RowButton {...props} {...press} />;
}
