// Run with Electron after bundling (external: electron), not with the Bun unit runner:
//   bun build test/electron/floating-window-clicks.ts --target=node --format=cjs --external electron --outfile <dir>/clicks.cjs
//   electron <dir>/clicks.cjs   (Linux: under xvfb-run with xdotool installed; macOS: allowed to control the computer)
// The system's mouse presses the buttons of the real floating windows, shown
// again and again: a press the page makes itself (sendInputEvent) skips the
// part of Windows that once dropped every press from the second show on.
import { app, BrowserWindow, screen } from "electron";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DictationHud } from "../../src/main/dictation/hud";
import type { DictationHudAction, DictationHudState } from "../../src/main/dictation/hud-state";
import { MeetingPromptCard } from "../../src/main/meeting-detection/card";
import type { MeetingPrompt, MeetingPromptOutcome } from "../../src/main/meeting-detection";

app.on("window-all-closed", () => {});
app.on("web-contents-created", (_event, contents) =>
  contents.on("console-message", ({ message }) => console.log(`page: ${message}`)),
);
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
  return check();
}

const WINDOWS_MOUSE = (x: number, y: number) => `
$ErrorActionPreference = "Stop"
Add-Type -Namespace Win -Name Mouse -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, IntPtr extra);
"@
[void][Win.Mouse]::SetProcessDpiAwarenessContext([IntPtr](-4))
[void][Win.Mouse]::SetCursorPos(${x - 4}, ${y}); Start-Sleep -Milliseconds 50
[void][Win.Mouse]::SetCursorPos(${x}, ${y}); Start-Sleep -Milliseconds 50
[Win.Mouse]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 50
[Win.Mouse]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
`;

const MAC_MOUSE = (x: number, y: number) => `
ObjC.import("CoreGraphics");
for (const [type, dx] of [[5, -4], [5, 0], [1, 0], [2, 0]]) {
  $.CGEventPost(0, $.CGEventCreateMouseEvent($(), type, { x: ${x} + dx, y: ${y} }, 0));
  delay(0.05);
}
`;

/** Moves the system's mouse to a point on the screen and presses its left button. */
async function pressAt(point: { x: number; y: number }): Promise<void> {
  if (process.platform === "darwin") {
    await run("osascript", ["-l", "JavaScript", "-e", MAC_MOUSE(point.x, point.y)]);
    return;
  }
  const { x, y } = screen.dipToScreenPoint(point);
  if (process.platform === "win32") {
    const command = Buffer.from(WINDOWS_MOUSE(x, y), "utf16le").toString("base64");
    await run(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", command],
      { windowsHide: true },
    );
    return;
  }
  await run("xdotool", ["mousemove", `${x - 4}`, `${y}`, "sleep", "0.05"]);
  await run("xdotool", ["mousemove", `${x}`, `${y}`, "sleep", "0.05", "click", "1"]);
}

const zoom = { id: "zoom", name: "Zoom", browser: false, title: "Zoom meeting" };
const record: MeetingPrompt = { kind: "record", app: zoom };
const stop: MeetingPrompt = { kind: "stop", app: zoom };

