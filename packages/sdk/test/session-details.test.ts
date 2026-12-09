import { describe, expect, test } from "bun:test";
import {
  SessionContextPartId as ContractSessionContextPartId,
  SessionDetailsResponse as ContractSessionDetailsResponse,
} from "@opengeni/contracts";
import type { z } from "zod";
import { OpenGeniClient, type SessionContextPartId, type SessionDetailsResponse } from "../src";

describe("session details", () => {
  test("the SDK types match the contract in both directions", () => {
    const fromContract = (
      value: z.infer<typeof ContractSessionDetailsResponse>,
    ): SessionDetailsResponse => value;
    const toContract = (
      value: SessionDetailsResponse,
    ): z.infer<typeof ContractSessionDetailsResponse> => value;
    const partFromContract = (
      value: z.infer<typeof ContractSessionContextPartId>,
    ): SessionContextPartId => value;
    const partToContract = (
      value: SessionContextPartId,
    ): z.infer<typeof ContractSessionContextPartId> => value;
    expect([fromContract, toContract, partFromContract, partToContract]).toHaveLength(4);
  });

  test("getSessionDetails reads the chat's details route", async () => {
    const requests: string[] = [];
    const body: SessionDetailsResponse = {
      sessionId: "00000000-0000-4000-8000-000000000002",
      context: {
        usedTokens: 10,
        windowTokens: 100,
        compactAtTokens: 90,
        parts: [{ id: "conversation", tokens: 10 }],
        capturedAt: "2026-12-08T10:00:00.000Z",
      },
      connections: { total: 1, needsReconnect: 0 },
      instructions: { active: 2 },
      knowledge: { active: 2, scopes: ["organization", "workspace"] },
    };
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      apiKey: "key",
      fetch: async (input, init) => {
        requests.push(`${init?.method ?? "GET"} ${String(input)}`);
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(ContractSessionDetailsResponse.parse(body)).toEqual(body);
    expect(await client.getSessionDetails("workspace-1", body.sessionId)).toEqual(body);
    expect(requests).toEqual([
      `GET https://api.example.test/v1/workspaces/workspace-1/sessions/${body.sessionId}/details`,
    ]);
  });
});
