// Windows only. Run with Electron after bundling (external: electron), not with the Bun unit runner:
//   bun build test/electron/windows-card-clicks.ts --target=node --format=cjs --external electron --outfile <dir>/clicks.cjs
//   electron <dir>/clicks.cjs
// The system's mouse presses the buttons of the real floating windows, shown
// again and again: a press the page makes itself (sendInputEvent) skips the
// part of Windows that once dropped every press from the second show on.
import { app, BrowserWindow, screen } from "electron";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { DictationHud } from "../../src/main/dictation/hud";
import { MeetingPromptCard } from "../../src/main/meeting-detection/card";
import type { MeetingPrompt, MeetingPromptOutcome } from "../../src/main/meeting-detection";

app.on("window-all-closed", () => {});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
  return check();
}

/** Presses the left button at each `x y` line, and answers when it is done. */
const MOUSE = `
$ErrorActionPreference = "Stop"
Add-Type -Namespace Win -Name Mouse -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, IntPtr extra);
"@
[void][Win.Mouse]::SetProcessDpiAwarenessContext([IntPtr](-4))
[Console]::Out.WriteLine("ready")
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $x, $y = $line.Split(" ")
  [void][Win.Mouse]::SetCursorPos([int]$x - 4, [int]$y); Start-Sleep -Milliseconds 50
  [void][Win.Mouse]::SetCursorPos([int]$x, [int]$y); Start-Sleep -Milliseconds 50
  [Win.Mouse]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 50
  [Win.Mouse]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
  [Console]::Out.WriteLine("pressed")
}
`;

const zoom = { id: "zoom", name: "Zoom", browser: false, title: "Zoom meeting" };
const record: MeetingPrompt = { kind: "record", app: zoom };
const stop: MeetingPrompt = { kind: "stop", app: zoom };

async function main() {
  assert.equal(process.platform, "win32", "this checks Windows");
  await app.whenReady();
  const mouse = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(MOUSE, "utf16le").toString("base64"),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: mouse.stdout })[Symbol.asyncIterator]();
  const said = async (what: string) => assert.equal((await lines.next()).value, what);
  const card = new MeetingPromptCard({ icon: () => null });
  const pill = new DictationHud();
  // The call's window, which keeps the keyboard throughout.
  const call = new BrowserWindow({ width: 500, height: 300, x: 0, y: 0, title: "Call" });
  const shown = () =>
    BrowserWindow.getAllWindows().filter((window) => window !== call && window.isVisible());

  const press = async (window: BrowserWindow, button: string) => {
    const box = JSON.parse(
      await window.webContents.executeJavaScript(
        `JSON.stringify(document.querySelector(${JSON.stringify(button)}).getBoundingClientRect())`,
      ),
    ) as { x: number; y: number; width: number; height: number };
    const bounds = window.getBounds();
    const point = screen.dipToScreenPoint({
      x: Math.round(bounds.x + box.x + box.width / 2),
      y: Math.round(bounds.y + box.y + box.height / 2),
    });
    mouse.stdin.write(`${point.x} ${point.y}\n`);
    await said("pressed");
  };

  try {
    await said("ready");
    await call.loadURL("data:text/html,<title>Call</title>");
    call.focus();
    assert.ok(await until(() => call.isFocused(), 5_000), "the call has the keyboard");

    const steps: [MeetingPrompt, string, MeetingPromptOutcome][] = [
      [record, "#dismiss", "dismissed"],
      [record, "#dismiss", "dismissed"],
      [record, "#act", "chosen"],
      [stop, "#dismiss", "dismissed"],
      [stop, "#act", "chosen"],
    ];
    for (const [index, [prompt, button, expected]] of steps.entries()) {
      const which = `show ${index + 1} (${prompt.kind}, ${button})`;
      let outcome: MeetingPromptOutcome | null = null;
      card.show(prompt, (answer) => (outcome = answer));
      assert.ok(await until(() => shown().length === 1, 10_000), `${which}: the card shows`);
      await sleep(400);
      await press(shown()[0]!, button);
      assert.ok(await until(() => outcome !== null, 3_000), `${which}: the press is heard`);
      assert.equal(outcome, expected, which);
      assert.equal(shown().length, 0, `${which}: the card closes at once`);
      assert.ok(call.isFocused(), `${which}: the call keeps the keyboard`);
    }

    for (const show of [1, 2, 3]) {
      pill.show({
        kind: "recording",
        startedAt: Date.now(),
        level: null,
        label: null,
        warning: null,
        hold: false,
      });
      assert.ok(await until(() => shown().length === 1, 10_000), `show ${show}: the pill shows`);
      await sleep(400);
      const window = shown()[0]!;
      await window.webContents.executeJavaScript(
        `presses = 0; document.onclick = () => { presses += 1; }; 0`,
      );
      await press(window, "button");
      await sleep(300);
      assert.equal(
        await window.webContents.executeJavaScript("presses"),
        1,
        `show ${show}: a press reaches the pill`,
      );
      assert.ok(call.isFocused(), `show ${show}: the pill leaves the keyboard alone`);
      pill.show({ kind: "hidden" });
      assert.equal(shown().length, 0, `show ${show}: the pill closes`);
    }
    console.log("PASS: every press on the card and the pill is heard, however often they show");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    card.destroy();
    pill.destroy();
    mouse.kill();
    app.exit(Number(process.exitCode ?? 0));
  }
}
setTimeout(() => {
  console.error("Timed out");
  app.exit(1);
}, 120_000).unref();
void main();
