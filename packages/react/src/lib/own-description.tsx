import { forwardRef, type HTMLAttributes, type ReactElement } from "react";
import { Slot } from "radix-ui";

/**
 * The child of an `asChild` tooltip trigger whose control already carries the
 * tooltip's text for screen readers. Radix adds an open tooltip's id to the
 * control's own `aria-describedby`, so the same text would be read twice. Here
 * the control's own value wins, including an explicit `undefined`.
 */
export const OwnDescription = /* @__PURE__ */ forwardRef<
  HTMLElement,
  Omit<HTMLAttributes<HTMLElement>, "children"> & { children: ReactElement }
>(function OwnDescription({ children, ...triggerProps }, ref) {
  if ("aria-describedby" in (children.props as object)) delete triggerProps["aria-describedby"];
  return (
    <Slot.Root {...triggerProps} ref={ref}>
      {children}
    </Slot.Root>
  );
});
