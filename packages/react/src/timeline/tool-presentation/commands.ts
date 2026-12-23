import { isConnectedMachineOutcomeUnknownOutput } from "@opengeni/sdk";
import { stringifyPayload } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { commandStepTitle } from "../command-step";
import { redactSignedUrls } from "../credential-redaction";
import {
  controlCaret,
  execTruncated,
  isExecSessionLostBanner,
  looksBinary,
  parseExecBannerSessionId,
  parseToolArgs,
  sandboxCommandExitCode,
  stripExecBanner,
  tailPeek,
} from "../parsers";
import { type ToolStepPhase, toolStepLabel } from "../tool-steps";
import type { ToolCallItem } from "../types";
import { textContentOutput, textPreview, withComputePreview } from "./text";
import type { ToolChip, ToolIconTone, ToolPresentationContext, ToolRowPresentation } from "./types";

/**
 * A command row's title: what the command did in plain words ("Downloaded
 * report.json"), or "Ran a command" when it can't be placed. A call that ended
 * badly keeps the ongoing form so its chip finishes the sentence.
 */
function execTitle(t: OpenGeniText, cmd: string, phase: ToolStepPhase): string {
  return commandStepTitle(t, cmd, phase) ?? toolStepLabel(t, "runCommand", phase);
}

export function execPresentation(
  t: OpenGeniText,
  item: ToolCallItem,
  context: ToolPresentationContext = {},
): ToolRowPresentation {
  const args = parseToolArgs(item.arguments);
  const cmd = typeof args.cmd === "string" ? args.cmd : "";
  // The command is one click away in the body; signed links never show their signature.
  const command = cmd.trim() ? redactSignedUrls(cmd) : null;
  const workdir = typeof args.workdir === "string" ? args.workdir : null;
  const out = item.output;
  const computeLabel = context.computeLabel ?? null;
  const base = {
    tool: "exec" as const,
    icon: "terminal" as const,
    title: execTitle(t, cmd, "running"),
  };

  if (isConnectedMachineOutcomeUnknownOutput(out)) {
    // The call has ended; only its effects are unknown, which the chip says.
    return {
      ...base,
      title: execTitle(t, cmd, "done"),
      iconTone: "failed",
      failed: true,
      chip: { tone: "bad", text: t("timeline.toolPresentation.outcomeUnknown") },
      body: {
        kind: "term",
        command,
        workdir,
        output: redactSignedUrls(out, undefined, "text"),
        failed: true,
      },
    };
  }

  // No output event ever arrived: the turn failed before the output insert —
  // most likely a NUL byte in the command output prevented storage.
  if (item.status === "failed" && out === undefined) {
    return {
      ...base,
      iconTone: "failed",
      chip: { tone: "bad", text: t("timeline.chip.failed") },
      preview: textPreview(
        withComputePreview(computeLabel, t("timeline.toolPresentation.outputLostNulByteCould")),
      ),
      body: {
        kind: "term",
        command,
        workdir,
        output: "",
        failed: true,
        note: t("timeline.toolPresentation.outputContainedANulByte"),
      },
    };
  }

  if (item.status === "failed" && (out == null || out === "")) {
    return {
      ...base,
      iconTone: "failed",
      chip: { tone: "bad", text: t("timeline.chip.failed") },
      preview: textPreview(
        withComputePreview(computeLabel, t("timeline.toolPresentation.toolCallFailed")),
      ),
      body: {
        kind: "term",
        command,
        workdir,
        output: "",
        failed: true,
        note: t("timeline.toolPresentation.theToolCallFailedWith"),
      },
    };
  }

  if (item.status === "running") {
    const streamed =
      typeof out === "string" ? redactSignedUrls(stripExecBanner(out), undefined, "text") : "";
    const runningPreview = streamed
      ? t("timeline.toolPresentation.outputLines", { count: streamed.split("\n").length })
      : t("timeline.toolPresentation.running");
    return {
      ...base,
      iconTone: "running",
      running: true,
      preview: textPreview(withComputePreview(computeLabel, runningPreview), true),
      body: {
        kind: "term",
        command,
        workdir,
        output: streamed,
        live: true,
      },
    };
  }

  const text = typeof out === "string" ? out : (textContentOutput(out) ?? stringifyPayload(out));
  const stripped = redactSignedUrls(stripExecBanner(text), undefined, "text");
  const bgSession = parseExecBannerSessionId(text);
  const exitCode = sandboxCommandExitCode(text);
  const binary = looksBinary(stripped);
  const exitedBadly = exitCode != null && exitCode !== 0;

  // Color is spent on the exception only: a clean exit earns no chip.
  let chip: ToolChip | undefined;
  let iconTone: ToolIconTone = "muted";
  if (bgSession != null) {
    chip = { tone: "muted", text: `session ${bgSession}` };
  } else if (exitCode != null && exitCode !== 0) {
    chip = { tone: "bad", text: t("timeline.chip.exitCode", { code: exitCode }) };
    iconTone = "failed";
  }

  const peek = binary
    ? t("timeline.toolPresentation.binaryOutput")
    : tailPeek(stripped) || t("timeline.toolPresentation.noOutput");
  const truncated = execTruncated(text);
  const preview = withComputePreview(
    computeLabel,
    truncated ? t("timeline.toolPresentation.truncatedPeek", { peek }) : peek,
  );
  return {
    ...base,
    title: execTitle(
      t,
      cmd,
      item.status === "complete" && !exitedBadly && bgSession == null ? "done" : "running",
    ),
    iconTone,
    ...(chip ? { chip } : {}),
    failed: item.status === "failed",
    cancelled: item.status === "cancelled",
    preview: textPreview(preview),
    body: {
      kind: "term",
      command,
      workdir,
      output: binary ? t("timeline.toolPresentation.binaryOutputSuppressed") : stripped,
      failed: item.status === "failed" || exitedBadly,
      ...(bgSession != null
        ? {
            note: t("timeline.toolPresentation.sessionBgsessionALaterWrite", { bgSession }),
          }
        : {}),
    },
  };
}

