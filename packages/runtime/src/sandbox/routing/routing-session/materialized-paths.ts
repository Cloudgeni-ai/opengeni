import { errorMessage } from "@opengeni/contracts/values";
import { stripExecBanner } from "../../channel-a/framing";
import { parseExecResponseBanner } from "../../exec-banner";
import {
  type MaterializationFailureReason,
  SandboxMaterializationVerificationError,
  retainMaterializationVerificationDiagnostic,
} from "../../materialization-verification-error";
import { RoutingUnsupportedError } from "./errors";
import { formatExecResult } from "./exec-results";
import { shellSingleQuote } from "./private-files";
import type { RoutableBackendSession } from "./types";

const MATERIALIZED_PATH_MARKER = "__OPENGENI_MATERIALIZED_PATH_VISIBLE__";

export async function assertProviderCanSeeMaterializedPath(
  session: RoutableBackendSession,
  path: string,
): Promise<void> {
  if (session.verifyMaterializedPath) {
    return session.verifyMaterializedPath(path, providerManifestRoot(session) ?? "/workspace");
  }
  const command = `test -e ${shellSingleQuote(path)} && printf %s ${shellSingleQuote(
    MATERIALIZED_PATH_MARKER,
  )}`;
  const args = {
    cmd: command,
    workdir: providerManifestRoot(session) ?? "/workspace",
    shell: "sh",
    login: false,
    tty: false,
  };
  let output: string;
  let result: unknown;
  if (!session.execCommand && !session.exec) {
    throw new RoutingUnsupportedError("materializeEntry.verify", "unknown");
  }
  try {
    result = session.execCommand ? await session.execCommand(args) : await session.exec!(args);
  } catch (cause) {
    retainMaterializationVerificationDiagnostic(cause, {
      reason: "command_error",
      path,
      workdir: args.workdir,
      command,
      output: null,
      exitCode: null,
      providerSessionId: null,
      causeMessage: errorMessage(cause),
    });
    throw cause;
  }
  try {
    output = formatExecResult(result);
  } catch (cause) {
    const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    const returnedOutput = [record.output, record.stderr, record.stdout]
      .filter((value): value is string => typeof value === "string")
      .join("\n");
    throw new SandboxMaterializationVerificationError({
      reason: "invalid_response",
      path,
      workdir: args.workdir,
      command,
      output: returnedOutput || null,
      exitCode: null,
      providerSessionId: null,
      causeMessage: errorMessage(cause),
    });
  }
  const status = parseExecResponseBanner(output);
  const markerPresent = stripExecBanner(output).includes(MATERIALIZED_PATH_MARKER);
  if (
    markerPresent &&
    (status.kind === "absent" || (status.kind === "exited" && status.exitCode === 0))
  ) {
    return;
  }
  const reason: MaterializationFailureReason =
    status.kind === "running"
      ? "command_pending"
      : status.kind === "exited" && status.exitCode === 1
        ? "path_not_visible"
        : status.kind === "exited" && status.exitCode !== 0
          ? "command_failed"
          : "invalid_response";
  throw new SandboxMaterializationVerificationError({
    reason,
    path,
    workdir: args.workdir,
    command,
    output,
    exitCode: status.kind === "exited" ? status.exitCode : null,
    providerSessionId: status.kind === "running" ? status.sessionId : null,
  });
}

function providerManifestRoot(session: RoutableBackendSession): string | null {
  const root = (
    session.state as
      | {
          manifest?: {
            root?: unknown;
          };
        }
      | undefined
  )?.manifest?.root;
  return typeof root === "string" && root.length > 0 ? root : null;
}
