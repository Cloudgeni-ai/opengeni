/**
 * A button with a tooltip, for controls a page shows many of, such as the copy
 * button on every chat row. Mounting a tooltip costs about ten times as much as
 * its button, partly because it renders again once it knows its trigger, so
 * here it mounts at the first hover, press or focus. From then on it is the
 * ordinary {@link Tooltip}. The button element stays the same throughout.
 */
import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { mergeRefs } from "../lib/refs";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

type ButtonProps = ComponentPropsWithoutRef<"button">;
type TriggerEvent =
  | "onPointerMove"
  | "onPointerLeave"
  | "onPointerDown"
  | "onFocus"
  | "onBlur"
  | "onClick";
type TriggerProps = Pick<ButtonProps, TriggerEvent | "aria-describedby">;
/** Hands one event of the button to the tooltip, now or as soon as it is mounted. */
type SendToTooltip = (name: TriggerEvent, event: SyntheticEvent) => void;

export type TooltipButtonProps = Omit<
  ButtonProps,
  Exclude<TriggerEvent, "onClick"> | "aria-describedby"
> & {
  tip: ReactNode;
  side: NonNullable<ComponentPropsWithoutRef<typeof TooltipContent>["side"]>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function TooltipButton({
  tip,
  side,
  open,
  onOpenChange,
  onClick,
  ...buttonProps
}: TooltipButtonProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<TriggerProps | null>(null);
  const waitingRef = useRef<Array<[TriggerEvent, SyntheticEvent]>>([]);
  const [wanted, setWanted] = useState(false);
  const [describedBy, setDescribedBy] = useState<string | undefined>(undefined);
  // Kept from then on, so closing can play its transition.
  if (open && !wanted) setWanted(true);

  const send: SendToTooltip = (name, event) => {
    if (triggerRef.current) call(triggerRef.current, name, event);
    else if (wanted || waitingRef.current.length > 0) waitingRef.current.push([name, event]);
  };
  const sendFirst: SendToTooltip = (name, event) => {
    if (!triggerRef.current && waitingRef.current.length === 0) {
      waitingRef.current.push([name, event]);
      setWanted(true);
    } else send(name, event);
  };
  const onTrigger = useCallback((trigger: TriggerProps | null) => {
    const first = triggerRef.current === null;
    triggerRef.current = trigger;
    setDescribedBy(trigger?.["aria-describedby"]);
    if (!trigger || !first) return;
    for (const [name, event] of waitingRef.current.splice(0)) call(trigger, name, event);
  }, []);

  return (
    <>
      <button
        type="button"
        data-slot="tooltip-trigger"
        {...buttonProps}
        ref={buttonRef}
        aria-describedby={describedBy}
        onPointerMove={(event) => {
          // A finger moving over the button scrolls the page and never opens a tooltip.
          if (event.pointerType !== "touch") sendFirst("onPointerMove", event);
        }}
        onPointerLeave={(event) => send("onPointerLeave", event)}
        onPointerDown={(event) => sendFirst("onPointerDown", event)}
        onFocus={(event) => sendFirst("onFocus", event)}
        onBlur={(event) => send("onBlur", event)}
        onClick={(event) => {
          onClick?.(event);
          send("onClick", event);
        }}
      />
      {wanted && (
        <Tooltip open={open} onOpenChange={onOpenChange}>
          <TooltipTrigger asChild>
            <TriggerStandIn button={buttonRef} onTrigger={onTrigger} />
          </TooltipTrigger>
          <TooltipContent side={side}>{tip}</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

function call(trigger: TriggerProps, name: TriggerEvent, event: SyntheticEvent) {
  (trigger[name] as ((event: SyntheticEvent) => void) | undefined)?.(event);
}

/**
 * What the tooltip takes for its trigger: it renders nothing, gives the tooltip
 * the real button, and passes on the handlers and the description id it gets.
 */
const TriggerStandIn = forwardRef<
  HTMLButtonElement,
  TriggerProps & {
    button: RefObject<HTMLButtonElement | null>;
    onTrigger: (trigger: TriggerProps | null) => void;
  }
>(function TriggerStandIn({ button, onTrigger, ...trigger }, tooltipRef) {
  const latestTooltipRef = useRef(tooltipRef);
  latestTooltipRef.current = tooltipRef;
  // Once per mount: the tooltip keeps the element in state, so setting it on
  // every render would render it again each time.
  useLayoutEffect(() => {
    mergeRefs(latestTooltipRef.current)(button.current);
    return () => {
      mergeRefs(latestTooltipRef.current)(null);
      onTrigger(null);
    };
  }, [button, onTrigger]);
  useLayoutEffect(() => onTrigger(trigger));
  return null;
});
