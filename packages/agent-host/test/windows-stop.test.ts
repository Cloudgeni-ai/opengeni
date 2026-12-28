import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  askWindowsAgentToStop,
  waitForExit,
  windowsConfigDir,
  windowsStopPipe,
} from "../src/this-computer/command";

describe("asking a Windows agent to stop", () => {
  test("finds the agent's config directory in the order the agent does", () => {
    const home = { HOME: "", USERPROFILE: "C:\\Users\\Asa" };
    expect(windowsConfigDir(home)).toBe("C:\\Users\\Asa\\.config\\opengeni\\agent");
    expect(windowsConfigDir({ ...home, XDG_CONFIG_HOME: "D:\\cfg" })).toBe(
      "D:\\cfg\\opengeni\\agent",
    );
    expect(windowsConfigDir({ ...home, OPENGENI_CONFIG_DIR: "C:\\App\\agent" })).toBe(
      "C:\\App\\agent",
    );
    expect(windowsConfigDir({})).toBeNull();
  });

  test("names the pipe as the agent does", () => {
    // The same name is expected in the agent's `windows_control` tests.
    const expected = "\\\\.\\pipe\\opengeni-agent-stop-50e7a14f3128756c";
    expect(windowsStopPipe("C:\\Users\\Åsa\\.config\\opengeni\\agent")).toBe(expected);
    expect(windowsStopPipe("c:\\users\\åsa\\.config\\opengeni\\agent")).toBe(expected);
  });

  test("says so when no agent takes the request", () => {
    expect(askWindowsAgentToStop(null)).toBe(false);
    expect(askWindowsAgentToStop("C:\\nobody\\listens\\here")).toBe(false);
  });

  test("waits for a process to go, and no longer than allowed", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const started = Date.now();
    expect(waitForExit(child.pid!, 200)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_500);
    child.kill("SIGKILL");
    await exited;
    expect(waitForExit(child.pid!, 200)).toBe(true);
  });
});
