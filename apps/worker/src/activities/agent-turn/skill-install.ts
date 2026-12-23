import type { AttemptToolDefinition } from "@opengeni/codemode";
import type { SkillSaveReceipt } from "./skill-save";

/** The installer resolves/pins bytes and persists them through the shared lifecycle. */
export function createSkillInstallAttemptToolDefinition<Reader>(input: {
  /** Proves the live attempt for this one call; what it answers is whose private Skills the call may read. */
  authorize: () => Promise<Reader>;
  install: (
    request: {
      operationId: string;
      source: string;
      expectedInstallationVersion?: number;
      reason: string;
    },
    reader: Reader,
  ) => Promise<SkillSaveReceipt>;
}): AttemptToolDefinition {
  return {
    identity: { serverId: "opengeni", toolName: "skill_install" },
    modelName: "skill_install",
    codemodePath: ["opengeni", "skill_install"],
    title: "Install a Skill",
    description:
      "Install a Skill from a public skills.sh or GitHub URL, such as a public skill_search result, or a curated library entry as library:<id>. The server resolves and pins the source; no prior preview or invented hash is required. The effective Skills setting governs agent installation: Automatic publishes, Review first leaves a pending change while the task continues, and Off prevents agent installation. A Skill or change pending approval has no effect until someone who can manage it approves it, in Knowledge > Review or from its card in the chat where one is shown; an edited Skill keeps its current version until then. Say so in your reply. Human installation from the UI remains available. Do not ask an approval question for a pending receipt. Replacing an existing installation requires its current installation version, and preserves workspace customizations.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string", format: "uuid" },
        source: { type: "string", minLength: 1, maxLength: 2048 },
        expectedInstallationVersion: { type: "integer", minimum: 0 },
        reason: { type: "string", minLength: 1, maxLength: 2000 },
      },
      required: ["operationId", "source", "reason"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    source: "opengeni",
    approval: "none",
    execute: async (args) => {
      const reader = await input.authorize();
      const output = await input.install(
        {
          operationId: args.operationId as string,
          source: args.source as string,
          ...(args.expectedInstallationVersion !== undefined
            ? { expectedInstallationVersion: args.expectedInstallationVersion as number }
            : {}),
          reason: args.reason as string,
        },
        reader,
      );
      return {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
      };
    },
  };
}
