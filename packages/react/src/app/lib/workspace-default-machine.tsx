import {
  newChatDefaultMachine,
  workspaceDefaultMachine,
  type WorkspaceDefaultMachine,
} from "../../runs-on-model";

export { workspaceDefaultMachine, type WorkspaceDefaultMachine };

/**
 * Fresh composer defaults precede remembered project choices; saved drafts stay
 * explicit. The person's own default ("Your default machine", sent only when
 * usable) comes before the workspace default.
 */
export function initialWorkspaceMachineCompute(input: {
  settings: Record<string, unknown> | undefined;
  memberTarget?: WorkspaceDefaultMachine | null | undefined;
  options: Pick<
    import("@opengeni/sdk").NewSessionDraftOptions,
    "targetSandboxId" | "sandboxBackend" | "workingDir"
  >;
  fallback: import("./session-create").SessionDraft["compute"];
  backend: import("@opengeni/sdk").SandboxBackend | undefined;
}): import("./session-create").SessionDraft["compute"] {
  const target = newChatDefaultMachine(input.memberTarget, input.settings);
  if (
    !target ||
    input.options.targetSandboxId ||
    input.options.sandboxBackend ||
    input.options.workingDir
  )
    return input.fallback;
  return target.kind === "machine"
    ? { kind: "machine", sandboxId: target.targetSandboxId, folder: { kind: "root" } }
    : { kind: "sandbox", backend: input.backend === "selfhosted" ? "" : (input.backend ?? "") };
}
