import { McpServerConnectionRef as PublicMcpServerConnectionRef } from "@opengeni/contracts";
import { z } from "zod";

// Configuration and public session attachments share one authority contract.
export const McpServerConnectionRefSchema = PublicMcpServerConnectionRef;

export type McpServerConnectionRef = z.infer<typeof McpServerConnectionRefSchema>;

/** Operator-owned protocol binding. Tool annotations cannot establish recovery. */
export const McpOperationRecoverySchema = z
  .record(
    z.string().min(1).max(512).regex(/^\S+$/u),
    z.object({ observerTool: z.string().min(1).max(512).regex(/^\S+$/u) }).strict(),
  )
  .superRefine((bindings, context) => {
    for (const [originalTool, binding] of Object.entries(bindings)) {
      if (originalTool === binding.observerTool) {
        context.addIssue({
          code: "custom",
          path: [originalTool, "observerTool"],
          message: "MCP recovery observer must differ from the original tool",
        });
      }
    }
  });
