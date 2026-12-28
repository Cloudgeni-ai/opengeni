import { expect, test } from "bun:test";
import { CONFIRM_ARM_MS, guardConfirm } from "../src/shell/confirm-guard";

function guarded(blocked: boolean) {
  const overlay = new EventTarget() as unknown as HTMLElement;
  const confirm = { disabled: false };
  guardConfirm({ overlay, confirm, blocked });
  const press = (key: string, repeat: boolean) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key, repeat });
    overlay.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { confirm, press };
}

test("a confirmation can only be given once it has been on screen briefly", async () => {
  const { confirm } = guarded(false);
  expect(confirm.disabled).toBe(true);
  await Bun.sleep(CONFIRM_ARM_MS + 100);
  expect(confirm.disabled).toBe(false);
});

test("a blocked confirmation never becomes available", async () => {
  const { confirm } = guarded(true);
  await Bun.sleep(CONFIRM_ARM_MS + 100);
  expect(confirm.disabled).toBe(true);
});

test("a key held from before does nothing; a fresh press works", () => {
  const { press } = guarded(false);
  expect(press("Enter", true)).toBe(true);
  expect(press(" ", true)).toBe(true);
  expect(press("Enter", false)).toBe(false);
  expect(press("Tab", true)).toBe(false);
});