async function main() {
  await app.whenReady();
  const card = new MeetingPromptCard({ icon: () => null });
  const brief = new MeetingPromptCard({ icon: () => null, timeoutMs: 1_500 });
  const pill = new DictationHud();
  const told: DictationHudAction[] = [];
  pill.onAction((action) => told.push(action));
  // The call's window, which keeps the keyboard throughout.
  const call = new BrowserWindow({ width: 500, height: 300, x: 0, y: 40, title: "Call" });
  const shown = () =>
    BrowserWindow.getAllWindows().filter((window) => window !== call && window.isVisible());
  const read = (code: string) => shown()[0]!.webContents.executeJavaScript(code);

  const press = async (button: string) => {
    const window = shown()[0]!;
    const box = JSON.parse(
      await read(
        `JSON.stringify(document.querySelector(${JSON.stringify(button)}).getBoundingClientRect())`,
      ),
    ) as { x: number; y: number; width: number; height: number };
    const bounds = window.getBounds();
    await pressAt({
      x: Math.round(bounds.x + box.x + box.width / 2),
      y: Math.round(bounds.y + box.y + box.height / 2),
    });
  };

  try {
    await call.loadURL("data:text/html,<title>Call</title>");
    app.focus({ steal: true });
    call.focus();
    assert.ok(await until(() => call.isFocused(), 5_000), "the call has the keyboard");

    const questions: [MeetingPrompt, string, MeetingPromptOutcome][] = [
      [record, "#dismiss", "dismissed"],
      [record, "#dismiss", "dismissed"],
      [record, "#act", "chosen"],
      [stop, "#dismiss", "dismissed"],
      [stop, "#act", "chosen"],
    ];
    for (const [index, [prompt, button, expected]] of questions.entries()) {
      const which = `card, show ${index + 1} (${prompt.kind}, ${button})`;
      let outcome: MeetingPromptOutcome | null = null;
      card.show(prompt, (answer) => (outcome = answer));
      assert.ok(await until(() => shown().length === 1, 10_000), `${which}: it shows`);
      await sleep(400);
      await press(button);
      assert.ok(await until(() => outcome !== null, 3_000), `${which}: the press is heard`);
      assert.equal(outcome, expected, which);
      assert.equal(shown().length, 0, `${which}: it closes at once`);
      assert.ok(call.isFocused(), `${which}: the call keeps the keyboard`);
    }

    // The page keeps time in every show, also after it was hidden.
    for (const show of [1, 2]) {
      let outcome: MeetingPromptOutcome | null = null;
      brief.show(record, (answer) => (outcome = answer));
      assert.ok(await until(() => shown().length === 1, 10_000), `brief card ${show}: it shows`);
      const since = Date.now();
      assert.ok(await until(() => outcome !== null, 5_000), `brief card ${show}: it times out`);
      assert.equal(outcome, "expired");
      assert.ok(Date.now() - since < 2_500, `brief card ${show}: it times out on time`);
      await sleep(500);
    }

    const recording = (): DictationHudState => ({
      kind: "recording",
      startedAt: Date.now(),
      level: null,
      label: null,
      warning: null,
      hold: false,
    });
    const notice: DictationHudState = {
      kind: "notice",
      tone: "error",
      message: "It failed",
      actions: ["retry", "dismiss"],
    };
    for (const show of [1, 2, 3]) {
      const steps: [DictationHudState, string, DictationHudAction][] = [
        [recording(), ".actions button:first-child", "stop"],
        // Pressed again without the pill going away in between.
        [recording(), ".actions button:last-child", "cancel"],
        [{ kind: "transcribing", label: null }, "button", "cancel"],
        [notice, ".actions button:first-child", "retry"],
        [notice, ".actions button:last-child", "dismiss"],
      ];
      for (const [state, button, action] of steps) {
        const which = `pill, show ${show} (${state.kind}, ${action})`;
        told.length = 0;
        pill.show(state);
        assert.ok(await until(() => shown().length === 1, 10_000), `${which}: it shows`);
        await sleep(400);
        await press(button);
        assert.ok(await until(() => told.length > 0, 3_000), `${which}: the press is heard`);
        assert.deepEqual(told, [action], which);
        assert.ok(call.isFocused(), `${which}: it leaves the keyboard alone`);
      }
      pill.show(recording());
      await sleep(1_600);
      assert.equal(await read(`document.querySelector(".time").textContent`), "0:01");
      const frames = await read(
        `new Promise((done) => { let n = 0; let on = true; const next = () => { n += 1; if (on) requestAnimationFrame(next); }; next(); setTimeout(() => { on = false; done(n); }, 500); })`,
      );
      assert.ok(
        frames >= 10,
        `pill, show ${show}: it animates (${frames} frames in half a second)`,
      );
      pill.show({ kind: "hidden" });
      assert.equal(shown().length, 0, `pill, show ${show}: it closes`);
      await sleep(500);
    }
    console.log("PASS: every press on the cards and the pill is heard, however often they show");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    app.exit(Number(process.exitCode ?? 0));
  }
}
setTimeout(() => {
  console.error("Timed out");
  app.exit(1);
}, 240_000).unref();
void main();