/* ---- write_stdin ----------------------------------------------------------- */

export function writeStdinPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const args = parseToolArgs(item.arguments);
  const sessionId =
    typeof args.session_id === "string" || typeof args.session_id === "number"
      ? args.session_id
      : undefined;
  const text = typeof item.output === "string" ? item.output : stringifyPayload(item.output);
  const lost = isExecSessionLostBanner(text);
  const keys = controlCaret(typeof args.chars === "string" ? args.chars : "");
  const exitCode = sandboxCommandExitCode(text);
  const stripped = stripExecBanner(text);
  const title = `session ${sessionId} ← ${keys || "∅"}`;
  const base = {
    tool: "write_stdin" as const,
    icon: "keyboard" as const,
    title,
    titleMono: true,
  };

  if (item.status === "running") {
    return {
      ...base,
      iconTone: "running",
      running: true,
      preview: textPreview(t("timeline.toolPresentation.sendingInput"), true),
      body: {
        kind: "note",
        text: t("timeline.toolPresentation.sendingInputToSessionSessionid", { sessionId }),
      },
    };
  }

  let chip: ToolChip | undefined;
  if (lost) {
    chip = { tone: "bad", text: t("timeline.chip.lost") };
  } else if (exitCode != null && exitCode !== 0) {
    chip = { tone: "bad", text: t("timeline.chip.exitCode", { code: exitCode }) };
  }

  return {
    ...base,
    iconTone: lost ? "failed" : "muted",
    ...(chip ? { chip } : {}),
    failed: item.status === "failed",
    cancelled: item.status === "cancelled",
    preview: textPreview(
      lost
        ? t("timeline.toolPresentation.sessionSessionidPtyVanished", { sessionId })
        : tailPeek(stripped) || t("timeline.toolPresentation.inputSent"),
    ),
    body: lost
      ? { kind: "note", tone: "error", text: stripped || text }
      : {
          kind: "term",
          command: `write_stdin → session ${sessionId}`,
          workdir: null,
          output: stripped,
        },
  };
}
