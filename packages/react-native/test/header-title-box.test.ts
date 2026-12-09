import { expect, test } from "bun:test";

import { headerTitleBox } from "../src/timeline/header-title-box";

test("without a frame inset the title fills the room between the side insets", () => {
  expect(headerTitleBox(390, 116)).toEqual({ width: 158, paddingHorizontal: 0 });
  expect(headerTitleBox(430, 72)).toEqual({ width: 260, paddingHorizontal: 0 });
});

test("a wider side inset narrows the title inside a view that keeps its width", () => {
  // Off a call the ⋯ button alone: 246pt at 390.
  expect(headerTitleBox(390, 72, 72)).toEqual({ width: 246, paddingHorizontal: 0 });
  // On a call the view stays 246pt and the title keeps 158pt clear of the green button.
  const onCall = headerTitleBox(390, 116, 72);
  expect(onCall.width).toBe(246);
  expect(onCall.width - 2 * onCall.paddingHorizontal).toBe(158);
  const wide = headerTitleBox(430, 116, 72);
  expect(wide.width).toBe(260);
  expect(wide.width - 2 * wide.paddingHorizontal).toBe(198);
});
