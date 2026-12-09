import { expect, mock, test } from "bun:test";
import { act, Fragment, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";
import type { ModelMenuAction } from "../src/timeline/model-picker-trigger";

type Children = { children?: ReactNode };
const Pass = ({ children }: Children) => <>{children}</>;
mock.module("react-native", () => ({
  View: Pass,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: Children & {
    onPress: () => void;
    accessibilityLabel: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
mock.module("../src/timeline/theme", () => ({
  useNativeTimelineTheme: () => ({ scheme: "light" }),
}));
mock.module("@expo/ui/jetpack-compose", () => ({
  Host: Pass,
  RNHostView: Pass,
  HorizontalDivider: () => <hr />,
  Text: Pass,
  DropdownMenu: Object.assign(Pass, {
    Trigger: Pass,
    Items: ({ children }: Children) => <div role="menu">{children}</div>,
  }),
  DropdownMenuItem: Object.assign(
    ({ children, enabled, onClick }: Children & { enabled?: boolean; onClick?: () => void }) => (
      <button role="menuitem" disabled={enabled === false} onClick={onClick}>
        {children}
      </button>
    ),
    { Text: Pass, TrailingIcon: Pass },
  ),
}));
mock.module("@expo/ui/community/menu", () => ({
  // Reproduce the community wrapper's deliberate divider on both sides.
  MenuView: ({ actions }: { actions: ModelMenuAction[] }) => (
    <div role="menu">
      {actions.map((item) =>
        item.displayInline ? (
          <Fragment key={item.id}>
            <hr />
            {item.subactions?.map((child) => (
              <button key={child.id}>
                {child.title}
                {child.state === "on" ? "✓" : null}
              </button>
            ))}
            <hr />
          </Fragment>
        ) : (
          <button key={item.id}>{item.title}</button>
        ),
      )}
    </div>
  ),
}));

registerDom();
const { ModelPickerTrigger } = await import("../src/timeline/model-picker-trigger.android");

test("Android puts dividers between real sections and never at a menu edge", async () => {
  const onAction = mock(() => {});
  const effort: ModelMenuAction = {
    id: "thinking",
    title: "Thinking effort",
    displayInline: true,
    subactions: [
      { id: "medium", title: "Medium", state: "on" },
      { id: "high", title: "High" },
    ],
  };
  const search = { id: "catalog", title: "Search" };
  for (const [actions, expected] of [
    [
      [search, effort],
      ["Search", "separator", "Thinking effort", "Medium✓", "High"],
    ],
    [
      [effort, search],
      ["Thinking effort", "Medium✓", "High", "separator", "Search"],
    ],
    [
      [search, effort, { id: "speed", title: "Speed" }],
      ["Search", "separator", "Thinking effort", "Medium✓", "High", "separator", "Speed"],
    ],
  ] as const) {
    const rendered = await renderComponent(
      <ModelPickerTrigger
        actions={[...actions]}
        accessibilityLabel="Example model"
        onAction={onAction}
      >
        Example model
      </ModelPickerTrigger>,
    );
    try {
      const menu = rendered.container.querySelector('[role="menu"]')!;
      expect(
        Array.from(menu.children, (node) =>
          node.tagName === "HR" ? "separator" : node.textContent,
        ),
      ).toEqual([...expected]);
      const high = Array.from(menu.querySelectorAll("button")).find(
        (node) => node.textContent === "High",
      );
      await act(() => high?.click());
      expect(onAction).toHaveBeenLastCalledWith("high");
    } finally {
      await rendered.unmount();
    }
  }
});
