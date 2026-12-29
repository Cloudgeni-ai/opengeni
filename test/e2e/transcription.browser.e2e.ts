import AxeBuilder from "@axe-core/playwright";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { runCommand, startProcess, type StartedProcess } from "@opengeni/testing/process";

const repoRoot = new URL("../..", import.meta.url).pathname;
const evidenceDir =
  process.env.OPENGENI_TRANSCRIPTION_EVIDENCE_DIR ?? "/tmp/opengeni-transcription-evidence";
const viewports = [
  { width: 360, height: 800 },
  { width: 375, height: 812 },
  { width: 768, height: 960 },
  { width: 1440, height: 1000 },
] as const;
const themes = ["dark", "light"] as const;

type MatrixMeasurement = {
  viewport: (typeof viewports)[number];
  theme: (typeof themes)[number];
  documentOverflow: number;
  micCount: number;
  micWidth: number;
  micHeight: number;
  providerConfigurationVisible: boolean;
  colorScheme: string;
  axeViolations: number;
};

describe("native composer voice-input browser acceptance", () => {
  let browser: Browser;
  let demo: StartedProcess;
  let baseUrl: string;
  const measurements: MatrixMeasurement[] = [];

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    await mkdir(evidenceDir, { recursive: true });
    const build = await runCommand(["bun", "run", "vite", "build", "demo"], {
      cwd: `${repoRoot}/packages/react`,
      timeoutMs: 60_000,
    });
    if (build.exitCode !== 0) {
      throw new Error(`Transcription demo build failed:\n${build.stdout}\n${build.stderr}`);
    }
    const configuredChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    const sandboxChromium = "/usr/local/bin/chromium";
    const executablePath =
      configuredChromium ?? (existsSync(sandboxChromium) ? sandboxChromium : undefined);
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
    demo = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "preview",
        "demo",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
      ],
      {
        cwd: `${repoRoot}/packages/react`,
        ready: async () =>
          (
            await fetch(`${baseUrl}/transcription.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
  }, 90_000);

  afterAll(async () => {
    await writeFile(
      `${evidenceDir}/measurements.json`,
      `${JSON.stringify({ measurements }, null, 2)}\n`,
    );
    await Promise.allSettled([demo?.stop(), browser?.close()]);
  }, 30_000);

  test("one clean mic stays accessible and bounded across responsive light/dark surfaces", async () => {
    for (const viewport of viewports) {
      for (const theme of themes) {
        const context = await browser.newContext({
          viewport,
          hasTouch: viewport.width <= 768,
          isMobile: viewport.width <= 375,
          colorScheme: theme,
        });
        const page = await context.newPage();
        const failures = observePageFailures(page);
        await page.goto(`${baseUrl}/transcription.html?theme=${theme}`, {
          waitUntil: "networkidle",
        });
        const mic = page.getByRole("button", { name: "Start voice input" });
        await mic.waitFor();
        const violations = await new AxeBuilder({ page }).analyze();
        const measurement = await page.evaluate(() => {
          const surface = document.querySelector<HTMLElement>("[data-transcription-harness]");
          const micButton = document.querySelector<HTMLElement>(
            'button[aria-label="Start voice input"]',
          );
          const rect = micButton?.getBoundingClientRect();
          return {
            documentOverflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            micCount: document.querySelectorAll('button[aria-label="Start voice input"]').length,
            micWidth: rect?.width ?? 0,
            micHeight: rect?.height ?? 0,
            providerConfigurationVisible:
              /gpt-transcribe|api key|BYOK|provider ID|azure-openai/i.test(document.body.innerText),
            colorScheme: surface ? getComputedStyle(surface).colorScheme : "",
          };
        });
        measurements.push({
          ...measurement,
          viewport,
          theme,
          axeViolations: violations.violations.length,
        });
        expect(measurement.documentOverflow).toBeLessThanOrEqual(1);
        expect(measurement.micCount).toBe(1);
        expect(measurement.providerConfigurationVisible).toBe(false);
        if (viewport.width <= 768) {
          expect(measurement.micWidth).toBeGreaterThanOrEqual(44);
          expect(measurement.micHeight).toBeGreaterThanOrEqual(44);
        }
        expect(measurement.colorScheme).toContain(theme);
        expect(violations.violations).toEqual([]);
        expect(failures).toEqual([]);
        await context.close();
      }
    }
  }, 90_000);

  test("stop immediately transcribes into an editable draft and ordinary Send still sends", async () => {
    const context = await browser.newContext({ viewport: { width: 768, height: 960 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/transcription.html?theme=light`, { waitUntil: "networkidle" });
    const textarea = page.getByRole("textbox", { name: "Message the agent" });
    await page.getByRole("button", { name: "Start voice input" }).click();
    // Done before any audio arrives discards the empty recording.
    await page.waitForFunction(
      () => document.documentElement.dataset.transcriptionChunkEmitted === "true",
    );
    await page.getByRole("button", { name: "Done, add to message" }).click();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLTextAreaElement>("textarea")?.value ===
        "Existing editable draft fixture transcript",
    );
    expect(await textarea.inputValue()).toBe("Existing editable draft fixture transcript");
    // Taking the text deletes the dictation from the server.
    expect(
      await page.evaluate(() => localStorage.getItem("opengeni.transcription-fixture.server")),
    ).toBe("{}");
    await textarea.fill("Edited final transcript");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText("Sent: Edited final transcript", { exact: true }).waitFor();
    await page.screenshot({
      path: `${evidenceDir}/editable-final-and-send.png`,
      animations: "disabled",
    });
    await context.close();
  }, 30_000);

  test.each([
    ["desktop", "viewport"],
    ["desktop", "container"],
    ["phone", "viewport"],
    ["phone", "container"],
  ] as const)(
    "dictation owns the whole footer row while it records and transcribes (%s, %s basis)",
    async (size, basis) => {
      const phone = size === "phone";
      const context = await browser.newContext({
        viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        hasTouch: phone,
        isMobile: phone,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const open = async (extra = "") => {
        await page.goto(
          `${baseUrl}/transcription.html?theme=dark&chrome=crowded&run=1${basis === "container" ? "&basis=container" : ""}${extra}`,
          { waitUntil: "networkidle" },
        );
      };
      /** The footer's buttons someone can see, and how the strip fills the row. */
      const row = () =>
        page.locator(".og-composer-footer").evaluate((footer) => {
          const footerRect = footer.getBoundingClientRect();
          const style = getComputedStyle(footer);
          const inner =
            footerRect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const strip = footer.querySelector<HTMLElement>("[data-og-dictation-strip]");
          const buttons = [...footer.querySelectorAll<HTMLButtonElement>("button")]
            .filter((button) => button.checkVisibility({ visibilityProperty: true }))
            .map((button) => {
              const rect = button.getBoundingClientRect();
              return {
                label: button.getAttribute("aria-label") ?? button.textContent ?? "",
                width: rect.width,
                height: rect.height,
                inside: rect.left >= footerRect.left - 1 && rect.right <= footerRect.right + 1,
              };
            });
          return {
            buttons,
            stripShare: strip ? strip.getBoundingClientRect().width / inner : 0,
            overflow: footer.scrollWidth - footer.clientWidth,
          };
        });
      /** Some speech recorded, so Done has something to transcribe. */
      const heard = () =>
        page.waitForFunction(
          () => document.documentElement.dataset.transcriptionChunkEmitted === "true",
        );
      const labels = (audit: Awaited<ReturnType<typeof row>>) =>
        audit.buttons.map((button) => button.label).sort();
      const normalRow = ["Model and effort", "Open composer tools", "Start realtime voice"];

      // A reply is running and the box is empty: the row offers Stop, beside
      // the model and the mic.
      await open();
      await page.getByRole("textbox").fill("");
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();

      // Recording: only × and Done, in one strip across the whole row.
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.getByRole("button", { name: "Done, add to message" }).waitFor();
      await page.getByRole("button", { name: "Start voice input" }).waitFor({ state: "detached" });
      const recording = await row();
      expect(labels(recording)).toEqual(["Discard dictation", "Done, add to message"]);
      expect(recording.stripShare).toBeGreaterThan(0.97);
      expect(recording.overflow).toBeLessThanOrEqual(1);
      for (const button of recording.buttons) {
        expect(button.inside).toBe(true);
        if (phone) expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44);
      }

      // × brings the whole row back, with Stop for the reply still running.
      await page.getByRole("button", { name: "Discard dictation" }).click();
      await page.locator("[data-og-dictation-strip]").waitFor({ state: "detached" });
      const afterCancel = await row();
      expect(labels(afterCancel)).toEqual([...normalRow, "Start voice input", "Stop"].sort());
      expect(afterCancel.stripShare).toBe(0);

      // Done: the row comes back with the text to send (Queue and Send), and
      // Stop once the box is empty again. The discarded recording may have set
      // the flag heard() reads, so this one starts without it.
      await page.evaluate(() => delete document.documentElement.dataset.transcriptionChunkEmitted);
      await page.getByRole("button", { name: "Start voice input" }).click();
      await heard();
      await page.getByRole("button", { name: "Done, add to message" }).click();
      await page.locator("[data-og-dictation-strip]").waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Send message" }).waitFor();
      expect(await page.getByRole("textbox").inputValue()).toBe("fixture transcript");
      const afterDone = await row();
      expect(labels(afterDone)).toEqual(expect.arrayContaining([...normalRow, "Send message"]));
      expect(labels(afterDone)).not.toContain("Done, add to message");
      await page.getByRole("textbox").fill("");
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();

      // Transcribing: the same strip keeps the row, with no buttons in it.
      await open("&mode=hanging");
      await page.getByRole("button", { name: "Start voice input" }).click();
      await heard();
      await page.getByRole("button", { name: "Done, add to message" }).click();
      await page.locator("[data-transcription-status='transcribing']").waitFor();
      await page
        .getByRole("button", { name: "Done, add to message" })
        .waitFor({ state: "detached" });
      const transcribing = await row();
      expect(labels(transcribing)).toEqual([]);
      expect(transcribing.stripShare).toBeGreaterThan(0.97);
      await context.close();
    },
    60_000,
  );

  test.each([
    ["app", ""],
    ["embedded container", "&basis=container"],
  ])(
    "%s composer keeps a saved transcript and Send on a phone screen",
    async (_name, basis) => {
      const context = await browser.newContext({
        viewport: { width: 360, height: 800 },
        hasTouch: true,
      });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/transcription.html?theme=light&chrome=crowded${basis}`, {
        waitUntil: "networkidle",
      });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.waitForFunction(
        () => document.documentElement.dataset.transcriptionChunkEmitted === "true",
      );
      // A reload interrupts the dictation, which is then heard and held for an
      // explicit insert.
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Insert saved transcript" }).waitFor();
      const audit = await page.locator(".og-composer-footer").evaluate((footer) => {
        const label = footer.querySelector<HTMLElement>(".og-transcription-recovered-label");
        const send = footer.querySelector<HTMLElement>('button[aria-label="Send message"]');
        const footerRect = footer.getBoundingClientRect();
        const inside = (element: HTMLElement | null) => {
          const rect = element?.getBoundingClientRect();
          return Boolean(
            rect &&
            rect.width > 0 &&
            rect.left >= footerRect.left - 1 &&
            rect.right <= footerRect.right + 1,
          );
        };
        return {
          text: label?.textContent ?? null,
          truncated: label ? label.scrollHeight > label.clientHeight + 1 : true,
          labelInside: inside(label),
          sendInside: inside(send),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(audit.text).toBe("Transcript saved. Insert it into your draft?");
      expect(audit.truncated).toBe(false);
      expect(audit.labelInside).toBe(true);
      expect(audit.sendInside).toBe(true);
      expect(audit.overflow).toBeLessThanOrEqual(1);
      await context.close();
    },
    30_000,
  );

  test("reload recovers an interrupted dictation without reopening the microphone", async () => {
    const context = await browser.newContext({ viewport: { width: 768, height: 960 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/transcription.html?theme=dark`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Start voice input" }).click();
    // A chunk reached the server while still speaking.
    await page.waitForFunction(
      () => document.documentElement.dataset.transcriptionChunkEmitted === "true",
    );
    expect(
      await page.evaluate(() => document.documentElement.dataset.transcriptionMicRequests),
    ).toBe("1");

    await page.reload({ waitUntil: "networkidle" });
    // The interrupted dictation finishes uploading and is heard, but is never
    // appended behind the user's back: it waits for an explicit insert.
    const insert = page.getByRole("button", { name: "Insert saved transcript" });
    await insert.waitFor();
    expect(
      await page.evaluate(() => document.documentElement.dataset.transcriptionMicRequests),
    ).toBeUndefined();
    expect(
      await page.getByText("Transcript saved. Insert it into your draft?").count(),
    ).toBeGreaterThan(0);
    await insert.click();
    expect(await page.getByRole("textbox", { name: "Message the agent" }).inputValue()).toBe(
      "Existing editable draft fixture transcript",
    );
    expect(
      await page.evaluate(() => document.documentElement.dataset.transcriptionMicRequests),
    ).toBeUndefined();
    await context.close();
  }, 30_000);

  test("permission denial preserves the draft and Escape leaves a hanging upload running", async () => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      hasTouch: true,
    });
    const denied = await context.newPage();
    await denied.goto(`${baseUrl}/transcription.html?theme=dark&mode=denied`, {
      waitUntil: "networkidle",
    });
    await denied.getByRole("button", { name: "Start voice input" }).click();
    await denied
      .getByRole("alert")
      .filter({
        hasText: "Microphone access is blocked. Allow it in site settings, then try again.",
      })
      .waitFor();
    expect(await denied.getByRole("textbox", { name: "Message the agent" }).inputValue()).toBe(
      "Existing editable draft",
    );
    expect(await denied.getByRole("button", { name: "Retry voice input" }).count()).toBe(1);

    const hanging = await context.newPage();
    await hanging.goto(`${baseUrl}/transcription.html?theme=light&mode=hanging`, {
      waitUntil: "networkidle",
    });
    await hanging.getByRole("button", { name: "Start voice input" }).click();
    // Done before any audio arrives discards the empty recording.
    await hanging.waitForFunction(
      () => document.documentElement.dataset.transcriptionChunkEmitted === "true",
    );
    await hanging.getByRole("button", { name: "Done, add to message" }).click();
    await hanging.waitForFunction(
      () => document.documentElement.dataset.transcriptionUpload === "started",
    );
    await hanging.keyboard.press("Escape");
    // Escape neither discards nor pauses the dictation: its text is still on
    // the way and the recording is still held.
    await hanging.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(await hanging.locator("[data-transcription-status='transcribing']").count()).toBe(1);
    expect(
      await hanging.evaluate(
        () =>
          Object.keys(
            JSON.parse(localStorage.getItem("opengeni.transcription-fixture.server") ?? "{}"),
          ).length,
      ),
    ).toBe(1);
    expect(await hanging.getByRole("textbox", { name: "Message the agent" }).inputValue()).toBe(
      "Existing editable draft",
    );
    await context.close();
  }, 30_000);

  test("reduced motion removes lifecycle spinner animation while recording", async () => {
    const context = await browser.newContext({
      viewport: { width: 360, height: 800 },
      hasTouch: true,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/transcription.html?theme=dark`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Start voice input" }).click();
    await page.getByRole("button", { name: "Done, add to message" }).waitFor();
    // Recording chrome uses stop/cancel icons, not a spinner; assert no forced spin remains.
    const animationName = await page
      .locator(
        '[data-transcription-status="recording"] button[aria-label="Done, add to message"] svg',
      )
      .evaluate((element) => getComputedStyle(element).animationName);
    expect(animationName === "none" || animationName === "").toBe(true);
    await context.close();
  }, 30_000);
});

function observePageFailures(page: Page): string[] {
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(`console: ${message.text()}`);
  });
  return failures;
}
