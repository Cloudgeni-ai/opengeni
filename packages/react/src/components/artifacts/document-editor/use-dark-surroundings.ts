import { type RefObject, useEffect, useLayoutEffect, useState } from "react";

const THEMED = "[data-og-theme], .og-light";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Whether the theme tokens around an element are the dark ones, kept live when
 * a host switches theme. Reads the ancestors only, so an element can take
 * its own theme from the answer. Untagged means dark, like the tokens.
 */
export function useDarkSurroundings(ref: RefObject<HTMLElement | null>): boolean {
  const [dark, setDark] = useState(false);
  useIsomorphicLayoutEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent) return;
    const read = () => {
      const themed = parent.closest(THEMED);
      setDark(
        !themed?.classList.contains("og-light") &&
          themed?.getAttribute("data-og-theme") !== "light",
      );
    };
    read();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(read);
    for (let element: Element | null = parent; element; element = element.parentElement) {
      observer.observe(element, { attributes: true, attributeFilter: ["class", "data-og-theme"] });
    }
    return () => observer.disconnect();
  }, [ref]);
  return dark;
}
