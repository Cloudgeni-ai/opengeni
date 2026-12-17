import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "@opengeni/db";
import {
  buildOpenGeniAgent,
  createSandboxClientForBackend,
  runAgentStream,
} from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { AttemptSecretOutputRedaction } from "../src/activities/agent-turn/secret-output-redaction";

// The literal marker in the second service is an exact but WRONG context match.
// The SDK must not edit that service or apply the preceding delete, even when
// robust multi-file dispatch and a follow-up command are enabled.
for (const hosted of [false, true])
  for (const then of [false, true]) {
    test(`masked Compose read, conflict and explicit retry (hosted=${hosted}, then=${then})`, async () => {
      const settings = testSettings({
        sandboxBackend: "local",
        webSearchEnabled: false,
        experimentApplyPatchThen: then,
      });
      const client = createSandboxClientForBackend("local", settings) as unknown as {
        create(
          input: object,
        ): Promise<{ state: { workspaceRootPath: string }; close(): Promise<void> }>;
      };
      const session = await client.create({});
      try {
        const path = "docker-compose.yml";
        const disk = (name: string) => join(session.state.workspaceRootPath, name);
        const dummy = "local_dev_123";
        const marker = "[redacted secret: database password]";
        const url = `      DATABASE_URL: postgresql://dev:${dummy}@localhost:5432/shop`;
        const visible = url.replace(dummy, marker);
        const mode = "      MODE: dev";
        const tail = "      REGION: west";
        const original = `services:\n  web:\n    environment:\n${url}\n${mode}\n${tail}\n  example:\n    environment:\n${visible}\n${mode}\n      REGION: east\n`;
        writeFileSync(disk(path), original);
        writeFileSync(disk("keep"), "intact");
        const edit = (id: string, context?: string) => {
          const diff = `@@\n${context ? ` ${context}\n` : ""}-${mode}\n+      MODE: debug${context ? "" : `\n ${tail}`}`;
          if (hosted)
            return {
              type: "apply_patch_call",
              id,
              callId: id,
              status: "completed",
              operation: { type: "update_file", path, diff },
            } as const;
          const first = id === "attempt";
          return functionCall(
            "apply_patch",
            {
              patch: `*** Begin Patch\n${first ? "*** Delete File: keep\n" : ""}*** Update File: ${path}\n${diff}\n*** End Patch`,
              ...(first && then ? { then: "touch ran" } : {}),
            },
            id,
          );
        };
        const model = new ScriptedModel([
          { output: [functionCall("exec_command", { cmd: `cat ${path}` })] },
          { output: [edit("attempt", visible)] },
          { output: [edit("retry")] },
          { outputText: "done" },
        ]);
        const agent = buildOpenGeniAgent(settings, [], {
          model,
          structuredToolTransport: hosted,
          toolOutputSecretRedaction: new AttemptSecretOutputRedaction(
            {} as Database,
            { workspaceId: "fixture", accountId: "account", sessionId: "session" },
            async () => [],
          ),
        });
        const result = await runAgentStream(agent, "Change the web mode", settings, {
          ownedSandbox: { client: client as never, session: session as never },
        });
        for await (const event of result.toStream()) void event;
        await result.completed;
        expect(model.calls).toBe(4);
        expect(
          JSON.stringify(model.requests[1]!.input).split(visible).length,
        ).toBeGreaterThanOrEqual(3);
        expect(JSON.stringify(model.requests[2]!.input)).toContain("unmasked");
        for (const request of model.requests)
          expect(JSON.stringify(request.input)).not.toContain(dummy);
        expect(readFileSync(disk("keep"), "utf8")).toBe("intact");
        expect(existsSync(disk("ran"))).toBe(false);
        expect(readFileSync(disk(path), "utf8")).toBe(original.replace(mode, "      MODE: debug"));
      } finally {
        await session.close();
      }
    }, 30000);
  }
